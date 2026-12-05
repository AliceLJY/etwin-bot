// llm-boundary.test.js — Claude SDK 后端在超时、报错、半截输出时的边界
//
// 和 llm-timeout.test.js 一样，用 opts.queryFn 打桩替代真实 SDK，用 opts.sessionStore
// 替代落盘的 session 文件；不联网、不起子进程。

import { describe, expect, test } from "bun:test";
import { callClaudeSDK, parseDecisionJSON } from "./llm.js";

function memoryStore(initial = null) {
  const saved = [];
  let current = initial;
  return {
    saved,
    load: () => current,
    save: (kind, id) => { saved.push([kind, id]); current = id; },
  };
}

// 把一串事件包成 SDK Query 的样子；hangAfter=true 时吐完事件后一直挂着，直到 close()
function scriptedQuery(events, { hangAfter = false, throwAfter = null } = {}) {
  const calls = [];
  const fn = ({ prompt, options }) => {
    calls.push({ prompt, resume: options.resume || null });
    let release;
    return {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev;
        if (throwAfter) throw throwAfter;
        if (hangAfter) await new Promise((resolve) => { release = resolve; });
      },
      close() { release?.(); },
    };
  };
  fn.calls = calls;
  return fn;
}

const assistant = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

async function settle(promise) {
  try {
    return { value: await promise, error: null };
  } catch (error) {
    return { value: undefined, error };
  }
}

describe("callClaudeSDK 超时与报错", () => {
  test("先吐了半句再卡住：按超时报错，半句不会当作回复返回，也不会自动重发", async () => {
    const q = scriptedQuery([{ type: "system", session_id: "s1" }, assistant("我想说的是")], { hangAfter: true });
    const store = memoryStore();
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: store, timeoutMs: 30, fresh: true }));
    expect(r.value).toBeUndefined();
    expect(r.error?.message).toBe("Claude SDK timed out after 30ms");
    expect(q.calls).toHaveLength(1);
    expect(store.saved).toEqual([]);
  });

  test("吐了半句后进程报错（非超时、非 resume 错误）：原样抛出、不重试、不返回半句", async () => {
    const q = scriptedQuery([assistant("前半句")], { throwAfter: new Error("Claude Code process exited with code 1") });
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: memoryStore("sid-old"), timeoutMs: 1000 }));
    expect(r.value).toBeUndefined();
    expect(r.error?.message).toBe("Claude Code process exited with code 1");
    expect(q.calls).toHaveLength(1);
  });

  test("resume 报错只自动重试一次：新 session 也失败时直接抛出，不会无限重试", async () => {
    const q = scriptedQuery([], { throwAfter: new Error("session not found") });
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: memoryStore("sid-old"), timeoutMs: 1000 }));
    expect(r.error?.message).toBe("session not found");
    expect(q.calls.map((c) => c.resume)).toEqual(["sid-old", null]);
  });

  test("正常流式输出：多段 assistant 文本拼接返回，result 字段不重复追加", async () => {
    const q = scriptedQuery([
      { type: "system", session_id: "s-new" },
      assistant("你好"),
      assistant("呀"),
      { type: "result", subtype: "success", is_error: false, result: "你好呀" },
    ]);
    const store = memoryStore();
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: store, timeoutMs: 1000 }));
    expect(r.error).toBeNull();
    expect(r.value).toBe("你好呀");
    expect(store.saved).toEqual([["reactive", "s-new"]]);
  });

  // 疑似 bug：SDK 在 API 报错（额度不足、401、529 过载等）时，会给一条 subtype=success、
  // is_error=true 的 result，result 字段就是报错原文。callClaudeSDK 不看 is_error，
  // 只要前面没有 assistant 文本就把 result 当回复返回——报错原文会以 E-Twin 的口吻发给主人，
  // 写进对话历史，并且这个 session 还会被存下来下次继续 resume。
  test.failing("疑似 bug：result 带 is_error=true 时，报错原文被当成正常回复返回", async () => {
    const errorText = "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}";
    const q = scriptedQuery([
      { type: "system", session_id: "s-err" },
      { type: "result", subtype: "success", is_error: true, result: errorText },
    ]);
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: memoryStore(), timeoutMs: 1000, fresh: true }));
    if (r.error && r.error.message !== errorText) return; // 以别的原因失败：钉子失效，正常返回让 test.failing 变红
    expect(r.value).not.toBe(errorText);
  });

  // 疑似 bug：模型一个字没说（没有 assistant 文本，result 为空）时返回空字符串。
  // agy / kimi / codex 后端此时都会抛「returned empty」，bot.js 把它换成「你再发一遍」；
  // Claude 后端返回 ""，bot.js 的 sendAsMulti 什么都不发——主人发了消息却等不到任何回应。
  test.failing("疑似 bug：Claude 后端空回复不报错，主人那边收不到任何回应", async () => {
    const q = scriptedQuery([
      { type: "system", session_id: "s-empty" },
      { type: "result", subtype: "success", is_error: false, result: "" },
    ]);
    const r = await settle(callClaudeSDK("hi", { queryFn: q, sessionStore: memoryStore(), timeoutMs: 1000, fresh: true }));
    if (r.error) return; // 已经会报错：钉子失效，正常返回让 test.failing 变红
    expect(r.value).not.toBe("");
  });
});

describe("parseDecisionJSON 对畸形输出的态度", () => {
  test("前后带解释文字的单个对象：照常解析", () => {
    expect(parseDecisionJSON("想了想：\n{\"action\":\"silent\",\"message\":\"\"}\n就这样")).toEqual({ action: "silent", message: "" });
  });

  test("两个对象挤在一起：抛错，不会挑其中一个执行", () => {
    expect(() => parseDecisionJSON('{"action":"silent"} 改主意 {"action":"ping","message":"嗨"}')).toThrow();
  });

  test("没有对象 / 空字符串：抛 No JSON object found", () => {
    expect(() => parseDecisionJSON("")).toThrow("No JSON object found");
    expect(() => parseDecisionJSON("我决定不说话")).toThrow("No JSON object found");
  });

  test("消息里带大括号的正常决策：整体解析，不被消息内容截断", () => {
    const d = { action: "ping", message: "看这段：{ a: 1 }，还有 }", reasoning: "r" };
    expect(parseDecisionJSON("```json\n" + JSON.stringify(d) + "\n```")).toEqual(d);
  });
});
