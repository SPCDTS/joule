import type { MemoryRow } from "./types";
import type { MemoryStore } from "./store";
import { formatBeijingTime } from "./time";

const scopeLabel = (scope: string) => scope.startsWith("group:") ? "群 " + scope.slice(6) : scope.startsWith("private:") ? "私聊 " + scope.slice(8) : scope;
const when = (sec: number) => { const f = formatBeijingTime(sec * 1000); return f.endsWith(" 00:00") ? f.slice(0, 10) : f; };
const day = (sec: number) => formatBeijingTime(sec * 1000).slice(0, 10);
const fence = (text: string) => text.replace(/<\/memory\s*>/gi, "</memory_>");

export function memoryTiming(row: Pick<MemoryRow, "kind" | "since" | "until" | "due_at" | "done_at">): string {
  if (row.kind === "commitment" && row.done_at !== null) return `已完成 ${when(row.done_at)}`;
  if (row.kind === "commitment" && row.due_at !== null) return `截止 ${when(row.due_at)}`;
  if (row.kind === "episode" && row.since !== null) return row.until !== null ? `${day(row.since)} 至 ${day(row.until)}` : day(row.since);
  if (row.since !== null && row.until !== null) return `${day(row.since)} 至 ${day(row.until)}`;
  if (row.since !== null) return `${day(row.since)} 起`;
  if (row.until !== null) return `至 ${day(row.until)}`;
  return "";
}

export function formatMemoryLine(row: MemoryRow, label: (scope: string) => string = scopeLabel): string {
  const timing = memoryTiming(row);
  const source = row.source_scope ? `${label(row.source_scope)}${row.source_message_id ? ` #${row.source_message_id}` : ""}`
    : row.author === "dashboard" ? "面板" : "";
  return `#${row.id} [${row.kind}${row.status === "active" ? "" : "·" + row.status}]${timing ? ` (${timing})` : ""} ${row.text}${source ? ` ← 来源 ${source}` : ""}`;
}

export async function renderCommitmentsSection(store: MemoryStore): Promise<string | undefined> {
  const commitments = await store.openCommitments();
  if (!commitments.length) return undefined;
  return ["未完成的承诺：", ...commitments.map(r => `- #${r.id}${memoryTiming(r) ? ` (${memoryTiming(r)})` : ""} ${r.text}`)].join("\n");
}

export async function renderMemorySection(store: MemoryStore, options: { includeCommitments?: boolean } = {}): Promise<string | undefined> {
  const { profile, deltas } = await store.profileDeltas();
  const commitments = (options.includeCommitments ?? true) ? await store.openCommitments() : [];
  const profileText = profile.text.trim();
  const deltaLines: string[] = [];
  for (let used = 0, i = 0; i < deltas.length; i++) {
    const r = deltas[i]!, t = memoryTiming(r), subj = r.subject && r.subject !== "self" ? ` {${fence(r.subject)}}` : "";
    const line = `- #${r.id} [${r.kind}]${subj}${t ? ` (${t})` : ""} ${fence(r.text)}`;
    if (deltaLines.length > 0 && used + line.length + 1 > 1024) break;
    deltaLines.push(line); used += line.length + 1;
  }
  if (!profileText && !deltaLines.length && !commitments.length) return undefined;
  const body: string[] = [];
  if (profileText) body.push(fence(profileText));
  if (deltaLines.length) {
    if (body.length) body.push("");
    body.push(profileText ? "近期新增与更新（若与上方画像不一致以此为准）：" : "当前已知事实与偏好：", ...deltaLines);
  }
  if (commitments.length) {
    if (body.length) body.push("");
    body.push("未完成的承诺：", ...commitments.map(r => `- #${r.id}${memoryTiming(r) ? ` (${memoryTiming(r)})` : ""} ${fence(r.text)}`));
  }
  return [`<memory ns="${store.ns}" profile_revision="${profile.revision}">`, ...body, "</memory>"].join("\n");
}

export function renderLines(rows: readonly MemoryRow[]): { text: string; shown: MemoryRow[] } {
  const lines: string[] = [], shown: MemoryRow[] = [];
  for (let used = 0, i = 0; i < rows.length; i++) {
    const line = formatMemoryLine(rows[i]!);
    if (used + line.length + 41 > 2500) break;
    lines.push(line); shown.push(rows[i]!); used += line.length + 1;
  }
  if (shown.length < rows.length) lines.push(`（另有 ${rows.length - shown.length} 条未显示，请缩小范围）`);
  return { text: lines.join("\n") || "没有找到匹配的记忆。", shown };
}

export const bounded = (text: string) => text.length <= 2500 ? text : text.slice(0, 2490).replace(/[\uD800-\uDBFF]$/, "") + "\n…（已截断）";
