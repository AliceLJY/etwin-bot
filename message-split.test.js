import { describe, expect, test } from "bun:test";
import { splitMessages, hardChunk, TG_SEGMENT_LIMIT } from "./message-split.js";

describe("splitMessages", () => {
  test("空输入返回空数组", () => {
    expect(splitMessages("")).toEqual([]);
    expect(splitMessages(null)).toEqual([]);
  });

  test("双换行分段并去空白", () => {
    expect(splitMessages("第一段\n\n第二段\n\n\n第三段  ")).toEqual(["第一段", "第二段", "第三段"]);
  });

  test("单段不超限时原样保留", () => {
    const seg = "啊".repeat(TG_SEGMENT_LIMIT);
    expect(splitMessages(seg)).toEqual([seg]);
  });

  // 回归：LLM 产出无双换行的超长段时曾整条发送失败，Alice 收不到回复
  test("无双换行的超长段被硬切，每段都在限内", () => {
    const long = "测".repeat(TG_SEGMENT_LIMIT * 2 + 500);
    const out = splitMessages(long);
    expect(out.length).toBeGreaterThan(1);
    for (const seg of out) expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    expect(out.join("")).toBe(long);
  });

  test("超长段优先在换行处断开", () => {
    const part = "行".repeat(3000);
    const text = `${part}\n${part}`;
    const out = hardChunk(text);
    expect(out[0]).toBe(part);
    expect(out[1]).toBe(part);
  });
});

// ---- 边界补充：上限两侧、表情/代理对、代码块与链接、拼回不丢字 ----
const noSpace = (s) => s.replace(/\s+/g, "");

describe("hardChunk / splitMessages 边界", () => {
  test("刚好 4000 字一段、4001 字两段，拼回逐字相同", () => {
    const exact = "字".repeat(TG_SEGMENT_LIMIT);
    expect(hardChunk(exact)).toEqual([exact]);
    const over = "字".repeat(TG_SEGMENT_LIMIT + 1);
    const out = hardChunk(over);
    expect(out.map((s) => s.length)).toEqual([TG_SEGMENT_LIMIT, 1]);
    expect(out.join("")).toBe(over);
  });

  test("只有空白的输入：一段都不发", () => {
    expect(splitMessages(" \n\n\t\n\n  ")).toEqual([]);
  });

  test("全是表情（偶数个代理对）：每段不超限，拼回逐字相同", () => {
    const emoji = "😀".repeat(2500); // 5000 个 UTF-16 码元
    const out = splitMessages(emoji);
    expect(out.length).toBe(2);
    for (const seg of out) expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    expect(out.join("")).toBe(emoji);
  });

  test("超长段中的链接：上限附近有空格时在空格处断，链接完整落在一段里", () => {
    const url = "https://example.com/a/very/long/path?with=query&and=more";
    const text = "说".repeat(3900) + " " + url + " " + "完".repeat(500);
    const out = splitMessages(text);
    for (const seg of out) expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    expect(out.some((seg) => seg.includes(url))).toBe(true);
    expect(noSpace(out.join(""))).toBe(noSpace(text));
  });

  test("混合中文、表情、代码块、链接的长回复：每段不超限，去掉空白后拼回不丢字", () => {
    const para = (i) => `第${i}段：看看这个 👉 https://example.com/p/${i} 🎉\n\`\`\`js\nconst x${i} = ${i};\n\`\`\`\n` + "内容".repeat(900);
    const text = Array.from({ length: 6 }, (_, i) => para(i)).join("\n\n") + "\n" + "尾".repeat(9000);
    const out = splitMessages(text);
    expect(out.length).toBeGreaterThan(6);
    for (const seg of out) {
      expect(seg.length).toBeGreaterThan(0);
      expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    }
    expect(noSpace(out.join(""))).toBe(noSpace(text));
  });

  test("自定义更小的上限同样每段不超限（防止切分逻辑只对 4000 碰巧成立）", () => {
    const text = "abc def ".repeat(300) + "x".repeat(777);
    for (const limit of [7, 10, 64, 100]) {
      const out = hardChunk(text, limit);
      for (const seg of out) expect(seg.length).toBeLessThanOrEqual(limit);
      expect(noSpace(out.join(""))).toBe(noSpace(text));
    }
  });

  const wellFormed = (seg) => (typeof seg.isWellFormed === "function"
    ? seg.isWellFormed()
    : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(seg));

  // 原来的 bug：硬切按 UTF-16 下标在 limit 处切，碰上表情（代理对）会把一个字符劈成两半，
  // 前一段结尾留下孤立的高位代理、后一段开头是孤立的低位代理。Telegram 按 UTF-8 收文本，
  // 这样的段很可能被拒（400），这条回复就整段发不出去。
  // （原钉子里「前提不成立就正常返回」的写法放在普通测试里会变成空过，这里都改成了断言。）
  test("硬切不劈开表情的代理对：切出的每段都是合法字符串，拼回逐字相同", () => {
    const text = "a" + "😀".repeat(2500); // 第 4000 个码元落在一对代理的中间
    const out = hardChunk(text);
    expect(out.join("")).toBe(text);
    for (const seg of out) expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    expect(out.filter((seg) => !wellFormed(seg))).toEqual([]);
    // 第一段让出一个码元，停在完整的表情后面
    expect(out.map((seg) => seg.length)).toEqual([TG_SEGMENT_LIMIT - 1, text.length - (TG_SEGMENT_LIMIT - 1)]);
  });

  test("硬切点落在偶数 / 奇数偏移、连续多段：都不劈开代理对", () => {
    for (const prefix of ["", "a", "ab", "abc"]) {
      const text = prefix + "🎉".repeat(7000); // 14000 多个码元，要切成 4 段
      const out = hardChunk(text);
      expect(out.length).toBe(4);
      expect(out.join("")).toBe(text);
      for (const seg of out) {
        expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
        expect(wellFormed(seg)).toBe(true);
      }
    }
  });

  test("ZWJ 组合表情被切开时：两段各自仍是合法字符串，拼回逐字相同（切在组合中间可以接受）", () => {
    const family = "👨\u200d👩\u200d👧\u200d👦"; // 11 个码元：4 个代理对 + 3 个 ZWJ
    for (const prefix of ["", "a", "ab", "abc", "abcd", "abcde"]) {
      const text = prefix + family.repeat(500);
      const out = hardChunk(text);
      expect(out.length).toBe(2);
      expect(out.join("")).toBe(text);
      for (const seg of out) {
        expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
        expect(wellFormed(seg)).toBe(true);
      }
    }
  });

  test("上限小到放不下一个表情时：宁可超一个码元也不劈开，且不会死循环", () => {
    const out = hardChunk("😀😀😀", 1);
    expect(out).toEqual(["😀", "😀", "😀"]);
    expect(hardChunk("a😀b😀", 2)).toEqual(["a", "😀", "b", "😀"]);
  });

  // 原来的 bug：在换行处断开后，下一段开头被 trim()，代码块里缩进的那一行丢了缩进。
  test("在换行处断开：只去掉断开处那个换行，下一段开头那行代码的缩进保留", () => {
    const text = "x".repeat(3000) + "\n" + "    return " + "y".repeat(1500);
    const out = hardChunk(text);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe("x".repeat(3000));
    expect(out[1]).toBe("    return " + "y".repeat(1500));
    // 拼回去只少了断开处那一个换行
    expect(out.join("\n")).toBe(text);
  });

  test("在换行处断开：Tab 缩进同样保留；Windows 换行（\\r\\n）不在上一段末尾留下 \\r", () => {
    const tab = hardChunk("x".repeat(3000) + "\n" + "\t\tif (ok) {" + "y".repeat(1500));
    expect(tab[1].startsWith("\t\tif (ok) {")).toBe(true);
    const crlf = hardChunk("x".repeat(3000) + "\r\n" + "  z" + "y".repeat(1500));
    expect(crlf).toEqual(["x".repeat(3000), "  z" + "y".repeat(1500)]);
  });

  test("连着断三段的缩进代码：每段开头的缩进都在，去掉断开处的换行后逐字拼回", () => {
    const line = (i) => "        " + `line${i} = ` + "v".repeat(2985);
    const text = [0, 1, 2].map(line).join("\n");
    const out = hardChunk(text);
    expect(out).toEqual([0, 1, 2].map(line));
  });

  test("在空格处断开：只去掉那一个空格，后面跟着的换行和缩进不动", () => {
    // 上限之内没有换行（换行在第 4051 个字符），所以在第 3900 个字符的空格处断
    const text = "x".repeat(3900) + " " + "y".repeat(150) + "\n    z" + "w".repeat(200);
    const out = hardChunk(text);
    expect(out).toEqual(["x".repeat(3900), "y".repeat(150) + "\n    z" + "w".repeat(200)]);
  });

  test("切出来只剩空白的段不发；最后一段末尾的空白去掉", () => {
    const out = hardChunk("x".repeat(3000) + "\n" + " ".repeat(3000) + "\n" + "y".repeat(3000) + "  \n");
    for (const seg of out) {
      expect(seg.trim().length).toBeGreaterThan(0);
      expect(seg).toBe(seg.trimEnd());
      expect(seg.length).toBeLessThanOrEqual(TG_SEGMENT_LIMIT);
    }
    expect(noSpace(out.join(""))).toBe("x".repeat(3000) + "y".repeat(3000));
  });
});
