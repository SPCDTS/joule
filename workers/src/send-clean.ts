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
export const IM_MAX_TEXT_CHARS = 4000;
export type ImSessionFooterState =
  | { kind: "running" }
  | { kind: "background"; subagents?: number }
  | { kind: "stopped" };

export function formatImStatusLine(state: ImSessionFooterState): string {
  if (state.kind === "running") return "⏳ 状态：运行中";
  if (state.kind === "background") {
    return state.subagents && state.subagents > 0
      ? `⏳ 状态：后台运行中（${state.subagents} 个子任务）`
      : "⏳ 状态：后台运行中";
  }
  return "✓ 状态：已结束";
}

export function resolveImSessionFooterState(input: {
  final: boolean;
  hasContinuingToolsInRound: boolean;
  pendingInRoundSubagentDispatches: number;
  runningSubagents: number;
  queuedSubagentReports: number;
  queuedMessages: number;
}): ImSessionFooterState {
  if (!input.final || input.hasContinuingToolsInRound || input.queuedMessages > 0) return { kind: "running" };
  if (input.pendingInRoundSubagentDispatches > 0) return { kind: "background" };
  if (input.runningSubagents > 0) return { kind: "background", subagents: input.runningSubagents };
  if (input.queuedSubagentReports > 0) return { kind: "background" };
  return { kind: "stopped" };
}

const IM_STATUS_LINE_RE = /(?:^|\r?\n\r?\n)(?:⏳ 状态：(?:运行中|后台运行中(?:（\d+ 个子任务）)?)|✓ 状态：已结束)\s*$/;

function sliceCodeUnitsSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const code = text.charCodeAt(maxChars - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

export function stripImStatusLine(text: string): string {
  return text.replace(IM_STATUS_LINE_RE, "").trimEnd();
}

export function appendImStatusLine(text: string, state: ImSessionFooterState, maxChars = IM_MAX_TEXT_CHARS): string {
  const line = formatImStatusLine(state);
  const body = text.trimEnd();
  if (!body) return sliceCodeUnitsSafe(line, maxChars);
  const sep = "\n\n";
  if (body.endsWith(line)) {
    if (body.length <= maxChars) return body;
    const stripped = body.slice(0, body.length - line.length).trimEnd();
    if (!stripped) return sliceCodeUnitsSafe(line, maxChars);
    const budget = Math.max(0, maxChars - sep.length - line.length - 1);
    return budget > 0 ? `${sliceCodeUnitsSafe(stripped, budget).trimEnd()}…${sep}${line}` : sliceCodeUnitsSafe(line, maxChars);
  }
  if (body.length + sep.length + line.length <= maxChars) return `${body}${sep}${line}`;
  const budget = Math.max(0, maxChars - sep.length - line.length - 1);
  return budget > 0 ? `${sliceCodeUnitsSafe(body, budget).trimEnd()}…${sep}${line}` : sliceCodeUnitsSafe(line, maxChars);
}

export function cleanOutgoing(text: string): string {
  return stripProviderMarkup(text)
    .replace(MARKDOWN_LINK, (_m, label: string, url: string) => { const c = stripTracking(url); return label.trim() === url || label.trim() === c ? c : `${label}（${c}）`; })
    .replace(URL_TEXT, stripTracking);
}
