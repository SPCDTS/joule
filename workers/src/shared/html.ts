const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

function decodeEntities(text: string, hexPrefixRe: RegExp): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] !== "#") return ENTITIES[entity.toLowerCase()] ?? match;
    const code = hexPrefixRe.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
  });
}

const BLOCK = /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|main|aside|blockquote|pre|dt|dd|figure|figcaption|hr)\b[^>]*>/gi;

/** 抽正文：去掉脚本、样式、导航、页脚与 noscript，块级标签换成换行，链接只留文字。 */
export function htmlToText(html: string): { title: string; text: string } {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const body = html.replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|nav|footer|noscript|template|svg|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    // 源码里的换行只是空白；先压平，再按块级标签断行。
    .replace(/\s+/g, " ").replace(BLOCK, "\n").replace(/<[^>]*>/g, " ");
  const text = decodeEntities(body, /^#x/i).split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return { title: decodeEntities(title, /^#x/i).replace(/\s+/g, " ").trim(), text };
}

/** 轻量邮件 HTML 转纯文本：去 script/style、块级标签断行并解码常见实体。 */
export function htmlText(html: string): string {
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<(?:br\b[^>]*|\/(?:p|div|li|h[1-6]))\s*>/giu, "\n").replace(/<[^>]*>/gu, "")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (whole: string, entity: string) => {
      if (!entity.startsWith("#")) return ENTITIES[entity.toLowerCase()] ?? whole;
      const code = entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    });
}
