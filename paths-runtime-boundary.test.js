// paths-runtime-boundary.test.js — 路径里带空格 / 中文、文件不存在、文件内容损坏时的行为
//
// paths.js 在 import 时就按 env 算好 DATA_DIR / FILE_DIR，所以 env 相关的场景放到子进程里跑，
// 数据目录全部指向临时目录；runtime-files.js 是纯函数，直接在本进程测，落盘也只写临时目录。

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, relative, resolve } from "path";
import { spawnSync } from "child_process";
import { createGeneratedFilePath, createInboundFilePath, sanitizeInboundFilename } from "./runtime-files.js";

const ROOT = import.meta.dir;

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "etwin 路径 测试-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function inside(root, target) {
  const child = relative(resolve(root), target);
  return child !== "" && !child.startsWith("..") && !child.startsWith("/");
}

// 子进程里 import paths.js，按给定 env 打印它算出来的路径；可选执行一段额外代码
function pathsInChild(env, extra = "") {
  const script = `
    const p = await import(${JSON.stringify(join(ROOT, "paths.js"))});
    let extra = null;
    try { extra = await (async () => { ${extra} })(); } catch (e) { extra = { threw: String(e?.code || e?.message || e) }; }
    console.log("__HARNESS__" + JSON.stringify({ PROJECT_DIR: p.PROJECT_DIR, DATA_DIR: p.DATA_DIR, FILE_DIR: p.FILE_DIR, extra }));
  `;
  const clean = { ...process.env };
  delete clean.ETWIN_DATA_DIR;
  delete clean.ETWIN_FILE_DIR;
  delete clean.ETWIN_INSTANCE;
  const r = spawnSync(process.execPath, ["-e", script], { cwd: ROOT, encoding: "utf-8", env: { ...clean, ...env }, timeout: 20000 });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("__HARNESS__"));
  if (!line) throw new Error(`paths harness failed: status=${r.status}\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(line.slice("__HARNESS__".length));
}

describe("paths.js：数据目录配置", () => {
  test("绝对路径里带空格和中文：原样使用，ensureRuntimeDirs 能建出来、dataPath 拼在里面", () => {
    withTempDir((tmp) => {
      const data = join(tmp, "我的 数据");
      const files = join(tmp, "收到的 文件");
      const r = pathsInChild(
        { ETWIN_DATA_DIR: data, ETWIN_FILE_DIR: files },
        `p.ensureRuntimeDirs(); const f = p.dataPath("action-log.json"); require("fs").writeFileSync(f, "[]"); return f;`,
      );
      expect(r.DATA_DIR).toBe(data);
      expect(r.FILE_DIR).toBe(files);
      expect(r.extra).toBe(join(data, "action-log.json"));
      expect(readFileSync(join(data, "action-log.json"), "utf-8")).toBe("[]");
      expect(existsSync(files)).toBe(true);
    });
  });

  test("相对路径按项目目录解析，而不是按启动时的当前目录（launchd 的 cwd 不可靠）", () => {
    const r = pathsInChild({ ETWIN_DATA_DIR: "运行 数据/data", ETWIN_FILE_DIR: "./files x" });
    expect(r.DATA_DIR).toBe(join(r.PROJECT_DIR, "运行 数据", "data"));
    expect(r.FILE_DIR).toBe(join(r.PROJECT_DIR, "files x"));
  });

  test("不设 env：数据目录默认在项目下的 data/；非默认实例的文件目录按实例名分开", () => {
    const def = pathsInChild({});
    expect(def.DATA_DIR).toBe(join(def.PROJECT_DIR, "data"));
    expect(def.FILE_DIR).toBe(join(def.PROJECT_DIR, "files"));
    const kimi = pathsInChild({ ETWIN_INSTANCE: "kimi" });
    expect(kimi.FILE_DIR).toBe(join(kimi.PROJECT_DIR, "files-kimi"));
  });

  test("env 设成空字符串：等同于没设，回落到默认目录（不会变成当前目录）", () => {
    const r = pathsInChild({ ETWIN_DATA_DIR: "", ETWIN_FILE_DIR: "" });
    expect(r.DATA_DIR).toBe(join(r.PROJECT_DIR, "data"));
    expect(r.FILE_DIR).toBe(join(r.PROJECT_DIR, "files"));
  });
});

describe("paths.js：readPromptFile", () => {
  test("带空格和中文的路径：优先读同目录的 .local.md，没有就读原文件", async () => {
    const { readPromptFile } = await import("./paths.js");
    withTempDir((tmp) => {
      const dir = join(tmp, "提示 词");
      mkdirSync(dir);
      const base = join(dir, "回复 模板.md");
      writeFileSync(base, "公开版");
      expect(readPromptFile(base)).toBe("公开版");
      writeFileSync(join(dir, "回复 模板.local.md"), "本地版");
      expect(readPromptFile(base)).toBe("本地版");
    });
  });

  test("文件不存在：抛 ENOENT，而不是返回空模板（空模板会让模型拿到空提示词照样回话）", async () => {
    const { readPromptFile } = await import("./paths.js");
    withTempDir((tmp) => {
      let code = null;
      try {
        readPromptFile(join(tmp, "不存在 的.md"));
      } catch (e) {
        code = e.code;
      }
      expect(code).toBe("ENOENT");
    });
  });

  test("只有 .local.md 时也能读到（公开模板被删也不影响本机）", async () => {
    const { readPromptFile } = await import("./paths.js");
    withTempDir((tmp) => {
      writeFileSync(join(tmp, "p.local.md"), "只有本地");
      expect(readPromptFile(join(tmp, "p.md"))).toBe("只有本地");
    });
  });
});

describe("runtime-files.js：带空格、中文、怪字符的名字和目录", () => {
  test("根目录带空格和中文：生成的路径在根目录里，并且真的能写进去", () => {
    withTempDir((tmp) => {
      const root = join(tmp, "收到 的 文件");
      mkdirSync(root);
      const target = createInboundFilePath(root, "会议 纪要（终稿）.docx", { now: 1, nonce: "n1" });
      expect(dirname(target)).toBe(root);
      expect(basename(target)).toBe("1-n1-会议-纪要_终稿_.docx");
      writeFileSync(target, "x");
      expect(readFileSync(target, "utf-8")).toBe("x");
    });
  });

  test("相对根目录：解析成绝对路径，结果仍在根目录里", () => {
    const target = createInboundFilePath("相对 目录/files", "a.txt", { now: 2, nonce: "n2" });
    expect(target).toBe(resolve("相对 目录/files", "2-n2-a.txt"));
  });

  test("根目录为空或全是空白：直接拒绝，不会落到当前目录", () => {
    expect(() => createInboundFilePath("", "a.txt", { now: 1, nonce: "n" })).toThrow();
    expect(() => createInboundFilePath("   ", "a.txt", { now: 1, nonce: "n" })).toThrow();
    expect(() => createGeneratedFilePath("", "img", ".png", { now: 1, nonce: "n" })).toThrow();
  });

  test("全角斜杠、全角点这类 NFKC 后变成路径符号的名字：只保留最后一级，不会逃出目录", () => {
    const names = ["..／..／etc／passwd", "．．/．．/secret.txt", "a/../../b.pdf", "..\\..\\win.ini", "‮gnp.exe"];
    for (const name of names) {
      const safe = sanitizeInboundFilename(name);
      expect(safe).not.toMatch(/[\\/]/);
      expect(safe.startsWith(".")).toBe(false);
      const target = createInboundFilePath("/tmp/etwin root", name, { now: 3, nonce: "n3" });
      expect(inside("/tmp/etwin root", target)).toBe(true);
    }
    expect(sanitizeInboundFilename("..／..／etc／passwd")).toBe("passwd");
  });

  test("缺名字、空名字、只有点：一律给 file，不抛错", () => {
    for (const name of [undefined, null, "", ".", "..", "...", "   ", "\u0000\u0001"]) {
      expect(sanitizeInboundFilename(name)).toBe("file");
    }
  });

  test("中文超长名字截到 120 字节以内，不会把一个汉字截成半个，扩展名保留", () => {
    const safe = sanitizeInboundFilename(`${"报".repeat(80)}.pdf`);
    expect(Buffer.byteLength(safe)).toBeLessThanOrEqual(120);
    expect(safe.isWellFormed()).toBe(true);
    expect(Buffer.from(safe, "utf-8").toString("utf-8")).toBe(safe);
    expect(safe.endsWith(".pdf")).toBe(true);
  });

  test("时间戳和随机串不合法时拒绝：负数、小数、超大数、带路径符号", () => {
    for (const now of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, "abc"]) {
      expect(() => createInboundFilePath("/tmp/x", "a.txt", { now, nonce: "n" })).toThrow();
    }
    for (const nonce of ["", "a/b", "a b", "中文", "x".repeat(65)]) {
      expect(() => createInboundFilePath("/tmp/x", "a.txt", { now: 1, nonce })).toThrow();
    }
  });
});
