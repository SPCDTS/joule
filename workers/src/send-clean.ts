const URL_TEXT = /https?:\/\/[^\s<>()\[\]"'`　-〿＀-￯\uE200-\uE202]+/g;
const MARKDOWN_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
const HAS_PUA = /[\uE200-\uE202]/, ENTITY_TAG = /\uE200entity\uE202([^\uE201]*)\uE201/g;
const PUA_TAG = /([ \t]*)\uE200[^\uE201]*\uE201/g, UNCLOSED_PUA_TAG = /[ \t]*\uE200[^\uE201\r\n]*$/gm, STRAY_PUA = /[\uE200-\uE202]/g;
const TRAILING_PUNCT_OR_SPACE = /^(?:$|[\s.,;:!?，。；：！？、）》」』\]\)])/;

export function stripProviderMarkup(text: string): string {
  if (!HAS_PUA.test(text)) return text;
  return text
    .replace(ENTITY_TAG, (_m, raw: string) => { try { const p: unknown = JSON.parse(raw); if (Array.isArray(p) && typeof p[1] === "string") return p[1]; } catch {} return ""; })
    .replace(PUA_TAG, (m, sp: string, off: number, src: string) => !sp ? "" : TRAILING_PUNCT_OR_SPACE.test(src.slice(off + m.length)) ? "" : sp)
    .replace(UNCLOSED_PUA_TAG, "").replace(STRAY_PUA, "");
}
function stripTracking(url: string): string {
  const hash = url.indexOf("#"), frag = hash < 0 ? "" : url.slice(hash), base = hash < 0 ? url : url.slice(0, hash), mark = base.indexOf("?");
  if (mark < 0) return url;
  const kept = base.slice(mark + 1).split("&").filter(p => p && !/^utm_/i.test(p));
  return base.slice(0, mark) + (kept.length ? "?" + kept.join("&") : "") + frag;
}
export function cleanOutgoing(text: string): string {
  return stripProviderMarkup(text)
    .replace(MARKDOWN_LINK, (_m, label: string, url: string) => { const c = stripTracking(url); return label.trim() === url || label.trim() === c ? c : `${label}（${c}）`; })
    .replace(URL_TEXT, stripTracking);
}
