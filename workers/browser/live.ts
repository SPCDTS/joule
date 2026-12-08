import { ApiError, readApi, readToken } from "./api";
import { cs, runtimeHooks, state } from "./state";
import { G } from "./types";
import { fail } from "./utils";

export const liveTimings = { debounceMs: 250, heartbeatMs: 30_000, pongTimeoutMs: 10_000, baseBackoffMs: 1_000, maxBackoffMs: 30_000 };

let ws: WebSocket | null = null, connected = false, wasConnected = false, stopped = false, epoch = 0, attempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined, heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined, flushTimer: ReturnType<typeof setTimeout> | undefined;
const dirty = { chat: false, subagents: new Set<string>(), usage: false, overview: false, health: false, mind: false };

export const isLiveConnected = (): boolean => connected;

function locationProtocol(): string {
  if (typeof location === "undefined") return "";
  if (location.protocol) return location.protocol;
  if (location.origin) try { return new URL(location.origin).protocol; } catch {}
  return "";
}
function clearLiveTimers() {
  clearTimeout(reconnectTimer); reconnectTimer = undefined;
  clearInterval(heartbeatTimer); heartbeatTimer = undefined;
  clearTimeout(pongTimer); pongTimer = undefined;
  clearTimeout(flushTimer); flushTimer = undefined;
}
function resetDirty() { dirty.chat = false; dirty.subagents.clear(); dirty.usage = false; dirty.overview = false; dirty.health = false; dirty.mind = false; }

function catchUpActiveView() {
  if (!readToken() || document.hidden) return;
  if (cs.view === "chat") { runtimeHooks.refreshChatChildren?.(true); runtimeHooks.requestChatReload?.(); }
  else if (cs.view === "usage") runtimeHooks.refreshUsageLive?.();
  else if (cs.view === "inbox" || cs.view === "memory") runtimeHooks.refreshMindLive?.();
  void (runtimeHooks.loadHealth?.().catch(() => {}));
}

function flushDirty() {
  flushTimer = undefined;
  const chat = dirty.chat, subs = [...dirty.subagents], usage = dirty.usage, overview = dirty.overview, health = dirty.health, mind = dirty.mind;
  resetDirty();
  if (!readToken() || document.hidden) return;
  if (chat && cs.view === "chat") runtimeHooks.requestChatReload?.();
  if (subs.length && cs.view === "chat") {
    if (subs.includes("*")) runtimeHooks.refreshChatChildren?.(true);
    else for (const t of subs) runtimeHooks.refreshChatChildren?.(true, t);
  }
  if (usage && cs.view === "usage") runtimeHooks.refreshUsageLive?.();
  if (overview) void (runtimeHooks.loadOverview?.().catch(fail));
  if (health) void (runtimeHooks.loadHealth?.().catch(() => {}));
  if (mind && (cs.view === "inbox" || cs.view === "memory")) runtimeHooks.refreshMindLive?.();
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
    const { ticket } = await readApi(G.liveTicket, "POST", "/admin/live/ticket", undefined, () => !stopped && myEpoch === epoch && !document.hidden);
    if (stopped || myEpoch !== epoch || document.hidden || !readToken()) return;
    const proto = locationProtocol() === "https:" ? "wss://" : "ws://";
    const socket = new WebSocket(proto + location.host + "/admin/live?ticket=" + encodeURIComponent(ticket));
    ws = socket;

    socket.addEventListener("open", () => {
      if (socket !== ws || stopped || myEpoch !== epoch) { try { socket.close(1000, "stale"); } catch {} return; }
      const reconnected = wasConnected;
      connected = true; wasConnected = true; attempt = 0;
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket !== ws || socket.readyState !== 1) return;
        try {
          socket.send("ping");
          clearTimeout(pongTimer);
          pongTimer = setTimeout(() => { if (socket === ws) try { socket.close(4001, "pong_timeout"); } catch {} }, liveTimings.pongTimeoutMs);
        } catch {}
      }, liveTimings.heartbeatMs);
      runtimeHooks.scheduleUsagePoll?.();
      runtimeHooks.scheduleChatPoll?.();
      runtimeHooks.syncChatStateBanner?.();
      if (reconnected) catchUpActiveView();
    });

    socket.addEventListener("message", event => {
      if (socket !== ws) return;
      clearTimeout(pongTimer); pongTimer = undefined;
      if (event.data === "pong") return;
      let parsed: unknown;
      try { parsed = JSON.parse(String(event.data)); } catch { return; }
      if (!G.liveNotice(parsed)) return;
      let queued = false;
      if (parsed.topics.includes("chat")) {
        if (cs.view === "chat") {
          const matchesThread = cs.chat.kind === "thread" && (!parsed.thread || parsed.thread === cs.chat.thread) && (!parsed.actor || parsed.actor === "thread");
          const matchesSub = cs.chat.kind === "subagent" && parsed.thread === cs.chat.thread && (!parsed.actor || parsed.actor === cs.chat.id);
          if (matchesThread || matchesSub) { dirty.chat = true; queued = true; }
        }
        if (parsed.thread && state.overview && !state.overview.threads.some(t => t.key === parsed.thread)) { dirty.overview = true; queued = true; }
      }
      if (parsed.topics.includes("subagents") && cs.view === "chat") { dirty.subagents.add(parsed.thread || "*"); queued = true; }
      if (parsed.topics.includes("usage") && cs.view === "usage") { dirty.usage = true; queued = true; }
      if (parsed.topics.includes("health") || parsed.topics.includes("alert")) { dirty.health = true; dirty.mind = true; queued = true; }
      if (queued) scheduleFlush();
    });

    socket.addEventListener("error", () => {
      if (socket === ws && (socket.readyState === 0 || socket.readyState === 1)) try { socket.close(); } catch {}
    });

    socket.addEventListener("close", () => {
      if (socket !== ws) return;
      ws = null; connected = false;
      clearInterval(heartbeatTimer); heartbeatTimer = undefined;
      clearTimeout(pongTimer); pongTimer = undefined;
      runtimeHooks.scheduleUsagePoll?.();
      runtimeHooks.scheduleChatPoll?.();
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
  const proto = locationProtocol();
  if (!readToken() || document.hidden || typeof WebSocket !== "function" || typeof location === "undefined" || !location.host || !/^https?:$/.test(proto)) return;
  clearTimeout(reconnectTimer); reconnectTimer = undefined;
  void openSocket(++epoch);
}

export function stopLive(resetHistory = true): void {
  stopped = true; epoch++; connected = false;
  if (resetHistory) wasConnected = false;
  attempt = 0; clearLiveTimers(); resetDirty();
  if (ws) { const cur = ws; ws = null; try { cur.close(1000, "stopped"); } catch {} }
}

export function initLive(): void {
  document.addEventListener("visibilitychange", () => {
    clearTimeout(cs.timer); cs.timer = undefined;
    if (document.hidden) stopLive(false);
    else if (readToken()) {
      startLive();
      catchUpActiveView();
      if (cs.view === "chat") runtimeHooks.scheduleChatPoll?.();
      else if (cs.view === "usage") runtimeHooks.scheduleUsagePoll?.();
    }
  });
}
