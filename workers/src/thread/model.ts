import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { isOwnerActor } from "../identity";
import { scopeOf, type Target, type TurnKind } from "../policy";

export const EXTERNAL_QQ_TOOLS = new Set(["sendIM", "readIM", "external_action", "web_page"]);
export const EXTERNAL_MAIL_TOOLS = new Set(["external_action", "web_page"]);

export type InboundMailMeta = { mailbox: string; mailId: string; sender: string; senderLabel: string; subject: string };
export type InboundPeerMeta = { peerId: string; peerName: string; trust: "trusted" | "sandboxed" };
export type InboundRow = {
  agent_from?: string | null; agent_hash?: string | null; agent_files?: string | null; agent_authority?: string | null;
  mission_id?: string | null; workspace_epoch?: string | null; revoked?: number | null; coalesced_into?: string | null;
  message_id: string; platform_message_id: string; user_id: string; self_id: string; text: string; received_at: number; admitted_at?: number | null;
  status: "queued" | "done" | "failed"; chat_kind: "private" | "group"; chat_id: string; nickname: string;
  session_generation: number; reply_channel: "qq" | "web"; scope_name: string; turn_id: string | null;
  when_busy: "steer" | "followUp" | null; kind: TurnKind; turn_context?: string | null; mail_meta?: string | null; peer_meta?: string | null;
};
export const subagentIdOfReport = (messageId: string): string | undefined => /^subagent-report:([0-9a-f-]{36}):/.exec(messageId)?.[1];
export const isLifecycleSubagentReport = (messageId: string): boolean => /^subagent-report:[^:]+:(?:watch-|timeout@)/.test(messageId);
export type SubagentBatchMeta = { sourceInputId: string; domain: string; inboundMail: boolean; coding: boolean };
export function canCoalesceSubagentRows(
  a: Pick<InboundRow, "kind" | "message_id" | "reply_channel" | "chat_kind" | "chat_id" | "user_id" | "session_generation">,
  b: Pick<InboundRow, "kind" | "message_id" | "reply_channel" | "chat_kind" | "chat_id" | "user_id" | "session_generation">,
  metaA: SubagentBatchMeta | undefined,
  metaB: SubagentBatchMeta | undefined,
): boolean {
  if (a.kind !== "subagent" || b.kind !== "subagent") return false;
  if (isLifecycleSubagentReport(a.message_id) || isLifecycleSubagentReport(b.message_id)) return false;
  if (a.reply_channel !== b.reply_channel || a.chat_kind !== b.chat_kind || a.chat_id !== b.chat_id || a.user_id !== b.user_id || a.session_generation !== b.session_generation) {
    return false;
  }
  if (!metaA || !metaB || !metaA.sourceInputId || metaA.sourceInputId !== metaB.sourceInputId) return false;
  return metaA.domain === metaB.domain && metaA.inboundMail === metaB.inboundMail && metaA.coding === metaB.coding;
}
export function parseMailMeta(row: Pick<InboundRow, "mail_meta">): InboundMailMeta | undefined {
  if (!row.mail_meta) return undefined;
  try {
    const v = JSON.parse(row.mail_meta) as Partial<InboundMailMeta>;
    return v && typeof v.mailbox === "string" && typeof v.mailId === "string" && typeof v.sender === "string"
      ? { mailbox: v.mailbox, mailId: v.mailId, sender: v.sender, senderLabel: typeof v.senderLabel === "string" ? v.senderLabel : v.sender, subject: typeof v.subject === "string" ? v.subject : "" }
      : undefined;
  } catch { return undefined; }
}
export function parsePeerMeta(row: Pick<InboundRow, "peer_meta">): InboundPeerMeta | undefined {
  if (!row.peer_meta) return undefined;
  try {
    const v = JSON.parse(row.peer_meta) as { peerId?: unknown; peerName?: unknown; trust?: unknown; domain?: unknown };
    const trust = v?.trust === "trusted" || v?.trust === "sandboxed"
      ? v.trust
      : v?.domain === "autonomous" ? "trusted"
        : v?.domain === "external" ? "sandboxed"
          : undefined;
    return v && typeof v.peerId === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(v.peerId)
      && typeof v.peerName === "string" && v.peerName.length > 0
      && trust !== undefined
      ? { peerId: v.peerId, peerName: v.peerName, trust }
      : undefined;
  } catch { return undefined; }
}
export const isInboundMail = (row: Pick<InboundRow, "mail_meta">) => Boolean(parseMailMeta(row));
export const isInboundPeer = (row: Pick<InboundRow, "peer_meta">) => Boolean(parsePeerMeta(row));
export const isTrustedPeer = (row: Pick<InboundRow, "peer_meta">) => parsePeerMeta(row)?.trust === "trusted";
export const isSandboxedPeer = (row: Pick<InboundRow, "peer_meta">) => parsePeerMeta(row)?.trust === "sandboxed";
export type TurnResult = { status: "done" | "failed" };
export type ToolProfile = string;
export const AGENT_WAKE = "agent_wake", RUNTIME_WAKE = "runtime_wake", RECOVERY_MS = 65_000;
export const isWeb = (row: Pick<InboundRow, "reply_channel" | "mail_meta">) => row.reply_channel === "web" && !isInboundMail(row);
export const isWebAdmin = (row: Pick<InboundRow, "reply_channel" | "user_id" | "mail_meta" | "peer_meta">) => isWeb(row) && !isInboundPeer(row) && (row.user_id === "owner" || row.user_id === "admin:web");
export const isOwnerDirectMessage = (env: { QQ_OWNER?: string }, row: Pick<InboundRow, "kind" | "reply_channel" | "user_id" | "chat_kind" | "mail_meta" | "peer_meta">) =>
  row.kind === "message" && !isInboundMail(row) && !isInboundPeer(row) && (isWebAdmin(row) || (row.reply_channel === "qq" && row.chat_kind === "private" && isOwnerActor(env, row.user_id, "qq")));
export const isExternalUntrustedRow = (env: { QQ_OWNER?: string }, row: Pick<InboundRow, "kind" | "reply_channel" | "user_id" | "chat_kind" | "mail_meta" | "peer_meta">) =>
  isInboundMail(row) || isSandboxedPeer(row) || (!isTrustedPeer(row) && row.kind === "message" && !isOwnerDirectMessage(env, row));
export const isOwnerRow = (env: { QQ_OWNER?: string }, row: InboundRow, scope: string) =>
  scope === "owner" && !isInboundMail(row) && !isInboundPeer(row) && isOwnerActor(env, row.user_id, row.reply_channel);
export const targetOf = (row: Pick<InboundRow, "chat_kind" | "chat_id">): Target => row.chat_kind === "group" ? { kind: "group", groupId: row.chat_id } : { kind: "private", userId: row.chat_id };
export function externalScopeOf(row: Pick<InboundRow, "chat_kind" | "chat_id" | "mail_meta" | "peer_meta">): string {
  const peer = parsePeerMeta(row);
  if (peer) return `peer:${peer.peerId}`;
  const mail = parseMailMeta(row);
  return mail ? `mail:${mail.mailbox.toLowerCase()}:${mail.sender.toLowerCase()}` : scopeOf(targetOf(row));
}
export const turnOrigin = (row: Pick<InboundRow, "reply_channel" | "mail_meta">): "qq" | "web" | "mail" =>
  isInboundMail(row) ? "mail" : isWeb(row) ? "web" : "qq";
export const profileOf = (row: InboundRow, env: { QQ_OWNER?: string }): ToolProfile => {
  const peer = parsePeerMeta(row);
  if (peer) return peer.trust === "sandboxed" ? `ext:peer:${peer.peerId}` : "peer_trusted";
  return isInboundMail(row) ? externalScopeOf(row)
    : isExternalUntrustedRow(env, row) ? `ext:${scopeOf(targetOf(row))}`
      : row.kind === "agent" ? "agent"
        : row.kind === "subagent" ? "subagent"
          : isWeb(row) ? "web"
            : row.kind === "event" ? "event"
              : row.kind === "schedule" && row.chat_kind === "private" ? "private_schedule"
                : "chat";
};
const LEGACY_PROJECTION_TABLES = ["messages", "inbound", "outbox", "web_outputs", "events", "subagents", "memories", "profile", "extract_queue", "summaries", "mcp_access", "mcp_approvals", "mcp_catalog", "pi_entries", "pi_submissions", "meta"];

/** 幂等清理旧版 CDC 投影触发器与遗留审批表；必须先删触发器再删表。 */
export async function dropLegacyProjections(db: Pick<SqliteDatabase, "all" | "get" | "exec">): Promise<void> {
  const tables = new Set<string>(LEGACY_PROJECTION_TABLES);
  if (await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_projection_tables'")) {
    for (const row of await db.all<{ name: string }>("SELECT name FROM admin_projection_tables")) if (/^[a-z_]+$/.test(row.name)) tables.add(row.name);
  }
  const stmts = [...tables].flatMap(n => ["insert", "update", "delete"].map(a => `DROP TRIGGER IF EXISTS admin_projection_${n}_${a};`));
  stmts.push("DROP TABLE IF EXISTS admin_projection_tables;", "DROP TABLE IF EXISTS admin_projection_changes;", "DROP TABLE IF EXISTS mcp_access;", "DROP TABLE IF EXISTS mcp_approvals;");
  await db.exec(stmts.join("\n"));
}
