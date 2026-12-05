// message-split.js — Telegram 消息切分：双换行分自然段 + 单条 4096 上限硬切兜底

// TG 单条上限 4096 字符，留余量取 4000：超长段不硬切会让 sendMessage 整条失败，Alice 收不到回复
export const TG_SEGMENT_LIMIT = 4000;

// 硬切点不能落在一个代理对（表情等 BMP 之外的字符）中间：劈开后两段都不是合法字符串
function cutSplitsSurrogatePair(text, cut) {
  const before = text.charCodeAt(cut - 1);
  const after = text.charCodeAt(cut);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function hardChunk(segment, limit = TG_SEGMENT_LIMIT) {
  if (segment.length <= limit) return [segment];
  const chunks = [];
  // 只有空白的段不发（Telegram 不收空消息）；段尾空白去掉，段首的缩进留着
  const push = (chunk) => { if (chunk.trim()) chunks.push(chunk.trimEnd()); };
  let rest = segment;
  while (rest.length > limit) {
    // 优先在换行/空格处断；都太靠前就在 limit 处硬切
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut >= limit * 0.5) {
      // 在换行/空格处断：只去掉断开处这一个字符，下一段开头的缩进原样保留
      push(rest.slice(0, cut));
      rest = rest.slice(cut + 1);
      continue;
    }
    // 硬切：按码位边界切，不劈开代理对（切在 ZWJ 组合表情中间可以接受，两段仍是合法字符串）
    cut = limit;
    if (cutSplitsSurrogatePair(rest, cut)) cut -= 1;
    if (cut === 0) cut = 2; // limit 小到放不下一个完整字符时，宁可超一个码元也不劈开
    push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  push(rest);
  return chunks;
}

export function splitMessages(text) {
  if (!text) return [];
  return text
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .flatMap((s) => hardChunk(s));
}
