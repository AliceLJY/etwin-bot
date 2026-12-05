// self-loop-guard.test.js — /quiet 静默开关、夜间静默时段、主动发言节奏的边界测试
//
// self-loop.js 在 import 时就按 env 定好 DATA_DIR / 后端 / 唤醒间隔，并且 selfTick 会读写
// action-log.json。为了不碰开发机上真实的 data/ 目录、也不调任何真实模型，这里每个场景
// 都在子进程里跑：数据目录指向临时目录，后端用 ETWIN_LLM_BACKEND=agy + 一个假的 agy
// 可执行文件（按测试给定的内容回话、记录被调了几次），ssh 也换成假的（gatherContext 会 ssh）。

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { activeQuietUntil, isInQuietHours, parseQuietHours } from "./interaction.js";
import { createNonOverlappingTickRunner, resolveWakeIntervalMs, DEFAULT_WAKE_INTERVAL_MS } from "./self-loop.js";

const ROOT = import.meta.dir;
const SELF_LOOP_PATH = join(ROOT, "self-loop.js");
const CHILD_TIMEOUT_MS = 30000;
const H = 3600_000;

const FAKE_AGY = `#!/bin/sh
d="$FAKE_AGY_DIR"
n=$(cat "$d/count" 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > "$d/count"
printf '%s' "$2" > "$d/prompt-$n"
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

// 这些测试原来是「预期失败」的钉子（bug 还在时算通过）。bug 修掉后改回普通测试：
// 场景出错、或前提不成立都直接算失败（原来是正常返回让钉子变红，放在普通测试里会变成空过）。
function pin(run, preconditions, bugAssertion) {
  const result = run();
  const broken = preconditions(result);
  if (broken) throw new Error(`场景前提不成立：${broken}`);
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
  test("模型思考期间主人发了 /quiet：这一轮的 ping 不发，action-log 留一条被静默挡下的记录", () => {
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
        // 没发出去的这一轮留了记录：不是 ping（不算一次已发出的主动消息），并写明是被 /quiet 挡下的
        expect(r.actionLog.map((a) => a.action)).toEqual(["quiet_request", "silent"]);
        const blocked = r.actionLog[1];
        expect(blocked.blocked_by).toBe("quiet_request");
        expect(blocked.intended_message).toBe("在忙吗？");
        expect(blocked.reasoning).toContain("被静默挡下");
      },
    );
  }, CHILD_TIMEOUT_MS);

  test("模型思考期间进入夜间静默时段：这一轮的 ping 同样不发，并留记录", () => {
    // 子进程里把 getHours 换掉来模拟「开始时 12 点、模型回来时已经 4 点」，不用真的等到整点
    const r = scenario({
      agy: { response: PING, sleep: 1 },
      env: { ETWIN_QUIET_HOURS: "3-5" },
      code: `
        let hour = 12;
        Date.prototype.getHours = () => hour;
        const tick = m.selfTick({ sendMessage: ctx.sendMessage });
        await ctx.sleep(300);
        const calledBeforeNight = ctx.llmCalls();
        hour = 4;
        await tick;
        return { calledBeforeNight };
      `,
    });
    expect(r.threw).toBeNull();
    expect(r.value.calledBeforeNight).toBe(1);
    expect(r.sent).toEqual([]);
    expect(r.actionLog.map((a) => a.action)).toEqual(["silent"]);
    expect(r.actionLog[0].blocked_by).toBe("quiet_hours");
    expect(r.actionLog[0].intended_message).toBe("在忙吗？");
  }, CHILD_TIMEOUT_MS);

  // 疑似 bug：action-log.json 读不出来（写到一半被打断，writeFileSync 不是原子写）时，
  // loadActionLog 返回 []，静默记录等于不存在；随后 appendAction 用新内容覆盖整个文件，
  // 原来那条 quiet_request 永久丢失。
  test("action-log.json 损坏（半截 JSON）：按静默处理，不调模型、不发 ping", () => {
    const truncated = JSON.stringify([
      { time: iso(Date.now()), action: "quiet_request", quiet_until: iso(Date.now() + 20 * H) },
      { time: iso(Date.now()), action: "silent", message: "", reasoning: "x" },
    ], null, 2).slice(0, -20);
    pin(
      () => scenario({ agy: { response: PING }, actionLog: truncated, code: TICK }),
      (r) => (r.threw ? `threw: ${r.threw}` : null),
      (r) => {
        expect(r.llmCalls).toBe(0);
        expect(r.sent).toEqual([]);
        expect(r.value).toBeNull();
        // 原文件一个字节都没动
        expect(r.actionLog).toEqual({ corrupt: truncated });
        expect(r.stderr).toContain("action-log.json 读不出来");
      },
    );
  }, CHILD_TIMEOUT_MS);

  const corruptCopies = (dirs) => readdirSync(dirs.data).filter((f) => f.startsWith("action-log.json.corrupt-"));
  const leftoverTmp = (dirs) => readdirSync(dirs.data).filter((f) => f.includes(".tmp-"));

  test("action-log.json 损坏：原样另存一份带时间戳的副本；连着几轮 tick 只存一份，原文件不被覆盖", () => {
    const truncated = '[\n  {\n    "time": "2026-12-05T00:00:00.000Z",\n    "action": "quiet_request",\n    "quiet_un';
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: PING });
      writeActionLog(dirs, truncated);
      const first = runChild(dirs, TICK);
      const second = runChild(dirs, TICK);
      expect(first.threw).toBeNull();
      expect(second.threw).toBeNull();
      expect(second.llmCalls).toBe(0);
      expect(second.sent).toEqual([]);
      expect(readFileSync(join(dirs.data, "action-log.json"), "utf-8")).toBe(truncated);
      const copies = corruptCopies(dirs);
      expect(copies).toHaveLength(1);
      expect(copies[0]).toMatch(/^action-log\.json\.corrupt-\d{4}-\d{2}-\d{2}T/);
      expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(truncated);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS * 2);

  for (const content of ["{}", "null", '"quiet"', "42"]) {
    test(`action-log.json 是合法 JSON 但不是数组（${content}）：同样按损坏处理，不调模型、不抛`, () => {
      const r = scenario({ agy: { response: PING }, actionLog: content, code: TICK });
      expect(r.threw).toBeNull();
      expect(r.llmCalls).toBe(0);
      expect(r.sent).toEqual([]);
      expect(r.actionLog).toEqual(JSON.parse(content));
    }, CHILD_TIMEOUT_MS);
  }

  test("action-log.json 数组里混着 null / 数字：丢掉这些条目照常工作，里面的 /quiet 仍然有效", () => {
    const quiet = { time: iso(Date.now()), action: "quiet_request", quiet_until: iso(Date.now() + 10 * H) };
    const r = scenario({ agy: { response: PING }, actionLog: [7, quiet, null], code: TICK });
    expect(r.threw).toBeNull();
    expect(r.llmCalls).toBe(0);
    expect(r.sent).toEqual([]);
  }, CHILD_TIMEOUT_MS);

  test("action-log.json 损坏时主人发 /quiet：坏文件原样另存，新日志从这条 /quiet 开始，之后的 tick 被挡", () => {
    const truncated = '[{"time":"2026-12-05T00:00:00.000Z","action":"ping","message":"半截';
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: PING });
      writeActionLog(dirs, truncated);
      const a = runChild(dirs, "m.recordQuietRequest(24); return null;");
      expect(a.threw).toBeNull();
      expect(a.actionLog.map((x) => x.action)).toEqual(["quiet_request"]);
      const copies = corruptCopies(dirs);
      expect(copies).toHaveLength(1);
      expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(truncated);
      const b = runChild(dirs, TICK);
      expect(b.llmCalls).toBe(0);
      expect(b.sent).toEqual([]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS * 2);

  for (const [label, response] of [["ping", PING], ["silent", agyJSON({ action: "silent", message: "", reasoning: "no" })], ["不是 JSON", agyJSON("嗯")]]) {
    test(`模型思考期间 action-log.json 变得读不出来（模型回 ${label}）：不发，也不拿这一轮的记录把坏文件换掉`, () => {
      const garbage = '[{"action":"quiet_request","quiet_until":"2999-01-01T00:00:00.000Z"},{"act';
      const dirs = makeSandbox();
      try {
        setAgy(dirs, { response, sleep: 1 });
        const r = runChild(dirs, `
          const tick = m.selfTick({ sendMessage: ctx.sendMessage });
          await ctx.sleep(300);
          const calledBefore = ctx.llmCalls();
          (await import("fs")).writeFileSync(process.env.ETWIN_DATA_DIR + "/action-log.json", ${JSON.stringify(garbage)});
          await tick;
          return { calledBefore };
        `);
        expect(r.threw).toBeNull();
        expect(r.value.calledBefore).toBe(1);
        expect(r.sent).toEqual([]);
        expect(readFileSync(join(dirs.data, "action-log.json"), "utf-8")).toBe(garbage);
        const copies = corruptCopies(dirs);
        expect(copies).toHaveLength(1);
        expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(garbage);
      } finally {
        rmSync(dirs.root, { recursive: true, force: true });
      }
    }, CHILD_TIMEOUT_MS);
  }

  test("写 action-log 是原子写：先写临时文件再 rename，旧文件的内容不会被就地改写，也不留临时文件", () => {
    // 给旧文件再挂一个硬链接当「快照」：就地写（writeFileSync 直接写目标）会连快照一起改掉，
    // 先写临时文件再 rename 则是换了一个新文件，快照里还是旧内容。
    const old = [{ time: iso(Date.now() - 48 * H), action: "silent", message: "", reasoning: "old" }];
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: PING });
      writeActionLog(dirs, old);
      const snapshot = join(dirs.data, "snapshot-of-old-log");
      linkSync(join(dirs.data, "action-log.json"), snapshot);
      const r = runChild(dirs, "m.recordQuietRequest(24); return null;");
      expect(r.threw).toBeNull();
      expect(r.actionLog.map((x) => x.action)).toEqual(["silent", "quiet_request"]);
      expect(JSON.parse(readFileSync(snapshot, "utf-8"))).toEqual(old);
      expect(leftoverTmp(dirs)).toEqual([]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  test("markAliceReaction 改写 ping 的反应时也是原子写", () => {
    const pingAt = iso(Date.now() - 60_000);
    const old = [{ time: pingAt, action: "ping", message: "嗨", alice_reaction: "unread" }];
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: PING });
      writeActionLog(dirs, old);
      const snapshot = join(dirs.data, "snapshot-of-old-log");
      linkSync(join(dirs.data, "action-log.json"), snapshot);
      const r = runChild(dirs, "return m.markAliceReaction({ withinHours: 24 });");
      expect(r.value).toBe("engaged");
      expect(r.actionLog[0].alice_reaction).toBe("engaged");
      expect(JSON.parse(readFileSync(snapshot, "utf-8"))).toEqual(old);
      expect(leftoverTmp(dirs)).toEqual([]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  test("markAliceReaction 遇到读不出来的 action-log：返回 null、不抛、不改文件", () => {
    for (const content of ["null", "{}", '[{"action":"pi']) {
      const r = scenario({ actionLog: content, code: "return m.markAliceReaction({ withinHours: 24 });" });
      expect(r.threw).toBeNull();
      expect(r.value).toBeNull();
      expect(r.stdout).not.toContain("另存");
    }
  }, CHILD_TIMEOUT_MS * 3);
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

  for (const bad of ["abc", "0", "30m", "-5", "1.5", "99999999999"]) {
    test(`ETWIN_WAKE_INTERVAL_MS="${bad}"：回落到默认 30 分钟并打警告，1.5 秒内定时器一次都不触发`, () => {
      pin(
        () => scenario({ agy: { response: PING }, env: { ETWIN_WAKE_INTERVAL_MS: bad }, code: INTERVAL_SCENARIO }),
        (r) => {
          if (r.threw) return `threw: ${r.threw}`;
          if (!r.value?.startLine) return "没拿到 self-loop 的启动日志";
          return null;
        },
        (r) => {
          expect(timerFirings(r)).toBe(0);
          expect(r.sent).toEqual([]);
          expect(r.value.startLine).toContain(`interval=${DEFAULT_WAKE_INTERVAL_MS}ms`);
          expect(r.stderr).toContain(`ETWIN_WAKE_INTERVAL_MS="${bad}" 不是正整数毫秒`);
        },
      );
    }, CHILD_TIMEOUT_MS);
  }
});

const INTERVAL_SCENARIO_FOR_VALID = `
  const t = m.startSelfLoop({ sendMessage: ctx.sendMessage, runOnStart: false });
  await ctx.sleep(1500);
  clearInterval(t);
  return null;
`;

describe("resolveWakeIntervalMs", () => {
  test("没配 / 空串：默认 30 分钟，不算配错", () => {
    expect(DEFAULT_WAKE_INTERVAL_MS).toBe(30 * 60 * 1000);
    for (const raw of [undefined, null, "", "   "]) {
      expect(resolveWakeIntervalMs(raw)).toEqual({ ms: DEFAULT_WAKE_INTERVAL_MS, invalid: false });
    }
  });

  test("合法的正整数毫秒照常生效，包括很小的值", () => {
    expect(resolveWakeIntervalMs("50")).toEqual({ ms: 50, invalid: false });
    expect(resolveWakeIntervalMs(" 3600000 ")).toEqual({ ms: 3600000, invalid: false });
    expect(resolveWakeIntervalMs("2147483647")).toEqual({ ms: 2147483647, invalid: false });
  });

  test("NaN、0、负数、带单位、小数、超过定时器上限：回落到默认并标记为配错", () => {
    for (const raw of ["abc", "0", "-1", "30m", "1.5", "1e3", "2147483648", "NaN", "Infinity"]) {
      expect(resolveWakeIntervalMs(raw)).toEqual({ ms: DEFAULT_WAKE_INTERVAL_MS, invalid: true });
    }
  });

  test("合法的小间隔真的会按这个间隔触发（50ms 跑 1.5 秒，模型至少被调一次）", () => {
    const r = scenario({ agy: { response: PING }, env: { ETWIN_WAKE_INTERVAL_MS: "50" }, code: INTERVAL_SCENARIO_FOR_VALID });
    expect(r.threw).toBeNull();
    expect(r.llmCalls).toBeGreaterThan(0);
    expect(r.stderr).not.toContain("不是正整数毫秒");
  }, CHILD_TIMEOUT_MS);
});

describe("self-loop 拼提示词", () => {
  test("action-log 里的文字带 $' $` $& 时，交给模型的提示词原文照搬，三个占位符都填上", () => {
    const tricky = "她说 printf $'a\\tb' 报错，还有 $` 和 $& 和 {{interaction_stats_json}}";
    const log = [{ time: iso(Date.now() - H), action: "silent", message: "", reasoning: tricky }];
    const dirs = makeSandbox();
    try {
      setAgy(dirs, { response: agyJSON({ action: "silent", message: "", reasoning: "no" }) });
      writeActionLog(dirs, log);
      const r = runChild(dirs, TICK);
      expect(r.threw).toBeNull();
      expect(r.llmCalls).toBe(1);
      const prompt = readFileSync(join(dirs.agy, "prompt-1"), "utf-8");
      expect(prompt).toContain(JSON.stringify(log, null, 2));
      // 模板自己的三个占位符都被填掉了
      expect(prompt).not.toContain("{{context_json}}");
      expect(prompt).not.toContain("{{action_log_json}}");
      expect(prompt).toContain('"engagement_rate"');
      // reasoning 原文里的 {{interaction_stats_json}} 是字面量，不能被当成占位符再填一遍：
      // 它在提示词里出现两次（context 里的最近动作 + action log），都还在
      expect(prompt.split("{{interaction_stats_json}}").length - 1).toBe(2);
      expect(prompt.split('"engagement_rate"').length - 1).toBe(2);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);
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
  test("message 不是字符串：当作格式错误记一条 error，不发、不抛", () => {
    pin(
      () => scenario({ agy: { response: agyJSON({ action: "ping", message: 123, reasoning: "r" }) }, code: TICK }),
      (r) => {
        if (r.llmCalls !== 1) return `llmCalls=${r.llmCalls}`;
        if (r.sent.length !== 0) return "居然发出去了，场景跟预期不同";
        return null;
      },
      (r) => {
        expect(r.threw).toBeNull();
        expect(r.value).toBeNull();
        expect(r.actionLog.map((a) => a.action)).toEqual(["error"]);
        expect(r.actionLog[0].error).toBe("invalid_message_type");
        expect(r.actionLog[0].raw).toContain('"message":123');
      },
    );
  }, CHILD_TIMEOUT_MS);

  for (const [label, message] of [["数组", ["嗨"]], ["对象", { text: "嗨" }], ["布尔", true], ["数字 0", 0]]) {
    test(`message 是${label}：同样记 invalid_message_type，不发、不抛`, () => {
      const r = scenario({ agy: { response: agyJSON({ action: "ping", message, reasoning: "r" }) }, code: TICK });
      expect(r.threw).toBeNull();
      expect(r.sent).toEqual([]);
      expect(r.actionLog.map((a) => a.action)).toEqual(["error"]);
      expect(r.actionLog[0].error).toBe("invalid_message_type");
    }, CHILD_TIMEOUT_MS);
  }

  test("message 缺失或为 null：仍按空消息降级为 silent（行为不变）", () => {
    for (const decision of [{ action: "ping", reasoning: "r" }, { action: "ping", message: null, reasoning: "r" }]) {
      const r = scenario({ agy: { response: agyJSON(decision) }, code: TICK });
      expect(r.threw).toBeNull();
      expect(r.sent).toEqual([]);
      expect(r.actionLog.map((a) => a.action)).toEqual(["silent"]);
    }
  }, CHILD_TIMEOUT_MS * 2);
});

// distill.js 和 self-loop.js 有同一类问题（String.replace 拼提示词、数据文件「合法 JSON 但不是数组」），
// 借用上面的子进程沙箱一起测：把子进程 import 的模块换成 distill.js。
describe("distill.js：拼提示词与数据文件容错", () => {
  const DISTILL_ENV = {
    HARNESS_SELF_LOOP_PATH: join(ROOT, "distill.js"),
    ETWIN_DISTILL_THRESHOLD: "3",
    ETWIN_DISTILL_KEEP_RECENT: "1",
  };
  // 两条记忆：只回一条时 distill.js 会把数组里的那个对象当成整个输出而放弃，那是另一个问题，这里绕开
  const NEW_MEMORY = [
    { fact: "她在排查 printf 的报错", category: "event", importance: 0.4 },
    { fact: "她习惯贴整段 shell", category: "habit", importance: 0.6 },
  ];
  const history = [
    { role: "user", content: "这行为什么报错：printf $'a\\tb'，还有 $` 和 $&", time: "2026-12-01T00:00:00.000Z" },
    { role: "assistant", content: "$' 是 bash 的 ANSI-C 引号写法", time: "2026-12-01T00:00:01.000Z" },
    { role: "user", content: "懂了", time: "2026-12-01T00:00:02.000Z" },
  ];

  function runDistillIn(dirs) {
    setAgy(dirs, { response: agyJSON(JSON.stringify(NEW_MEMORY)) });
    return runChild(dirs, "return await m.runDistill();", DISTILL_ENV);
  }

  test("对话里带 $' $` $& 时，交给模型的提示词原文照搬，两个占位符都填上", () => {
    const memory = [{ fact: "旧记忆", category: "fact", importance: 0.9 }];
    const dirs = makeSandbox();
    try {
      writeFileSync(join(dirs.data, "conversation-history.json"), JSON.stringify(history));
      writeFileSync(join(dirs.data, "long-term-memory.json"), JSON.stringify(memory));
      const r = runDistillIn(dirs);
      expect(r.threw).toBeNull();
      expect(r.value).toMatchObject({ compressed: 2, new_memory: 2, total_memory: 3 });
      const prompt = readFileSync(join(dirs.agy, "prompt-1"), "utf-8");
      expect(prompt).toContain(JSON.stringify(history.slice(0, 2), null, 2));
      expect(prompt).toContain(JSON.stringify(memory, null, 2));
      expect(prompt).not.toContain("{{conversation_to_compress}}");
      expect(prompt).not.toContain("{{existing_memory}}");
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  for (const content of ["{}", "null", '"x"']) {
    test(`long-term-memory.json 内容为 ${content}：当成没有旧记忆，distill 照常完成并把文件写回合法数组`, () => {
      const dirs = makeSandbox();
      try {
        writeFileSync(join(dirs.data, "conversation-history.json"), JSON.stringify(history));
        writeFileSync(join(dirs.data, "long-term-memory.json"), content);
        const r = runDistillIn(dirs);
        expect(r.threw).toBeNull();
        expect(r.value).toMatchObject({ compressed: 2, new_memory: 2, total_memory: 2 });
        const saved = JSON.parse(readFileSync(join(dirs.data, "long-term-memory.json"), "utf-8"));
        expect(saved.map((m) => m.fact)).toEqual(NEW_MEMORY.map((m) => m.fact));
        // 覆盖之前原文件原样另存了一份，只存一份
        const copies = readdirSync(dirs.data).filter((name) => name.startsWith("long-term-memory.json.corrupt-"));
        expect(copies.length).toBe(1);
        expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(content);
      } finally {
        rmSync(dirs.root, { recursive: true, force: true });
      }
    }, CHILD_TIMEOUT_MS);
  }

  test("long-term-memory.json 是换了格式的旧记忆（对象里包着数组）：distill 覆盖之前把原文件原样另存", () => {
    const original = JSON.stringify({ memories: [{ fact: "旧的重要记忆" }] });
    const dirs = makeSandbox();
    try {
      writeFileSync(join(dirs.data, "conversation-history.json"), JSON.stringify(history));
      writeFileSync(join(dirs.data, "long-term-memory.json"), original);
      const r = runDistillIn(dirs);
      expect(r.threw).toBeNull();
      const copies = readdirSync(dirs.data).filter((name) => name.startsWith("long-term-memory.json.corrupt-"));
      expect(copies.length).toBe(1);
      expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(original);
      expect(r.stderr).toContain("已原样另存");
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  test("long-term-memory.json 数组里混着非对象条目：读得懂的保留，原文件另存一份", () => {
    const original = JSON.stringify([{ fact: "旧记忆", category: "fact", importance: 0.9 }, "一条散落的字符串", null]);
    const dirs = makeSandbox();
    try {
      writeFileSync(join(dirs.data, "conversation-history.json"), JSON.stringify(history));
      writeFileSync(join(dirs.data, "long-term-memory.json"), original);
      const r = runDistillIn(dirs);
      expect(r.threw).toBeNull();
      expect(r.value).toMatchObject({ new_memory: 2, total_memory: 3 });
      const saved = JSON.parse(readFileSync(join(dirs.data, "long-term-memory.json"), "utf-8"));
      expect(saved[0].fact).toBe("旧记忆");
      const copies = readdirSync(dirs.data).filter((name) => name.startsWith("long-term-memory.json.corrupt-"));
      expect(copies.length).toBe(1);
      expect(readFileSync(join(dirs.data, copies[0]), "utf-8")).toBe(original);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  test("long-term-memory.json 是正常数组：不产生副本", () => {
    const dirs = makeSandbox();
    try {
      writeFileSync(join(dirs.data, "conversation-history.json"), JSON.stringify(history));
      writeFileSync(join(dirs.data, "long-term-memory.json"), JSON.stringify([{ fact: "旧记忆", category: "fact", importance: 0.9 }]));
      const r = runDistillIn(dirs);
      expect(r.threw).toBeNull();
      expect(r.value).toMatchObject({ total_memory: 3 });
      expect(readdirSync(dirs.data).filter((name) => name.includes(".corrupt-"))).toEqual([]);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, CHILD_TIMEOUT_MS);

  test("conversation-history.json 不是数组时 shouldDistill 不抛、返回 false", () => {
    for (const content of ["null", "{}", "5"]) {
      const dirs = makeSandbox();
      try {
        writeFileSync(join(dirs.data, "conversation-history.json"), content);
        const r = runChild(dirs, "return m.shouldDistill();", DISTILL_ENV);
        expect(r.threw).toBeNull();
        expect(r.value).toBe(false);
      } finally {
        rmSync(dirs.root, { recursive: true, force: true });
      }
    }
  }, CHILD_TIMEOUT_MS * 3);
});
