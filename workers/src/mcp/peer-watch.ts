import type { AgentPeerMessage } from "./peers";

type PeerWatchAttachment = {
  kind: "peer-watch";
  peerId: string;
  active: boolean;
};

const MAX_WATCHERS_PER_PEER = 8;
const MAX_INBOUND_BYTES = 4096;

export class PeerWatchHub {
  constructor(private readonly ctx: DurableObjectState) {}

  static isInternalRequest(req: Request): boolean {
    return req.url.startsWith("https://peer-watch/");
  }

  owns(socket: WebSocket): boolean {
    return (socket.deserializeAttachment() as PeerWatchAttachment | null)?.kind === "peer-watch";
  }

  private liveSockets(): WebSocket[] {
    return this.ctx.getWebSockets("peer-watch").filter(socket => {
      const attachment = socket.deserializeAttachment() as PeerWatchAttachment | null;
      return socket.readyState === WebSocket.OPEN && attachment?.active === true;
    });
  }

  online(): boolean {
    return this.liveSockets().length > 0;
  }

  upgrade(req: Request, pending: readonly AgentPeerMessage[]): Response {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket required", { status: 426 });
    }
    const peerId = new URL(req.url).searchParams.get("peerId");
    if (!peerId) return new Response("invalid", { status: 400 });
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const existing = this.liveSockets();
    for (let i = 0; i <= existing.length - MAX_WATCHERS_PER_PEER; i++) {
      this.disconnect(existing[i]!, "replaced");
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["peer-watch"]);
    pair[1].serializeAttachment({ kind: "peer-watch", peerId, active: true } satisfies PeerWatchAttachment);
    try {
      pair[1].send(JSON.stringify({ type: "ready", peerId, pendingCount: pending.length }));
      if (pending.length > 0) {
        pair[1].send(JSON.stringify({ type: "message", message: pending[0], pendingCount: pending.length }));
      }
    } catch {
      this.disconnect(pair[1], "send_failed");
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  message(socket: WebSocket, raw: string | ArrayBuffer): void {
    const attachment = socket.deserializeAttachment() as PeerWatchAttachment | null;
    if (!attachment?.active) return;
    if (typeof raw !== "string" || Buffer.byteLength(raw) > MAX_INBOUND_BYTES) {
      this.disconnect(socket, "invalid_frame");
      return;
    }
    if (raw === "ping") {
      try { socket.send("pong"); } catch { this.disconnect(socket, "send_failed"); }
    }
  }

  notify(message: AgentPeerMessage, pendingCount: number): number {
    const payload = JSON.stringify({ type: "message", message, pendingCount });
    let delivered = 0;
    for (const socket of this.liveSockets()) {
      try {
        socket.send(payload);
        delivered++;
      } catch {
        this.disconnect(socket, "send_failed");
      }
    }
    return delivered;
  }

  closeAll(reason = "revoked"): void {
    for (const socket of this.ctx.getWebSockets("peer-watch")) {
      this.disconnect(socket, reason);
    }
  }

  disconnect(socket: WebSocket, reason = "closed"): void {
    const attachment = socket.deserializeAttachment() as PeerWatchAttachment | null;
    if (!attachment?.active) return;
    socket.serializeAttachment({ ...attachment, active: false } satisfies PeerWatchAttachment);
    try { socket.close(1000, reason); } catch {}
  }
}
