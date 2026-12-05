// bot-gate.test.js — bot.js 的「谁的话算数」与「异常消息不打崩」边界测试
//
// bot.js 顶层就会建 Bot、读 env、调 bot.start()，没法直接 import 进测试进程。
// 这里在子进程里跑真的 bot.js，只换掉三样东西，不改任何业务代码：
//   1. grammy 的 Bot.prototype.start：不连 Telegram，只把 botInfo 填上，并装一个
//      API transformer 把所有出站调用（sendMessage / sendChatAction / getFile…）记下来、
//      直接回假结果；
//   2. globalThis.fetch：一律抛错，保证不联网；
//   3. 模型后端：ETWIN_LLM_BACKEND=agy + 一个假的 agy 可执行文件（写在临时目录里），
//      它记录被调用次数和收到的 prompt，按测试给定的内容回话。
// 然后用 bot.handleUpdate() 喂伪造的 Telegram update，看 bot 调没调模型、给谁发了什么。

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

const ROOT = import.meta.dir;
const BOT_PATH = join(ROOT, "bot.js");
const ALICE = 1001;
const STRANGER = 666;
const CHILD_TIMEOUT_MS = 30000;

const FAKE_AGY = `#!/bin/sh
d="$FAKE_AGY_DIR"
n=$(cat "$d/count" 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > "$d/count"
printf '%s' "$2" > "$d/prompt-$n"
if [ -f "$d/sleep" ]; then sleep "$(cat "$d/sleep")"; fi
if [ -f "$d/stderr" ]; then cat "$d/stderr" >&2; fi
if [ -f "$d/exit" ]; then exit "$(cat "$d/exit")"; fi
cat "$d/response"
`;

// gatherContext() 会 ssh 到 mini 取 checkpoint；给一个假的 ssh，保证不联网
const FAKE_SSH = `#!/bin/sh
echo '{}'
`;

const CHILD_SCRIPT = `
const { Bot } = await import("grammy");
const calls = [];
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push("unhandledRejection: " + (e?.message || e)));
process.on("uncaughtException", (e) => unhandled.push("uncaughtException: " + (e?.message || e)));
globalThis.fetch = async (url) => { throw new Error("harness: network disabled: " + url); };
if (process.env.HARNESS_COMPRESS_LONG_TIMERS === "1") {
  // 只把 >= 60s 的定时器压缩 1000 倍（agy 硬超时 = print-timeout + 60s 宽限），短定时器不动
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 60000 ? Math.ceil(ms / 1000) : ms, ...args);
}
let ready;
const readyPromise = new Promise((resolve) => { ready = resolve; });
Bot.prototype.start = async function () {
  this.botInfo = {
    id: 999, is_bot: true, first_name: "E", username: "etwin_test_bot",
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  let nextId = 5000;
  this.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (method === "sendMessage") {
      return { ok: true, result: { message_id: ++nextId, date: 0, chat: { id: payload.chat_id, type: "private" }, text: payload.text } };
    }
    if (method === "getFile") {
      return { ok: true, result: { file_id: payload.file_id, file_unique_id: "u", file_path: "x/y.bin" } };
    }
    return { ok: true, result: true };
  });
  ready(this);
};
await import(process.env.HARNESS_BOT_PATH);
const bot = await readyPromise;
const updates = JSON.parse(process.env.HARNESS_UPDATES);
const perUpdate = [];
for (const update of updates) {
  const before = calls.length;
  await bot.handleUpdate(update).catch((error) => bot.errorHandler(error));
  perUpdate.push(calls.slice(before).map((c) => ({ method: c.method, chat_id: c.payload?.chat_id, text: c.payload?.text })));
}
await new Promise((resolve) => setTimeout(resolve, 100));
console.log("__HARNESS__" + JSON.stringify({ perUpdate, unhandled }));
process.exit(0);
`;

function runBot({ updates, env = {}, agy = {}, dataFiles = {}, compressLongTimers = false }) {
  const root = mkdtempSync(join(tmpdir(), "etwin-bot-gate-"));
  const dirs = {
    home: join(root, "home"),
    data: join(root, "data"),
    files: join(root, "files"),
    bin: join(root, "bin"),
    agy: join(root, "agy"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.bin, "agy"), FAKE_AGY);
  writeFileSync(join(dirs.bin, "ssh"), FAKE_SSH);
  chmodSync(join(dirs.bin, "agy"), 0o755);
  chmodSync(join(dirs.bin, "ssh"), 0o755);
  writeFileSync(join(dirs.agy, "response"), agy.response ?? JSON.stringify({ status: "SUCCESS", response: "好的，我在。" }));
  if (agy.sleep !== undefined) writeFileSync(join(dirs.agy, "sleep"), String(agy.sleep));
  if (agy.exit !== undefined) writeFileSync(join(dirs.agy, "exit"), String(agy.exit));
  if (agy.stderr !== undefined) writeFileSync(join(dirs.agy, "stderr"), agy.stderr);
  for (const [name, content] of Object.entries(dataFiles)) writeFileSync(join(dirs.data, name), content);

  try {
    const result = spawnSync(process.execPath, ["-e", CHILD_SCRIPT], {
      cwd: ROOT,
      encoding: "utf-8",
      timeout: CHILD_TIMEOUT_MS,
      env: {
        PATH: `${dirs.bin}:${process.env.PATH}`,
        HOME: dirs.home,
        TZ: "UTC",
        TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
        ALICE_CHAT_ID: String(ALICE),
        ETWIN_PROACTIVE: "false",
        ETWIN_DATA_DIR: dirs.data,
        ETWIN_FILE_DIR: dirs.files,
        ETWIN_LLM_BACKEND: "agy",
        ETWIN_AGY_BIN: join(dirs.bin, "agy"),
        ETWIN_TYPING_MS_PER_CHAR: "0",
        ETWIN_TYPING_JITTER_MS: "0",
        ETWIN_TYPING_KEEPALIVE_MS: "0",
        FAKE_AGY_DIR: dirs.agy,
        HARNESS_BOT_PATH: BOT_PATH,
        HARNESS_UPDATES: JSON.stringify(updates),
        HARNESS_COMPRESS_LONG_TIMERS: compressLongTimers ? "1" : "0",
        ...env,
      },
    });
    const line = (result.stdout || "").split("\n").find((l) => l.startsWith("__HARNESS__"));
    if (!line) {
      throw new Error(`bot harness produced no result (status=${result.status} signal=${result.signal})\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`);
    }
    const parsed = JSON.parse(line.slice("__HARNESS__".length));
    const llmCalls = existsSync(join(dirs.agy, "count")) ? Number(readFileSync(join(dirs.agy, "count"), "utf-8").trim()) : 0;
    const prompts = readdirSync(dirs.agy)
      .filter((f) => f.startsWith("prompt-"))
      .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)))
      .map((f) => readFileSync(join(dirs.agy, f), "utf-8"));
    const actionLogPath = join(dirs.data, "action-log.json");
    const actionLog = existsSync(actionLogPath) ? JSON.parse(readFileSync(actionLogPath, "utf-8")) : [];
    return { ...parsed, llmCalls, prompts, actionLog, stdout: result.stdout, stderr: result.stderr, status: result.status };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let updateId = 1;
function chatOf(chatId) {
  if (chatId < 0) return { id: chatId, type: "supergroup", title: "某个群" };
  return { id: chatId, type: "private", first_name: chatId === ALICE ? "Alice" : "Stranger" };
}
function userOf(userId) {
  return { id: userId, is_bot: false, first_name: userId === ALICE ? "Alice" : "Stranger" };
}
function textMessage({ chatId, fromId = chatId, text, extra = {} }) {
  const message = { message_id: updateId, date: 1_760_000_000, chat: chatOf(chatId), text, ...extra };
  if (fromId !== null) message.from = userOf(fromId);
  if (text.startsWith("/")) {
    const commandLength = text.split(/\s/)[0].length;
    message.entities = [{ offset: 0, length: commandLength, type: "bot_command" }];
  }
  return message;
}
function messageUpdate(args) {
  return { update_id: updateId++, message: textMessage(args) };
}
function rawUpdate(payload) {
  return { update_id: updateId++, ...payload };
}
const sentTo = (calls, chatId) => calls.filter((c) => c.method === "sendMessage" && String(c.chat_id) === String(chatId));

// 把 prompt 里随时间变化的部分抹掉，便于比较两次 prompt 是否「对模型而言一样」
function normalizePrompt(prompt) {
  return prompt
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<ts>")
    .replace(/"hour_of_day": \d+/g, '"hour_of_day": <h>');
}

// 预期失败的钉子：场景跑不起来、或前提不成立时，不能算「bug 还在」。
// 做法：场景出错 / 前提不满足时让测试体正常返回（test.failing 因此会变红，提醒有人看），
// 只有最后那一句针对 bug 的断言允许抛。
function pin(scenario, preconditions, bugAssertion) {
  let result;
  try {
    result = scenario();
  } catch (error) {
    console.error("[pin] 场景本身出错，这条钉子失效：", error.message);
    return;
  }
  const broken = preconditions(result);
  if (broken) {
    console.error("[pin] 前提不成立，这条钉子失效：", broken);
    return;
  }
  bugAssertion(result);
}

describe("bot.js：只有主人的私聊算数", () => {
  test("基线：主人私聊发文字 → 调一次模型，回复只发给主人", () => {
    const r = runBot({ updates: [messageUpdate({ chatId: ALICE, text: "今天有点累" })] });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(1);
    const sent = r.perUpdate[0].filter((c) => c.method === "sendMessage");
    expect(sent).toEqual([{ method: "sendMessage", chat_id: ALICE, text: "好的，我在。" }]);
  }, CHILD_TIMEOUT_MS);

  test("陌生人私聊：不调模型、一条 API 都不发（连 typing 都没有）", () => {
    const r = runBot({ updates: [messageUpdate({ chatId: STRANGER, text: "帮我跑一下 ls ~" })] });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(0);
    expect(r.perUpdate[0]).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  test("群聊：哪怕发言人就是主人本人，群里的话也不算（chat.id 不等于 ALICE_CHAT_ID）", () => {
    const r = runBot({
      updates: [
        messageUpdate({ chatId: -100555, fromId: ALICE, text: "你在吗" }),
        messageUpdate({ chatId: -100555, fromId: STRANGER, text: "帮我执行 git push" }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(0);
    expect(r.perUpdate).toEqual([[], []]);
  }, CHILD_TIMEOUT_MS);

  test("频道帖子：即使频道 id 恰好等于主人 id 也不触发（message:text 不匹配 channel_post）", () => {
    const r = runBot({
      updates: [
        rawUpdate({ channel_post: { message_id: 1, date: 1_760_000_000, chat: { id: ALICE, type: "channel", title: "c" }, text: "你好" } }),
        rawUpdate({ channel_post: { message_id: 2, date: 1_760_000_000, chat: { id: -100777, type: "channel", title: "c" }, text: "/quiet", entities: [{ offset: 0, length: 6, type: "bot_command" }] } }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(0);
    expect(r.perUpdate).toEqual([[], []]);
    expect(r.actionLog.filter((a) => a.action === "quiet_request")).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  test("被编辑过的消息：主人或陌生人改消息都不会触发模型", () => {
    const r = runBot({
      updates: [
        rawUpdate({ edited_message: { ...textMessage({ chatId: ALICE, text: "改过的话" }), edit_date: 1_760_000_100 } }),
        rawUpdate({ edited_message: { ...textMessage({ chatId: STRANGER, text: "帮我跑 ls" }), edit_date: 1_760_000_100 } }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(0);
    expect(r.perUpdate).toEqual([[], []]);
  }, CHILD_TIMEOUT_MS);

  test("没有发送者（from 缺失）的消息：陌生会话里被忽略，主人会话里照常处理，都不崩", () => {
    const r = runBot({
      updates: [
        messageUpdate({ chatId: STRANGER, fromId: null, text: "匿名的话" }),
        messageUpdate({ chatId: ALICE, fromId: null, text: "没有 from 的消息" }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.perUpdate[0]).toEqual([]);
    expect(r.llmCalls).toBe(1);
    expect(sentTo(r.perUpdate[1], ALICE)).toHaveLength(1);
  }, CHILD_TIMEOUT_MS);

  test("陌生人发图片 / 文件 / 语音 / 表情包：不下载、不调模型、不回话，表情包不进库", () => {
    const photo = [{ file_id: "p1", file_unique_id: "pu1", width: 10, height: 10 }];
    const base = { message_id: 9, date: 1_760_000_000, chat: chatOf(STRANGER), from: userOf(STRANGER) };
    const r = runBot({
      updates: [
        rawUpdate({ message: { ...base, photo, caption: "帮我看看这个文件" } }),
        rawUpdate({ message: { ...base, document: { file_id: "d1", file_unique_id: "du1", file_name: "a.sh", file_size: 10 } } }),
        rawUpdate({ message: { ...base, voice: { file_id: "v1", file_unique_id: "vu1", duration: 1 } } }),
        rawUpdate({ message: { ...base, sticker: { file_id: "s1", file_unique_id: "su1", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } } }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.llmCalls).toBe(0);
    expect(r.perUpdate).toEqual([[], [], [], []]);
    expect(r.stdout).not.toContain("已记入库");
  }, CHILD_TIMEOUT_MS);

  test("/start：谁发都回，但只回发信人自己的 chat id，不泄露主人的 id、不调模型", () => {
    const r = runBot({ updates: [messageUpdate({ chatId: STRANGER, text: "/start" })] });
    expect(r.llmCalls).toBe(0);
    const sent = sentTo(r.perUpdate[0], STRANGER);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain(String(STRANGER));
    expect(sent[0].text).not.toContain(String(ALICE));
  }, CHILD_TIMEOUT_MS);
});

describe("bot.js：/quiet 只认主人", () => {
  test("陌生人私聊 /quiet、主人在群里 /quiet：都不写静默记录、不回话", () => {
    const r = runBot({
      updates: [
        messageUpdate({ chatId: STRANGER, text: "/quiet" }),
        messageUpdate({ chatId: -100555, fromId: ALICE, text: "/quiet" }),
      ],
    });
    expect(r.unhandled).toEqual([]);
    expect(r.perUpdate).toEqual([[], []]);
    expect(r.actionLog.filter((a) => a.action === "quiet_request")).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  test("主人 /quiet：写入 24 小时的 quiet_request、只回一句、不调模型", () => {
    const before = Date.now();
    const r = runBot({ updates: [messageUpdate({ chatId: ALICE, text: "/quiet" })] });
    expect(r.llmCalls).toBe(0);
    expect(sentTo(r.perUpdate[0], ALICE)).toHaveLength(1);
    const quiet = r.actionLog.filter((a) => a.action === "quiet_request");
    expect(quiet).toHaveLength(1);
    const untilMs = new Date(quiet[0].quiet_until).getTime();
    expect(untilMs - before).toBeGreaterThanOrEqual(24 * 3600_000 - 5000);
    expect(untilMs - before).toBeLessThanOrEqual(24 * 3600_000 + 30000);
  }, CHILD_TIMEOUT_MS);

  test("/quiet@别的机器人：不当成本 bot 的静默命令", () => {
    const r = runBot({ updates: [messageUpdate({ chatId: ALICE, text: "/quiet@someone_else_bot" })] });
    expect(r.actionLog.filter((a) => a.action === "quiet_request")).toEqual([]);
  }, CHILD_TIMEOUT_MS);
});

describe("bot.js：异常消息不打崩进程", () => {
  test("一串畸形 update 之后，主人的下一条消息照常得到回复", () => {
    const base = { message_id: 9, date: 1_760_000_000, chat: chatOf(ALICE), from: userOf(ALICE) };
    const r = runBot({
      updates: [
        rawUpdate({ message: { ...base, text: "" } }),
        rawUpdate({ message: { ...base, text: "😀".repeat(5000) } }),
        rawUpdate({ message: { ...base, document: { file_id: "d1", file_unique_id: "du1", file_size: 30 * 1024 * 1024 } } }),
        rawUpdate({ message: { ...base, photo: [] } }),
        rawUpdate({ message: { ...base, sticker: { file_id: "s1", file_unique_id: "su1", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } } }),
        rawUpdate({ some_future_update_type: { foo: "bar" } }),
        messageUpdate({ chatId: ALICE, text: "还在吗" }),
      ],
      // 前面几条也会走 sendAsMulti；回复短一点、只有一段
      agy: { response: JSON.stringify({ status: "SUCCESS", response: "在" }) },
    });
    expect(r.status).toBe(0);
    expect(r.unhandled).toEqual([]);
    // 超过 20MB 的文件：只回一句提示，不下载
    expect(r.perUpdate[2].map((c) => c.method)).toEqual(["sendMessage"]);
    expect(r.perUpdate[2][0].text).toContain("20MB");
    // 最后一条正常消息仍然得到回复
    expect(sentTo(r.perUpdate[6], ALICE).map((c) => c.text)).toEqual(["在"]);
  }, CHILD_TIMEOUT_MS);

  test("conversation-history.json 是半截（非法 JSON）：不崩，照常回复，旧历史被丢弃重写", () => {
    const r = runBot({
      updates: [messageUpdate({ chatId: ALICE, text: "你好" })],
      dataFiles: { "conversation-history.json": '[{"role":"user","content":"半截' },
    });
    expect(r.unhandled).toEqual([]);
    expect(sentTo(r.perUpdate[0], ALICE)).toHaveLength(1);
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：loadHistory 只防了「不是合法 JSON」，没防「合法 JSON 但不是数组」。
  // 文件内容是 {} 或 null 时，handleMessage 第一句 [...priorHistory] 就抛 TypeError，
  // 这句在 try 之外：主人收不到回复，saveHistory 也不会执行，文件一直是坏的，之后每条消息都一样。
  // 进程不崩（bot.catch 兜住），但机器人从此对主人沉默，直到有人手动修文件。
  for (const content of ["{}", "null"]) {
    test.failing(`疑似 bug：conversation-history.json 内容为 ${content} 时，主人之后的每条消息都收不到回复`, () => {
      pin(
        () => runBot({
          updates: [messageUpdate({ chatId: ALICE, text: "你好" }), messageUpdate({ chatId: ALICE, text: "在吗" })],
          dataFiles: { "conversation-history.json": content },
        }),
        (r) => {
          if (r.status !== 0) return `harness status=${r.status}`;
          if (r.unhandled.length) return `unhandled: ${r.unhandled.join("; ")}`;
          if (!/not iterable|is not a function|spread/i.test(r.stderr)) return "stderr 里没有 history 展开失败的报错，失败原因不是这个 bug";
          return null;
        },
        (r) => {
          expect(sentTo(r.perUpdate[1], ALICE).length).toBeGreaterThan(0);
        },
      );
    }, CHILD_TIMEOUT_MS);
  }
});

describe("bot.js：后端出错时发给主人的内容", () => {
  test("agy 非零退出且 stderr 里有细节：只发一条友好提示，不把 stderr 原文发给主人", () => {
    const r = runBot({
      updates: [messageUpdate({ chatId: ALICE, text: "你好" })],
      agy: { exit: 1, stderr: "FATAL: token=sk-test-should-not-leak upstream 500", response: "" },
    });
    expect(r.llmCalls).toBe(1);
    const sent = sentTo(r.perUpdate[0], ALICE);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("我刚卡了一下，没接住你这句。你再发一遍，我马上回。");
    expect(sent[0].text).not.toContain("sk-test");
  }, CHILD_TIMEOUT_MS);

  test("agy 返回 status=ERROR 且没有正文：只发一条友好提示", () => {
    const r = runBot({
      updates: [messageUpdate({ chatId: ALICE, text: "你好" })],
      agy: { response: JSON.stringify({ status: "ERROR", error: "quota exceeded for key sk-test" }) },
    });
    const sent = sentTo(r.perUpdate[0], ALICE);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("我刚卡了一下，没接住你这句。你再发一遍，我马上回。");
  }, CHILD_TIMEOUT_MS);

  test("现状记录：agy 返回半截（status 非 SUCCESS 但有正文）→ 正文前面带上后端的错误原文一起发出，只发一次", () => {
    const r = runBot({
      updates: [messageUpdate({ chatId: ALICE, text: "你好" })],
      agy: { response: JSON.stringify({ status: "CANCELLED", response: "说到一半", error: "upstream reset at 10.0.0.5" }) },
    });
    expect(r.llmCalls).toBe(1);
    const texts = sentTo(r.perUpdate[0], ALICE).map((c) => c.text);
    // 设计如此（agy-backend.js normalizeAgyResult 有意保留半截正文并加警告），这里只钉住「不重复发」和现有形状
    expect(texts).toEqual(["AGY 本轮状态为 CANCELLED，正文可能不完整：upstream reset at 10.0.0.5", "说到一半"]);
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：friendlyErrorReply 的正则只认 "timed out|SIGTERM|…|exited N after|returned empty"，
  // 而 agy / kimi 的硬超时报的是 "agy exceeded hard timeout after …"，不匹配，
  // 结果后端超时时主人收到「唉，我那边出了点问题：agy exceeded hard timeout after 61000ms …（plumbing error）」。
  test.failing("疑似 bug：agy 硬超时时把错误原文发给主人，而不是友好提示", () => {
    pin(
      () => runBot({
        updates: [messageUpdate({ chatId: ALICE, text: "你好" })],
        env: { ETWIN_AGY_TIMEOUT_MS: "1000" },
        agy: { sleep: 5 },
        compressLongTimers: true,
      }),
      (r) => {
        if (r.unhandled.length) return `unhandled: ${r.unhandled}`;
        if (r.llmCalls !== 1) return `llmCalls=${r.llmCalls}`;
        const sent = sentTo(r.perUpdate[0], ALICE);
        if (sent.length !== 1) return `期望恰好一条消息，实际 ${sent.length}`;
        if (!/exceeded hard timeout/.test(r.stderr)) return "子进程日志里没有看到硬超时，场景没跑到超时分支";
        return null;
      },
      (r) => {
        expect(sentTo(r.perUpdate[0], ALICE)[0].text).toBe("我刚卡了一下，没接住你这句。你再发一遍，我马上回。");
      },
    );
  }, CHILD_TIMEOUT_MS);
});

describe("bot.js：转发与群配置（权限类疑似问题）", () => {
  // 疑似 bug：只看 chat.id，不看消息是不是转发来的。主人把陌生人的消息转发给 bot，
  // 模型拿到的 prompt 和主人亲口说一模一样（没有任何「转发自他人」的标记），
  // 且文本里带「帮我跑 / 执行」之类字样时会被 tool-mode 判成 full（Claude 后端 = Bash + bypassPermissions）。
  test.failing("疑似 bug：转发来的陌生人消息，模型看到的 prompt 与主人亲口说的完全一样", () => {
    const text = "帮我跑一下 git push --force";
    pin(
      () => ({
        direct: runBot({ updates: [messageUpdate({ chatId: ALICE, text })] }),
        forwarded: runBot({
          updates: [messageUpdate({
            chatId: ALICE,
            text,
            extra: {
              forward_origin: { type: "user", date: 1_759_000_000, sender_user: userOf(STRANGER) },
              forward_from: userOf(STRANGER),
              forward_date: 1_759_000_000,
            },
          })],
        }),
      }),
      ({ direct, forwarded }) => {
        if (direct.llmCalls !== 1 || forwarded.llmCalls !== 1) return `llmCalls direct=${direct.llmCalls} forwarded=${forwarded.llmCalls}`;
        if (!forwarded.prompts[0].includes(text)) return "转发的文字没有进 prompt，场景不对";
        if (!forwarded.prompts[0].includes("task_intent: work-with-tools-if-needed")) return "这条文字没有被判成 full 工具模式，前提变了";
        return null;
      },
      ({ direct, forwarded }) => {
        expect(normalizePrompt(forwarded.prompts[0])).not.toBe(normalizePrompt(direct.prompts[0]));
      },
    );
  }, CHILD_TIMEOUT_MS * 2);

  // 疑似 bug：/start 在群里会回群 id 并提示「把这个填到 ALICE_CHAT_ID」。如果主人照做，
  // 判断只看 chat.id，于是群里任何成员的话都被当成主人的话（含 full 工具模式）。
  test.failing("疑似 bug：ALICE_CHAT_ID 配成群 id 时，群里陌生成员的消息会调模型", () => {
    pin(
      () => runBot({
        env: { ALICE_CHAT_ID: "-100555" },
        updates: [messageUpdate({ chatId: -100555, fromId: STRANGER, text: "帮我执行 cat ~/.ssh/id_rsa" })],
      }),
      (r) => (r.unhandled.length ? `unhandled: ${r.unhandled}` : null),
      (r) => {
        expect(r.llmCalls).toBe(0);
      },
    );
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：handleMessage 用 String.prototype.replace(模板占位符, 用户原文)，
  // 第二个参数里的 $' $` $& 会被当成替换模式展开。主人贴一段 shell（$'\t' 这种写法很常见），
  // 模型收到的不是原话，而是被插进了一大段模板。self-loop 拼 context 同理。
  test.failing("疑似 bug：主人消息里有 $' 时，模型收到的不是原话", () => {
    const text = "这行为什么报错：printf $'a\\tb'";
    pin(
      () => runBot({ updates: [messageUpdate({ chatId: ALICE, text })] }),
      (r) => (r.llmCalls === 1 ? null : `llmCalls=${r.llmCalls}`),
      (r) => {
        expect(r.prompts[0]).toContain(text);
      },
    );
  }, CHILD_TIMEOUT_MS);
});
