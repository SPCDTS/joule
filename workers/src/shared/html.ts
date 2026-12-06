const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] !== "#") return ENTITIES[entity.toLowerCase()] ?? match;
    const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
  });
}

const BLOCK = /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|main|aside|blockquote|pre|dt|dd|figure|figcaption|hr)\b[^>]*>/gi;

export function htmlToText(html: string): { title: string; text: string } {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const body = html.replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|nav|footer|noscript|template|svg|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/\s+/g, " ").replace(BLOCK, "\n").replace(/<[^>]*>/g, " ");
  const text = decodeEntities(body).split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return { title: decodeEntities(title).replace(/\s+/g, " ").trim(), text };
}

export function htmlText(html: string): string {
  return decodeEntities(
    html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "")
      .replace(/<(?:br\b[^>]*|\/(?:p|div|li|h[1-6]))\s*>/giu, "\n").replace(/<[^>]*>/gu, ""),
  );
}
