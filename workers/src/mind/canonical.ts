const PRESERVED_PUNCT = new Set(["-", "%", "‰", "‱", "#", "/", "&", "@"]);
const WORD_END_RE = /[\p{L}\p{N}]$/u;
const WORD_START_RE = /^[\p{L}\p{N}]/u;

/**
 * 规整记忆正文以生成精确去重键：
 * - NFKC 折叠全半角字母、数字、单位（如 ℃ -> °C）与常见符号（＋/－ -> +/-），并将 Unicode 减号 − (U+2212) 统一为 -；
 * - 保留正负号、数学/比较/货币/单位符号及数字/词内小数点、数字间冒号，避免将 +5 与 -5 等带符号事实误判重复；
 * - 仅将空白、控制/零宽格式符与句子标点（句号、逗号、括号、引号、反引号、破折号等）折叠为单个空格并转小写。
 */
export function normalizeMemoryKey(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\u2212/g, "-")
    .replace(/[\p{P}\p{Cc}\u0060\u200B\s]/gu, (ch, offset: number, src: string) => {
      if (PRESERVED_PUNCT.has(ch)) return ch;
      if (ch === ".") {
        // 切片取最多 2 个 UTF-16 码元即可覆盖代理对，避免按全文切片
        const before = src.slice(Math.max(0, offset - 2), offset);
        const after = src.slice(offset + 1, offset + 3);
        if (WORD_END_RE.test(before) && WORD_START_RE.test(after)) return ch;
        if (!before.endsWith(".") && !WORD_END_RE.test(before) && /^\d/.test(after)) return ch;
        return " ";
      }
      if (ch === ":") {
        const prev = src[offset - 1];
        const next = src[offset + 1];
        if (prev !== undefined && next !== undefined && /\d/.test(prev) && /\d/.test(next)) return ch;
        return " ";
      }
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
