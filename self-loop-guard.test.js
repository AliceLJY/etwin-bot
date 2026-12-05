// self-loop-guard.test.js — /quiet 静默开关、夜间静默时段、主动发言节奏的边界测试
//
// self-loop.js 在 import 时就按 env 定好 DATA_DIR / 后端 / 唤醒间隔，并且 selfTick 会读写
// action-log.json。为了不碰开发机上真实的 data/ 目录、也不调任何真实模型，这里每个场景
// 都在子进程里跑：数据目录指向临时目录，后端用 ETWIN_LLM_BACKEND=agy + 一个假的 agy
// 可执行文件（按测试给定的内容回话、记录被调了几次），ssh 也换成假的（gatherContext 会 ssh）。

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { activeQuietUntil, isInQuietHours, parseQuietHours } from "./interaction.js";
import { createNonOverlappingTickRunner } from "./self-loop.js";

const ROOT = import.meta.dir;
const SELF_LOOP_PATH = join(ROOT, "self-loop.js");
const CHILD_TIMEOUT_MS = 30000;
const H = 3600_000;

const FAKE_AGY = `#!/bin/sh
d="$FAKE_AGY_DIR"
n=$(cat "$d/count" 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > "$d/count"
if [ -f "$d/sleep" ]; then sleep "$(cat "$d/sleep")"; fi
cat "$d/response"
`;
const FAKE_SSH = `#!/bin/sh
echo '{}'
`;

// 子进程：import self-loop.js，把模块和小工具交给场景代码（字符串）执行，打印 JSON 结果
const CHILD_SCRIPT = `
const m = await import(process.env.HARNESS_SELF_LOOP_PATH);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const sent = [];
const ctx = {
  sent,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  sendMessage: async (text) => { sent.push(text); },
  llmCalls: () => {
    try { return Number(require("fs").readFileSync(process.env.FAKE_AGY_DIR + "/count", "utf-8").trim()); } catch { return 0; }
  },
};
const scenario = new AsyncFunction("m", "ctx", process.env.HARNESS_SCENARIO);
let out;
try {
  out = { value: await scenario(m, ctx), threw: null };
} catch (error) {
  out = { value: null, threw: String(error?.message || error) };
}
console.log("__HARNESS__" + JSON.stringify({ ...out, sent }));
process.exit(0);
`;

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "etwin-self-loop-"));
  const dirs = {
    root,
    home: join(root, "home"),
    data: join(root, "data"),
    files: join(root, "files"),
    bin: join(root, "bin"),
    agy: join(root, "agy"),
  };
  for (const [key, dir] of Object.entries(dirs)) if (key !== "root") mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.bin, "agy"), FAKE_AGY);
  writeFileSync(join(dirs.bin, "ssh"), FAKE_SSH);
  chmodSync(join(dirs.bin, "agy"), 0o755);
  chmodSync(join(dirs.bin, "ssh"), 0o755);
  return dirs;
}

function setAgy(dirs, { response, sleep } = {}) {
  writeFileSync(join(dirs.agy, "response"), response ?? agyJSON({ action: "silent", message: "", reasoning: "no" }));
  if (sleep === undefined) rmSync(join(dirs.agy, "sleep"), { force: true });
  else writeFileSync(join(dirs.agy, "sleep"), String(sleep));
}

// agy CLI 的输出外壳；response 是模型说的话（self-loop 下应当是决策 JSON）
function agyJSON(decision) {
  return JSON.stringify({ status: "SUCCESS", response: typeof decision === "string" ? decision : JSON.stringify(decision) });
}

function runChild(dirs, scenario, env = {}) {
  const result = spawnSync(process.execPath, ["-e", CHILD_SCRIPT], {
    cwd: ROOT,
    encoding: "utf-8",
    timeout: CHILD_TIMEOUT_MS,
    env: {
      PATH: `${dirs.bin}:${process.env.PATH}`,
      HOME: dirs.home,
      TZ: "UTC",
      ETWIN_DATA_DIR: dirs.data,
      ETWIN_FILE_DIR: dirs.files,
      ETWIN_LLM_BACKEND: "agy",
      ETWIN_AGY_BIN: join(dirs.bin, "agy"),
      ETWIN_QUIET_HOURS: "",
      FAKE_AGY_DIR: dirs.agy,
      HARNESS_SELF_LOOP_PATH: SELF_LOOP_PATH,
      HARNESS_SCENARIO: scenario,
      ...env,
    },
  });
  const line = (result.stdout || "").split("\n").find((l) => l.startsWith("__HARNESS__"));
  if (!line) {
    throw new Error(`self-loop harness produced no result (status=${result.status} signal=${result.signal})\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`);
  }
  const parsed = JSON.parse(line.slice("__HARNESS__".length));
  const countPath = join(dirs.agy, "count");
  const llmCalls = existsSync(countPath) ? Number(readFileSync(countPath, "utf-8").trim()) : 0;
  return { ...parsed, llmCalls, actionLog: readActionLog(dirs), stdout: result.stdout, stderr: result.stderr };
}

function readActionLog(dirs) {
  const path = join(dirs.data, "action-log.json");
  if (!existsSync(path)) return [];
  try { return JSON.parse(readFileSync(path, "utf-8")); } catch { return { corrupt: readFileSync(path, "utf-8") }; }
}

function writeActionLog(dirs, log) {
  writeFileSync(join(dirs.data, "action-log.json"), typeof log === "string" ? log : JSON.stringify(log, null, 2));
}

// 一个场景：建沙箱 → 准备 → 跑子进程 → 清理
function scenario({ agy, actionLog, code, env }) {
  const dirs = makeSandbox();
  try {
    setAgy(dirs, agy);
    if (actionLog !== undefined) writeActionLog(dirs, actionLog);
    return runChild(dirs, code, env);
  } finally {
    rmSync(dirs.root, { recursive: true, force: true });
  }
}

const TICK = "return await m.selfTick({ sendMessage: ctx.sendMessage });";
const PING = agyJSON({ action: "ping", message: "在忙吗？", reasoning: "想她了", next_check_hint: "2_hours" });
const iso = (ms) => new Date(ms).toISOString();

// 预期失败的钉子：场景出错 / 前提不成立时测试体正常返回（test.failing 因此变红提醒），
// 只有针对 bug 的那一句断言允许抛。
function pin(run, preconditions, bugAssertion) {
  let result;
  try {
    result = run();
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

describe("/quiet 时间边界（纯函数）", () => {
  const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
  const quietUntil = (ms) => [{ action: "quiet_request", quiet_until: iso(ms) }];

  test("到期的那一毫秒起恢复；到期前一毫秒仍静默", () => {
    expect(activeQuietUntil(quietUntil(NOW + 1), NOW)).toBe(iso(NOW + 1));
    expect(activeQuietUntil(quietUntil(NOW), NOW)).toBeNull();
  });

  test("时钟回拨：静默期只会变长，不会提前结束", () => {
    const log = quietUntil(NOW + 24 * H);
    expect(activeQuietUntil(log, NOW - 7 * 24 * H)).toBe(iso(NOW + 24 * H));
    // 回拨到 /quiet 之前很久也一样被挡住
    expect(activeQuietUntil(log, 0)).toBe(iso(NOW + 24 * H));
  });

  test("跨天：23:30 发的 24 小时静默，第二天 23:29 仍静默、23:30 恢复", () => {
    const sent = Date.UTC(2026, 11, 5, 23, 30);
    const log = quietUntil(sent + 24 * H);
    expect(activeQuietUntil(log, Date.UTC(2026, 11, 6, 0, 1))).not.toBeNull();
    expect(activeQuietUntil(log, Date.UTC(2026, 11, 6, 23, 29))).not.toBeNull();
    expect(activeQuietUntil(log, Date.UTC(2026, 11, 6, 23, 30))).toBeNull();
  });

  test("quiet_until 不是合法时间：不算静默，也不抛错", () => {
    expect(activeQuietUntil([{ action: "quiet_request", quiet_until: "不是时间" }], NOW)).toBeNull();
    expect(activeQuietUntil([{ action: "quiet_request", quiet_until: null }], NOW)).toBeNull();
  });

  test("最近一条 quiet_request 之后的 ping / silent / error 记录不影响判断", () => {
    const log = [
      { action: "quiet_request", quiet_until: iso(NOW + H) },
      { action: "error", time: iso(NOW - 10) },
      { action: "silent", time: iso(NOW - 5) },
    ];
    expect(activeQuietUntil(log, NOW)).toBe(iso(NOW + H));
  });

  test("夜间时段跨午夜的每个整点：23-7 只在 23,0..6 点静默", () => {
    const w = parseQuietHours("23-7");
    const quietHours = [];
    for (let h = 0; h < 24; h++) if (isInQuietHours(w, new Date(2026, 0, 1, h, 30))) quietHours.push(h);
    expect(quietHours).toEqual([0, 1, 2, 3, 4, 5, 6, 23]);
  });

  test("夜间时段 22-24：23:59 静默，跨过零点 0:00 恢复", () => {
    const w = parseQuietHours("22-24");
    expect(isInQuietHours(w, new Date(2026, 0, 1, 23, 59, 59))).toBe(true);
    expect(isInQuietHours(w, new Date(2026, 0, 2, 0, 0, 0))).toBe(false);
  });
});

describe("/quiet 开着时，主动发言的每条路径都被挡住", () => {
  test("基线：没有静默记录时 selfTick 会调模型并把 ping 发出去", () => {
    const r = scenario({ agy: { response: PING }, code: TICK });
    expect(r.threw).toBeNull();
    expect(r.llmCalls).toBe(1);
    expect(r.sent).toEqual(["在忙吗？"]);
    expect(r.actionLog.map((a) => a.action)).toEqual(["ping"]);
  }, CHILD_TIMEOUT_MS);

  test("静默未到期：selfTick 不调模型、不发、不写 action-log", () => {
    const log = [{ time: iso(Date.now()), action: "quiet_request", quiet_until: iso(Date.now() + 10 * H) }];
    const r = scenario({ agy: { response: PING }, actionLog: log, code: TICK });
    expect(r.threw).toBeNull();
    expect(r.value).toBeNull();
    expect(r.llmCalls).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.actionLog).toEqual(log);
  }, CHILD_TIMEOUT_MS);

  test("静默已过期一分钟：恢复正常 tick", () => {
    const log = [{ time: iso(Date.now() - 24 * H), action: "quiet_request", quiet_until: iso(Date.now() - 60_000) }];
    const r = scenario({ agy: { response: PING }, actionLog: log, code: TICK });
    expect(r.llmCalls).toBe(1);
    expect(r.sent).toEqual(["在忙吗？"]);
  }, CHILD_TIMEOUT_MS);

  test("startSelfLoop 的定时 tick 同样被挡（用很短的唤醒间隔跑 1 秒）", () => {
    const log = [{ time: iso(Date.now()), action: "quiet_request", quiet_until: iso(Date.now() + 10 * H) }];
    const r = scenario({
      agy: { response: PING },
      actionLog: log,
      env: { ETWIN_WAKE_INTERVAL_MS: "50" },
      code: "const t = m.startSelfLoop({ sendMessage: ctx.sendMessage, runOnStart: false }); await ctx.sleep(1000); clearInterval(t); return null;",
    });
    expect(r.threw).toBeNull();
    expect(r.llmCalls).toBe(0);
    expect(r.sent).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  test("重启后静默仍有效：进程 A 记下 /quiet，全新进程 B 的 tick 被挡", () => {
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: PING });
      const a = runChild(dirs, "m.recordQuietRequest(24); return null;");
      expect(a.threw).toBeNull();
      expect(a.actionLog.filter((x) => x.action === "quiet_request")).toHaveLength(1);
      const b = runChild(dirs, TICK);
      expect(b.threw).toBeNull();
      expect(b.llmCalls).toBe(0);
      expect(b.sent).toEqual([]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS * 2);

  test("夜间静默时段覆盖当前时刻：不调模型；时段不覆盖当前时刻：照常 tick", () => {
    const h = new Date().getUTCHours();
    const covering = `${h}-${(h + 2) % 24}`; // 子进程 TZ=UTC；跨整点也仍在时段内
    const notCovering = `${(h + 3) % 24}-${(h + 5) % 24}`;
    const quiet = scenario({ agy: { response: PING }, env: { ETWIN_QUIET_HOURS: covering }, code: TICK });
    expect(quiet.llmCalls).toBe(0);
    expect(quiet.sent).toEqual([]);
    const awake = scenario({ agy: { response: PING }, env: { ETWIN_QUIET_HOURS: notCovering }, code: TICK });
    expect(awake.llmCalls).toBe(1);
    expect(awake.sent).toEqual(["在忙吗？"]);
  }, CHILD_TIMEOUT_MS * 2);

  // 疑似 bug：selfTick 只在开头查一次静默，然后去等模型（Claude 默认最长 10 分钟）。
  // 这期间主人发 /quiet，模型回来说 ping，消息照样发出——就在她刚说「安静」之后。
  test.failing("疑似 bug：模型思考期间主人发了 /quiet，这一轮的 ping 仍然发出去", () => {
    pin(
      () => scenario({
        agy: { response: PING, sleep: 1 },
        code: `
          const tick = m.selfTick({ sendMessage: ctx.sendMessage });
          await ctx.sleep(300);
          const calledBeforeQuiet = ctx.llmCalls();
          m.recordQuietRequest(24);
          await tick;
          return { calledBeforeQuiet };
        `,
      }),
      (r) => {
        if (r.threw) return `threw: ${r.threw}`;
        if (r.value?.calledBeforeQuiet !== 1) return `/quiet 记下时模型还没被调用（calledBeforeQuiet=${r.value?.calledBeforeQuiet}），时序没构造出来`;
        if (!r.actionLog.some((a) => a.action === "quiet_request")) return "静默记录没写进去";
        return null;
      },
      (r) => {
        expect(r.sent).toEqual([]);
      },
    );
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：action-log.json 读不出来（写到一半被打断，writeFileSync 不是原子写）时，
  // loadActionLog 返回 []，静默记录等于不存在；随后 appendAction 用新内容覆盖整个文件，
  // 原来那条 quiet_request 永久丢失。
  test.failing("疑似 bug：action-log.json 损坏时 /quiet 失效，模型被调用并发出 ping", () => {
    const truncated = JSON.stringify([
      { time: iso(Date.now()), action: "quiet_request", quiet_until: iso(Date.now() + 20 * H) },
      { time: iso(Date.now()), action: "silent", message: "", reasoning: "x" },
    ], null, 2).slice(0, -20);
    pin(
      () => scenario({ agy: { response: PING }, actionLog: truncated, code: TICK }),
      (r) => (r.threw ? `threw: ${r.threw}` : null),
      (r) => {
        expect(r.llmCalls).toBe(0);
      },
    );
  }, CHILD_TIMEOUT_MS);
});

describe("self-loop 主动发言节奏", () => {
  test("上一轮还在等模型时又触发一轮：第二轮被跳过，模型只调一次、只发一条", () => {
    const r = scenario({
      agy: { response: PING, sleep: 1 },
      code: `
        const run = m.createNonOverlappingTickRunner(() => m.selfTick({ sendMessage: ctx.sendMessage }));
        const first = run();
        await ctx.sleep(100);
        const second = await run();
        const third = await run();
        return { first: await first, second, third };
      `,
    });
    expect(r.threw).toBeNull();
    expect(r.value).toEqual({ first: true, second: false, third: false });
    expect(r.llmCalls).toBe(1);
    expect(r.sent).toEqual(["在忙吗？"]);
  }, CHILD_TIMEOUT_MS);

  test("tick 抛同步异常也会释放护栏，下一轮还能跑", async () => {
    let calls = 0;
    const errors = [];
    const run = createNonOverlappingTickRunner(() => {
      calls += 1;
      if (calls === 1) throw new Error("sync boom");
    }, (e) => errors.push(e.message));
    expect(await run()).toBe(false);
    expect(await run()).toBe(true);
    expect(errors).toEqual(["sync boom"]);
  });

  // 疑似 bug：WAKE_INTERVAL_MS = parseInt(env)，没有校验。写错成 "30m"、"abc"、"0" 时得到 NaN/0，
  // setInterval 把它当 0～1ms，定时器几乎不停地触发：本机上 1.5 秒内调模型 170 多次、连发 ping；
  // 在较慢的机器上（CI）定时器触发得太密，第一轮 tick 甚至跑不完，表现为 CPU 空转、
  // 「上一次 tick 尚未结束，跳过本次」刷屏。两种表现都算：数的是定时器在 1.5 秒内实际触发了几次
  // （真正开跑的 tick 数 + 因为上一轮没完而跳过的次数），正常配置下应当是 0。
  const INTERVAL_SCENARIO = `
    let skips = 0;
    let startLine = null;
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...a) => { if (String(a[0]).includes("尚未结束")) skips += 1; else origWarn(...a); };
    console.log = (...a) => { if (String(a[0]).includes("启动")) startLine = String(a[0]); };
    const t = m.startSelfLoop({ sendMessage: ctx.sendMessage, runOnStart: false });
    await ctx.sleep(1500);
    clearInterval(t);
    console.warn = origWarn;
    console.log = origLog;
    return { skips, startLine, sentCount: ctx.sent.length };
  `;
  const timerFirings = (r) => r.llmCalls + r.value.skips;

  test("对照：唤醒间隔正常（1 小时）时，1.5 秒内定时器一次都不触发", () => {
    const r = scenario({ agy: { response: PING }, env: { ETWIN_WAKE_INTERVAL_MS: "3600000" }, code: INTERVAL_SCENARIO });
    expect(r.threw).toBeNull();
    expect(r.value.startLine).toContain("interval=3600000ms");
    expect(timerFirings(r)).toBe(0);
    expect(r.sent).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  for (const bad of ["abc", "0"]) {
    test.failing(`疑似 bug：ETWIN_WAKE_INTERVAL_MS="${bad}" 时定时器几乎不停地触发（本机表现为 1.5 秒内连续调模型、连发 ping）`, () => {
      pin(
        () => scenario({ agy: { response: PING }, env: { ETWIN_WAKE_INTERVAL_MS: bad }, code: INTERVAL_SCENARIO }),
        (r) => {
          if (r.threw) return `threw: ${r.threw}`;
          if (!r.value?.startLine) return "没拿到 self-loop 的启动日志";
          return null;
        },
        (r) => {
          console.log(`[interval=${bad}] ${r.value.startLine.match(/interval=\S+/)?.[0]} 模型调用=${r.llmCalls} 跳过=${r.value.skips} 发出=${r.sent.length}`);
          expect(timerFirings(r)).toBe(0);
        },
      );
    }, CHILD_TIMEOUT_MS);
  }
});

describe("self-loop 对模型输出的容错", () => {
  const cases = [
    {
      name: "模型回空内容（agy 报 empty）：记 error，不发",
      response: JSON.stringify({ status: "SUCCESS", response: "" }),
      actions: ["error"],
    },
    {
      name: "模型回的不是 JSON：记 parse 失败，不发",
      response: agyJSON("我觉得现在不适合打扰她。"),
      actions: ["error"],
    },
    {
      name: "action=ping 但 message 全是空白：降级为 silent，不发",
      response: agyJSON({ action: "ping", message: " \n\t ", reasoning: "r" }),
      actions: ["silent"],
    },
    {
      name: "action 大小写不对 / 未知动作：一律当 silent，不发",
      response: agyJSON({ action: "PING", message: "hi", reasoning: "r" }),
      actions: ["silent"],
    },
    {
      name: "输出里有两个 JSON 对象：解析失败，不发（不会挑一个去执行）",
      response: agyJSON('{"action":"silent","message":""} 改主意了 {"action":"ping","message":"嗨"}'),
      actions: ["error"],
    },
    {
      name: "JSON 被截断（半截输出）：解析失败，不发",
      response: agyJSON('{"action":"ping","message":"我想说的是'),
      actions: ["error"],
    },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const r = scenario({ agy: { response: c.response }, code: TICK });
      expect(r.threw).toBeNull();
      expect(r.value === null || r.value.action !== "ping" || r.sent.length === 0).toBe(true);
      expect(r.sent).toEqual([]);
      expect(r.actionLog.map((a) => a.action)).toEqual(c.actions);
    }, CHILD_TIMEOUT_MS);
  }

  test("markdown 代码块包着的决策 JSON：照常解析并发出", () => {
    const r = scenario({
      agy: { response: agyJSON("```json\n" + JSON.stringify({ action: "ping", message: "早", reasoning: "r" }) + "\n```") },
      code: TICK,
    });
    expect(r.sent).toEqual(["早"]);
  }, CHILD_TIMEOUT_MS);

  test("超长 ping 内容：只调一次 sendMessage，原文完整交给发送层（切段在 bot.js sendAsMulti）", () => {
    const long = "啊".repeat(20000);
    const r = scenario({ agy: { response: agyJSON({ action: "ping", message: long, reasoning: "r" }) }, code: TICK });
    expect(r.sent).toEqual([long]);
    expect(r.actionLog.map((a) => a.action)).toEqual(["ping"]);
  }, CHILD_TIMEOUT_MS);

  test("发送失败：记 send_failed，不记成 ping（不算一次已发出的主动消息）", () => {
    const r = scenario({
      agy: { response: PING },
      code: "return await m.selfTick({ sendMessage: async () => { throw new Error('429 Too Many Requests'); } });",
    });
    expect(r.threw).toBeNull();
    expect(r.actionLog.map((a) => a.action)).toEqual(["error"]);
    expect(r.actionLog[0].error).toContain("send_failed");
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：只判断了 message 为空，没判断类型。模型回 "message": 123 / [] / {} 时
  // decision.message.trim 不是函数，selfTick 直接抛 TypeError，action-log 里什么都不留。
  // 定时器那层有 createNonOverlappingTickRunner 兜住，不会崩进程，也不会发出去；问题是静默吞掉。
  test.failing("疑似 bug：message 不是字符串时 selfTick 抛 TypeError，且不留任何记录", () => {
    pin(
      () => scenario({ agy: { response: agyJSON({ action: "ping", message: 123, reasoning: "r" }) }, code: TICK }),
      (r) => {
        if (r.llmCalls !== 1) return `llmCalls=${r.llmCalls}`;
        if (r.sent.length !== 0) return "居然发出去了，场景跟预期不同";
        if (r.threw && !/trim/.test(r.threw)) return `抛了别的错：${r.threw}`;
        return null;
      },
      (r) => {
        expect(r.threw).toBeNull();
      },
    );
  }, CHILD_TIMEOUT_MS);
});
