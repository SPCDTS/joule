import type { Env } from "../env";
import { sha256Hex } from "../shared/hash";
import type { AdminLiveNotice, AdminLiveNoticeInput, AdminLiveTicket } from "./types";

const TICKET_TTL_MS = 30_000, MAX_TICKETS = 32, MAX_SOCKETS = 16, MAX_CLIENT_BYTES = 1024;
const ADMIN_TAG = "admin", TICKET_PATTERN = /^[a-f0-9]{64}$/;
type AdminSocketAttachment = { connectedAt: number };

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = "";
  for (const byte of buf) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** 托管管理台实时推送的短期票据签发与 DO WebSocket Hibernation 连接。 */
export class AdminLiveHub {
  constructor(private readonly ctx: DurableObjectState) {}

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS admin_live_tickets (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS admin_live_tickets_expires ON admin_live_tickets(expires_at);
    `);
  }

  issueTicket(now = Date.now()): AdminLiveTicket {
    this.ensureSchema();
    const ticket = randomHex(32), hash = sha256Hex(ticket), expiresAt = now + TICKET_TTL_MS, sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM admin_live_tickets WHERE expires_at <= ?", now);
      sql.exec("DELETE FROM admin_live_tickets WHERE hash IN (SELECT hash FROM admin_live_tickets ORDER BY expires_at DESC LIMIT -1 OFFSET ?)", MAX_TICKETS - 1);
      sql.exec("INSERT OR REPLACE INTO admin_live_tickets(hash, expires_at) VALUES (?, ?)", hash, expiresAt);
    });
    return { ticket, expiresAt };
  }

  private consumeTicket(ticket: string, now = Date.now()): boolean {
    if (!TICKET_PATTERN.test(ticket)) return false;
    this.ensureSchema();
    const hash = sha256Hex(ticket), sql = this.ctx.storage.sql;
    let valid = false;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM admin_live_tickets WHERE expires_at <= ?", now);
      valid = sql.exec<{ hash: string }>("DELETE FROM admin_live_tickets WHERE hash = ? RETURNING hash", hash).toArray().length > 0;
    });
    return valid;
  }

  upgrade(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("upgrade required", { status: 426 });
    const ticket = new URL(request.url).searchParams.get("ticket") ?? "";
    if (!this.consumeTicket(ticket)) return new Response("unauthorized", { status: 401 });
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const existing = this.ctx.getWebSockets(ADMIN_TAG);
    if (existing.length >= MAX_SOCKETS) {
      const sorted = [...existing].sort((a, b) => ((a.deserializeAttachment() as AdminSocketAttachment | null)?.connectedAt ?? 0) - ((b.deserializeAttachment() as AdminSocketAttachment | null)?.connectedAt ?? 0));
      for (const old of sorted.slice(0, existing.length - MAX_SOCKETS + 1)) {
        try { old.close(4000, "replaced"); } catch { /* already closed */ }
      }
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [ADMIN_TAG]);
    pair[1].serializeAttachment({ connectedAt: Date.now() } satisfies AdminSocketAttachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  broadcast(input: AdminLiveNoticeInput): void {
    const sockets = this.ctx.getWebSockets(ADMIN_TAG);
    if (!sockets.length || !input.topics.length) return;
    const notice: AdminLiveNotice = {
      type: "invalidate",
      topics: [...new Set(input.topics)],
      ...(input.thread ? { thread: input.thread } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      at: input.at ?? Date.now(),
    };
    const frame = JSON.stringify(notice);
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try { ws.send(frame); } catch { /* closing or closed */ }
    }
  }

  handleMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const bytes = typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (bytes > MAX_CLIENT_BYTES) {
      try { ws.close(1009, "too_large"); } catch { /* already closed */ }
      return;
    }
    if (raw === "ping") {
      try { ws.send("pong"); } catch { /* closing */ }
    }
  }

  handleClose(ws: WebSocket, code?: number): void {
    try { ws.close(code === undefined || code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
  }

  pruneExpired(now = Date.now()): void {
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name='admin_live_tickets'").toArray().length) return;
    sql.exec("DELETE FROM admin_live_tickets WHERE expires_at <= ?", now);
  }
}

export function notifyAdmin(
  env: Partial<Pick<Env, "REQUESTS">> | undefined,
  ctx: Pick<DurableObjectState, "waitUntil"> | undefined,
  input: AdminLiveNoticeInput,
): void {
  if (!env?.REQUESTS || !input.topics.length) return;
  const p = env.REQUESTS.getByName("main").notifyAdmin(input).catch(() => {});
  ctx?.waitUntil(p);
}
