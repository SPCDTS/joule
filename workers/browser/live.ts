import { Check } from "typebox/value";
import { AdminLiveNoticeSchema, AdminLiveTicketSchema } from "../src/requests/live-types";
import { ApiError, readApi, readToken } from "./api";
import { runtimeHooks } from "./console-hooks";
import { cs, state } from "./state";
import { fail } from "./ui-utils";

export const liveTimings = {
  debounceMs: 250,
  heartbeatMs: 30_000,
  pongTimeoutMs: 10_000,
  baseBackoffMs: 1_000,
  maxBackoffMs: 30_000,
};

let ws: WebSocket | null = null;
let connected = false;
let wasConnected = false;
let stopped = false;
let epoch = 0;
let attempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
const dirty = { chat: false, topology: false, usage: false, overview: false, health: false, alert: false };

export function isLiveConnected(): boolean {
  return connected;
}

function clearLiveTimers() {
  clearTimeout(reconnectTimer); reconnectTimer = undefined;
  clearInterval(heartbeatTimer); heartbeatTimer = undefined;
  clearTimeout(pongTimer); pongTimer = undefined;
  clearTimeout(flushTimer); flushTimer = undefined;
}

function resetDirty() {
  dirty.chat = false;
  dirty.topology = false;
  dirty.usage = false;
  dirty.overview = false;
  dirty.health = false;
  dirty.alert = false;
}

function catchUpActiveView() {
  if (!readToken() || document.hidden) return;
  if (cs.view === "chat") {
    void runtimeHooks.loadTopology?.(true);
    runtimeHooks.requestChatReload?.();
  } else if (cs.view === "usage") {
    runtimeHooks.refreshUsage?.();
  }
  void (runtimeHooks.loadHealth?.().catch(() => {}));
}

function flushDirty() {
  flushTimer = undefined;
  const { chat, topology, usage, overview, health, alert } = dirty;
  resetDirty();
  if (!readToken() || document.hidden) return;
  if (chat && cs.view === "chat") runtimeHooks.requestChatReload?.();
  if (topology && cs.view === "chat") void runtimeHooks.loadTopology?.(true);
  if (usage && cs.view === "usage") runtimeHooks.refreshUsage?.();
  if (overview) void (runtimeHooks.loadOverview?.().catch(fail));
  if (health || alert) void (runtimeHooks.loadHealth?.().catch(() => {}));
}

function scheduleFlush() {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(flushDirty, liveTimings.debounceMs);
}

function scheduleReconnect(myEpoch: number) {
  if (stopped || myEpoch !== epoch || document.hidden || !readToken()) return;
  clearTimeout(reconnectTimer);
  const exp = Math.min(liveTimings.maxBackoffMs, liveTimings.baseBackoffMs * 2 ** Math.min(attempt, 6));
  const jitter = liveTimings.baseBackoffMs >= 100 ? Math.floor(Math.random() * 500) : 0;
  attempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (!stopped && myEpoch === epoch && !document.hidden && readToken()) void openSocket(myEpoch);
  }, exp + jitter);
}

async function openSocket(myEpoch: number) {
  try {
    const { ticket } = await readApi(
      AdminLiveTicketSchema,
      "POST",
      "/admin/live/ticket",
      undefined,
      () => !stopped && myEpoch === epoch && !document.hidden,
    );
    if (stopped || myEpoch !== epoch || document.hidden || !readToken()) return;
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const socket = new WebSocket(proto + location.host + "/admin/live?ticket=" + encodeURIComponent(ticket));
    ws = socket;

    socket.addEventListener("open", () => {
      if (socket !== ws || stopped || myEpoch !== epoch) {
        try { socket.close(1000, "stale"); } catch { /* ignore */ }
        return;
      }
      const reconnected = wasConnected;
      connected = true;
      wasConnected = true;
      attempt = 0;
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket !== ws || socket.readyState !== 1) return;
        try {
          socket.send("ping");
          clearTimeout(pongTimer);
          pongTimer = setTimeout(() => {
            if (socket === ws) {
              try { socket.close(4001, "pong_timeout"); } catch { /* ignore */ }
            }
          }, liveTimings.pongTimeoutMs);
        } catch { /* close will trigger reconnect */ }
      }, liveTimings.heartbeatMs);
      runtimeHooks.scheduleUsagePoll?.();
      runtimeHooks.scheduleConsolePoll?.();
      runtimeHooks.scheduleTopology?.();
      runtimeHooks.syncChatStateBanner?.();
      if (reconnected) catchUpActiveView();
    });

    socket.addEventListener("message", event => {
      if (socket !== ws) return;
      clearTimeout(pongTimer);
      pongTimer = undefined;
      if (event.data === "pong") return;
      let parsed: unknown;
      try { parsed = JSON.parse(String(event.data)); } catch { return; }
      if (!Check(AdminLiveNoticeSchema, parsed)) return;
      let queued = false;
      if (parsed.topics.includes("chat")) {
        if (cs.view === "chat") {
          const matchesThread = cs.chat.kind === "thread" && (!parsed.thread || parsed.thread === cs.chat.thread);
          const matchesSubagent = cs.chat.kind === "subagent" && parsed.thread === cs.chat.thread && (!parsed.actor || parsed.actor === cs.chat.id);
          if (matchesThread || matchesSubagent) { dirty.chat = true; queued = true; }
        }
        if (parsed.thread && state.overview && !state.overview.threads.some(t => t.key === parsed.thread)) {
          dirty.overview = true;
          queued = true;
        }
      }
      if (parsed.topics.includes("topology") && cs.view === "chat") { dirty.topology = true; queued = true; }
      if (parsed.topics.includes("usage") && cs.view === "usage") { dirty.usage = true; queued = true; }
      if (parsed.topics.includes("health")) { dirty.health = true; queued = true; }
      if (parsed.topics.includes("alert")) { dirty.alert = true; queued = true; }
      if (queued) scheduleFlush();
    });

    socket.addEventListener("error", () => {
      if (socket !== ws) return;
      if (socket.readyState === 0 || socket.readyState === 1) {
        try { socket.close(); } catch { /* ignore */ }
      }
    });

    socket.addEventListener("close", () => {
      if (socket !== ws) return;
      ws = null;
      connected = false;
      clearInterval(heartbeatTimer); heartbeatTimer = undefined;
      clearTimeout(pongTimer); pongTimer = undefined;
      runtimeHooks.scheduleUsagePoll?.();
      runtimeHooks.scheduleConsolePoll?.();
      runtimeHooks.scheduleTopology?.();
      runtimeHooks.syncChatStateBanner?.();
      scheduleReconnect(myEpoch);
    });
  } catch (error) {
    if (error instanceof Error && error.message === "stale_admin_request") return;
    if (error instanceof ApiError && error.status === 401) return;
    scheduleReconnect(myEpoch);
  }
}

export function startLive(): void {
  stopped = false;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  if (!readToken() || document.hidden || typeof WebSocket !== "function" || typeof location === "undefined" || !location.host || !/^https?:$/.test(location.protocol)) return;
  clearTimeout(reconnectTimer); reconnectTimer = undefined;
  const myEpoch = ++epoch;
  void openSocket(myEpoch);
}

export function stopLive(resetHistory = true): void {
  stopped = true;
  epoch++;
  connected = false;
  if (resetHistory) wasConnected = false;
  attempt = 0;
  clearLiveTimers();
  resetDirty();
  if (ws) {
    const current = ws;
    ws = null;
    try { current.close(1000, "stopped"); } catch { /* ignore */ }
  }
}

export function initLive(): void {
  document.addEventListener("visibilitychange", () => {
    clearTimeout(cs.timer);
    cs.timer = undefined;
    if (document.hidden) {
      runtimeHooks.stopTopology?.();
      stopLive(false);
    } else if (readToken()) {
      startLive();
      catchUpActiveView();
      if (cs.view === "chat" && !cs.chatActive) runtimeHooks.scheduleConsolePoll?.();
    }
  });
}
