// self-loop.js — bot 周期性醒来，由 LLM 决定是否开口
// 常规节奏由 prompt + context 调节；操作者显式 /quiet 时由代码确定性拦截

import { join } from "path";
import {
  gatherContext, recentActions, interactionStats,
  readActionLogState, preserveCorruptActionLog, writeActionLog,
} from "./context.js";
import { callMiniCC, parseDecisionJSON } from "./llm.js";
import { PROJECT_DIR, ensureRuntimeDirs, readPromptFile } from "./paths.js";
import { classifyReactionDelay, activeQuietUntil, parseQuietHours, isInQuietHours, fillTemplate } from "./interaction.js";

ensureRuntimeDirs();

const SELF_DECISION_PROMPT_PATH = join(PROJECT_DIR, process.env.ETWIN_SELF_PROMPT || "prompts/self-decision.md");

// 唤醒间隔（仅是检查间隔，不是发送间隔——LLM 决定真发）
export const DEFAULT_WAKE_INTERVAL_MS = 30 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// 只认纯数字的正整数毫秒。"abc"、"0"、"30m"、超大值这类一律回落到默认 30 分钟：
// parseInt 会把 "abc" 变成 NaN、把 "30m" 变成 30，setInterval 拿到 NaN / 0 / 30 都等于几乎不停地触发。
export function resolveWakeIntervalMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ms: DEFAULT_WAKE_INTERVAL_MS, invalid: false };
  }
  const text = String(raw).trim();
  const ms = /^\d+$/.test(text) ? Number(text) : NaN;
  // 上限：setInterval 的延时超过 2^31-1 毫秒（约 24.8 天）会溢出成 1ms，同样是连环触发
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_TIMER_DELAY_MS) return { ms: DEFAULT_WAKE_INTERVAL_MS, invalid: true };
  return { ms, invalid: false };
}

const WAKE_INTERVAL_SPEC = process.env.ETWIN_WAKE_INTERVAL_MS;
const WAKE_INTERVAL = resolveWakeIntervalMs(WAKE_INTERVAL_SPEC);
const WAKE_INTERVAL_MS = WAKE_INTERVAL.ms;

// 夜间静默时段（如 "0-8"）：时段内 tick 直接跳过、不调 LLM；Alice 主动发消息不受影响
const QUIET_HOURS_SPEC = process.env.ETWIN_QUIET_HOURS || "";
const QUIET_HOURS = parseQuietHours(QUIET_HOURS_SPEC);

// restartIfCorrupt：旧文件读不出来时，要不要从这条记录重新开始一份日志。
// 只有主人亲口发的 /quiet 才这样做（她的话必须记下来，而且新日志里带着静默记录，不会因此放开主动发言）。
// 其它记录（tick 自己的 silent / error / ping）不换掉坏文件：坏文件在，self-loop 就一直按静默处理，
// 换成一份没有 /quiet 的新日志反而会把静默放开。
function appendAction(action, { restartIfCorrupt = false } = {}) {
  const state = readActionLogState();
  if (state.corrupt) {
    const copyPath = preserveCorruptActionLog();
    if (!restartIfCorrupt) {
      console.error(`[self-loop] action-log.json 读不出来（${state.error}），这条记录没写进去：${JSON.stringify(action).slice(0, 500)}。原文件未改动，副本：${copyPath || "(另存失败)"}`);
      return;
    }
    console.error(`[self-loop] action-log.json 读不出来（${state.error}），已原样另存为 ${copyPath || "(另存失败)"}，日志从这条记录重新开始`);
  }
  let log = state.log;
  log.push(action);
  // 留最近 200 条（足够 LLM 看历史）
  if (log.length > 200) log = log.slice(-200);
  writeActionLog(log);
}

// 此刻该不该闭嘴。返回 null = 可以开口；否则说明是被什么挡住的。
// selfTick 开头查一次、真正发出 ping 之前再查一次（等模型的那几分钟里主人可能刚发了 /quiet，也可能进了夜间时段）。
// action-log 读不出来时无法确认有没有 /quiet，按静默处理。
function currentQuietBlock() {
  const state = readActionLogState();
  if (state.corrupt) return { by: "action_log_corrupt", detail: state.error };
  const quietUntil = activeQuietUntil(state.log);
  if (quietUntil) return { by: "quiet_request", detail: quietUntil };
  if (isInQuietHours(QUIET_HOURS)) return { by: "quiet_hours", detail: QUIET_HOURS_SPEC };
  return null;
}

function describeQuietBlock(block) {
  if (block.by === "quiet_request") return `处于 /quiet 静默期至 ${block.detail}`;
  if (block.by === "quiet_hours") return `处于夜间静默时段 ${block.detail}`;
  return `action-log.json 读不出来（${block.detail}），无法确认是否处于 /quiet`;
}

// action-log 读不出来时：留错误日志、原样另存一份，原文件不动（等主人下一次 /quiet 或人工处理）
function reportCorruptActionLog(block) {
  const copyPath = preserveCorruptActionLog();
  console.error(`[self-loop] ${describeQuietBlock(block)}，按静默处理：不调模型、不发消息。原文件未改动，副本：${copyPath || "(另存失败)"}`);
}

// /quiet 落 action-log：command 不进 conversation-history，self-decision prompt 的
// "看 recent_conversation 里的 /quiet" 规则永远看不到它——必须写成结构化记录
export function recordQuietRequest(hours = 24) {
  appendAction({
    time: new Date().toISOString(),
    action: "quiet_request",
    quiet_until: new Date(Date.now() + hours * 3600_000).toISOString(),
    reasoning: `Alice 手动 /quiet，请安静 ${hours} 小时`,
  }, { restartIfCorrupt: true });
}


// 单次自我醒来：收 context → 喂 LLM → 拿决策 → 执行
export async function selfTick({ sendMessage, dryRun = false } = {}) {
  // 硬保证：Alice 手动 /quiet 未过期、或处于夜间静默时段 → 直接 silent，不调 LLM（确定性 + 省 token）
  const quietAtStart = currentQuietBlock();
  if (quietAtStart) {
    if (quietAtStart.by === "action_log_corrupt") reportCorruptActionLog(quietAtStart);
    else console.log(`[self-loop] ${describeQuietBlock(quietAtStart)}，跳过本次 tick`);
    return null;
  }

  const context = await gatherContext();
  const actionLog48h = recentActions(48);
  const stats7d = interactionStats(7);

  // 拼 user prompt（system prompt 在 llm.js 里 buildSystemPrompt 拼好）
  const template = readPromptFile(SELF_DECISION_PROMPT_PATH);
  const userPrompt = fillTemplate(template, {
    context_json: JSON.stringify(context, null, 2),
    action_log_json: JSON.stringify(actionLog48h, null, 2),
    interaction_stats_json: JSON.stringify(stats7d, null, 2),
  });

  console.log(`[self-loop ${new Date().toISOString()}] 醒来检查...`);

  let llmOutput;
  try {
    // 关键：kind="self-loop" 让 self-loop 用独立 session，不污染 reactive session
    llmOutput = await callMiniCC(userPrompt, { dryRun, kind: "self-loop" });
  } catch (e) {
    console.error("[self-loop] LLM call failed:", e.message);
    appendAction({
      time: new Date().toISOString(),
      action: "error",
      error: e.message,
      reasoning: "LLM call failed",
    });
    return null;
  }

  let decision;
  try {
    decision = parseDecisionJSON(llmOutput);
  } catch (e) {
    console.error("[self-loop] 解析 JSON 失败:", e.message);
    console.error("[self-loop] LLM 原始输出:", llmOutput.slice(0, 500));
    appendAction({
      time: new Date().toISOString(),
      action: "error",
      error: "parse_decision_failed",
      raw: llmOutput.slice(0, 500),
    });
    return null;
  }

  console.log(`[self-loop] LLM 决策: action=${decision.action} reasoning="${decision.reasoning}"`);

  if (decision.action === "ping") {
    // message 缺失（null / 没有这个字段）按空消息降级；给了但不是字符串（数字、数组、对象…）算格式错误
    if (decision.message != null && typeof decision.message !== "string") {
      console.error(`[self-loop] action=ping 但 message 不是字符串（${typeof decision.message}），按格式错误处理，不发`);
      appendAction({
        time: new Date().toISOString(),
        action: "error",
        error: "invalid_message_type",
        raw: llmOutput.slice(0, 500),
      });
      return null;
    }

    if (!decision.message || !decision.message.trim()) {
      console.warn("[self-loop] action=ping 但 message 为空，降级为 silent");
      appendAction({
        time: new Date().toISOString(),
        action: "silent",
        message: "",
        reasoning: `[本应 ping 但 message 空] ${decision.reasoning}`,
      });
      return null;
    }

    if (sendMessage && !dryRun) {
      // 发送前再查一次静默：等模型的这段时间里主人可能刚发了 /quiet，或者已经进了夜间时段
      const quietBeforeSend = currentQuietBlock();
      if (quietBeforeSend) {
        if (quietBeforeSend.by === "action_log_corrupt") {
          reportCorruptActionLog(quietBeforeSend);
        } else {
          console.log(`[self-loop] 发送前复查：${describeQuietBlock(quietBeforeSend)}，这条 ping 不发`);
          appendAction({
            time: new Date().toISOString(),
            action: "silent",
            message: "",
            blocked_by: quietBeforeSend.by,
            intended_message: decision.message,
            reasoning: `[本应 ping，发送前复查发现${describeQuietBlock(quietBeforeSend)}，被静默挡下未发出] ${decision.reasoning}`,
          });
        }
        return null;
      }

      try {
        await sendMessage(decision.message);
        appendAction({
          time: new Date().toISOString(),
          action: "ping",
          message: decision.message,
          reasoning: decision.reasoning,
          next_check_hint: decision.next_check_hint,
          alice_reaction: "unread",  // 后续 grammy on:message handler 会更新
        });
        console.log("[self-loop] ✓ 消息已发送");
      } catch (e) {
        console.error("[self-loop] sendMessage 失败:", e.message);
        appendAction({
          time: new Date().toISOString(),
          action: "error",
          error: `send_failed: ${e.message}`,
          intended_message: decision.message,
        });
      }
    } else {
      console.log("[self-loop dry-run] 不实际发送，消息内容:");
      console.log(decision.message);
      appendAction({
        time: new Date().toISOString(),
        action: "ping_dryrun",
        message: decision.message,
        reasoning: decision.reasoning,
      });
    }
  } else {
    // silent
    appendAction({
      time: new Date().toISOString(),
      action: "silent",
      message: "",
      reasoning: decision.reasoning,
      next_check_hint: decision.next_check_hint,
    });
    console.log("[self-loop] LLM 选择 silent，已记录");
  }

  return decision;
}

export function createNonOverlappingTickRunner(runTick, onError = console.error) {
  let inFlight = false;
  return async () => {
    if (inFlight) {
      console.warn("[self-loop] 上一次 tick 尚未结束，跳过本次");
      return false;
    }

    inFlight = true;
    try {
      await runTick();
      return true;
    } catch (error) {
      onError(error);
      return false;
    } finally {
      inFlight = false;
    }
  };
}

// 启动 self-loop
export function startSelfLoop({ sendMessage, dryRun = false, runOnStart = true } = {}) {
  console.log(`[self-loop] 启动 — interval=${WAKE_INTERVAL_MS}ms dryRun=${dryRun} runOnStart=${runOnStart} quietHours=${QUIET_HOURS ? QUIET_HOURS_SPEC : "off"}`);
  if (WAKE_INTERVAL.invalid) {
    console.warn(`[self-loop] ETWIN_WAKE_INTERVAL_MS="${WAKE_INTERVAL_SPEC}" 不是正整数毫秒，已回落到默认 ${DEFAULT_WAKE_INTERVAL_MS}ms（30 分钟）`);
  }
  if (QUIET_HOURS_SPEC && !QUIET_HOURS) {
    console.warn(`[self-loop] ETWIN_QUIET_HOURS="${QUIET_HOURS_SPEC}" 格式不对（应为 "0-8" 这样），已忽略`);
  }
  const runTick = createNonOverlappingTickRunner(
    () => selfTick({ sendMessage, dryRun }),
    (error) => console.error("[self-loop] tick 异常:", error),
  );

  // 启动 30 秒后跑第一次（让 bot 稳定，也不用等完整配置间隔看效果）
  // LLM 自己看 context 决定要不要 ping，可能 silent 也可能 hello
  if (runOnStart) {
    setTimeout(() => {
      console.log("[self-loop] 启动后第一次 tick");
      void runTick();
    }, 30000);
  }

  return setInterval(() => {
    void runTick();
  }, WAKE_INTERVAL_MS);
}

// 标记某条 ping 的 Alice 反应（由 bot.js handleMessage 调用）。
// 反应等级按"她回得多快"自动判定，而非一律 engaged——让 interactionStats 拿到真数据。
export function markAliceReaction({ withinHours = 24 } = {}) {
  // 读不出来时当作没有待标记的 ping，不写文件（坏文件留给 appendAction / selfTick 那边另存处理）
  const { log } = readActionLogState();
  const now = Date.now();
  const cutoff = now - withinHours * 3600_000;
  // 找最近一条 ping 且 reaction 还是 unread 的
  for (let i = log.length - 1; i >= 0; i--) {
    const a = log[i];
    if (a.action !== "ping") continue;
    const pingTime = new Date(a.time).getTime();
    if (pingTime < cutoff) break;
    if (a.alice_reaction === "unread") {
      a.alice_reaction = classifyReactionDelay(now - pingTime);
      writeActionLog(log);
      return a.alice_reaction;
    }
  }
  return null;
}
