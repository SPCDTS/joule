#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const TOKEN_PATTERN = /^jp_[A-Za-z0-9_-]{43}$/;
const MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEER_TURN_ID_PATTERN = /^peer:[0-9a-f-]{36}$/;
const HEARTBEAT_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;

export function defaultConfigPath(env = process.env) {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(homedir(), ".config"), "joule-peer", "config.json");
}

function isLocalHttpHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

export function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("missing_url: set JOULE_URL or url in config.json");
  }
  const parsed = new URL(rawUrl.trim());
  const allowed = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocalHttpHost(parsed.hostname));
  if (!allowed || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("invalid_url: expected https:// origin (or http://localhost)");
  }
  return parsed.origin;
}

export function loadConfig({ flags = {}, env = process.env, readJson = path => JSON.parse(readFileSync(path, "utf8")) } = {}) {
  if ("token" in flags) {
    throw new Error("disallowed_flag: --token (use JOULE_PEER_TOKEN or config.json with chmod 600)");
  }
  const configPath = flags.config ? resolve(String(flags.config)) : defaultConfigPath(env);
  let fileData = {};
  if (flags.config || (!flags.url && !env.JOULE_URL) || !env.JOULE_PEER_TOKEN) {
    try {
      const loaded = readJson(configPath);
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) fileData = loaded;
    } catch (error) {
      if (flags.config || error?.code !== "ENOENT") {
        throw new Error(`config_read_failed: ${configPath}`);
      }
    }
  }
  const url = normalizeBaseUrl(flags.url ?? env.JOULE_URL ?? fileData.url);
  const rawToken = String(env.JOULE_PEER_TOKEN ?? fileData.token ?? "").trim();
  if (!TOKEN_PATTERN.test(rawToken)) {
    throw new Error("invalid_token: expected jp_ peer token (46 chars)");
  }
  return { url, token: rawToken, configPath };
}

export function httpUrl(baseUrl, path) {
  return normalizeBaseUrl(baseUrl) + path;
}

export function wsWatchUrl(baseUrl) {
  const parsed = new URL(normalizeBaseUrl(baseUrl));
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/peer/watch";
  return parsed.toString();
}

export function formatReplyMessage(text, replyTo) {
  const body = String(text ?? "").trim();
  if (!body) throw new Error("empty_message");
  if (!replyTo) return body;
  const id = String(replyTo).trim();
  if (!MESSAGE_ID_PATTERN.test(id)) throw new Error("invalid_reply_to");
  return `[reply-to:${id}]\n${body}`;
}

export function buildMcpToolCall(name, args, id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
    },
  };
}

export function parseMcpToolResponse(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("invalid_mcp_response");
  }
  if (payload.error) {
    return { ok: false, error: payload.error.message || "mcp_error", code: payload.error.code };
  }
  const result = payload.result;
  const textBlock = Array.isArray(result?.content) ? result.content.find(item => item?.type === "text") : undefined;
  if (!textBlock || typeof textBlock.text !== "string") {
    throw new Error("missing_mcp_text_content");
  }
  const parsed = JSON.parse(textBlock.text);
  return result?.isError && parsed && typeof parsed === "object" && !("ok" in parsed)
    ? { ok: false, ...parsed }
    : parsed;
}

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const valueFlags = new Set(["config", "url", "reply-to", "wait", "limit", "timeout"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--stdin") {
      flags.stdin = true;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=")) {
      throw new Error("disallowed_flag: --token (use JOULE_PEER_TOKEN or config.json with chmod 600)");
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      if (valueFlags.has(key)) {
        if (i + 1 >= argv.length) throw new Error(`missing_flag_value: --${key}`);
        flags[key] = argv[++i];
        continue;
      }
      flags[key] = true;
      continue;
    }
    positionals.push(arg);
  }
  return { command: positionals[0] ?? "", args: positionals.slice(1), flags };
}

function parseBoundedNumber(raw, fallback, min, max, label) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`invalid_${label}: expected ${min}..${max}`);
  }
  return num;
}

function authHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function fetchJson(url, init, timeoutMs = 15_000) {
  const signal = AbortSignal.timeout(Math.max(500, timeoutMs));
  const response = await fetch(url, { ...init, signal });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { ok: response.ok, status: response.status, data };
}

async function ackRequest(cfg, messageId) {
  if (!MESSAGE_ID_PATTERN.test(messageId)) throw new Error("invalid_message_id");
  return fetchJson(httpUrl(cfg.url, `/peer/inbox/${encodeURIComponent(messageId)}/ack`), {
    method: "POST",
    headers: authHeaders(cfg.token),
  });
}

async function inboxRequest(cfg, limit, timeoutMs = 15_000) {
  return fetchJson(httpUrl(cfg.url, `/peer/inbox?limit=${encodeURIComponent(String(limit))}`), {
    method: "GET",
    headers: authHeaders(cfg.token),
  }, timeoutMs);
}

async function callMcpTool(cfg, name, args) {
  const waitSeconds = typeof args.wait_seconds === "number" ? args.wait_seconds : 15;
  const res = await fetchJson(httpUrl(cfg.url, "/mcp/peer"), {
    method: "POST",
    headers: authHeaders(cfg.token, {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    }),
    body: JSON.stringify(buildMcpToolCall(name, args)),
  }, (waitSeconds + 15) * 1000);
  if (!res.ok) {
    return { ok: false, status: res.status, error: res.data?.error ?? `http_${res.status}` };
  }
  return parseMcpToolResponse(res.data);
}

function writeOut(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function runWatch(cfg, timeoutSeconds) {
  const deadline = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : Infinity;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  const watchEndpoint = wsWatchUrl(cfg.url);
  let retryMs = 1000;

  try {
    while (!controller.signal.aborted) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        writeOut({ event: "timeout" });
        return 0;
      }

      const preCheck = await inboxRequest(cfg, 1, Math.min(10_000, Math.max(500, remainingMs))).catch(() => null);
      if (preCheck && (preCheck.status === 401 || preCheck.status === 403)) {
        writeOut({ event: "auth_error", status: preCheck.status });
        return 2;
      }
      if (preCheck?.ok && Array.isArray(preCheck.data?.messages) && preCheck.data.messages.length > 0) {
        writeOut({
          event: "message",
          from: "joule",
          message: preCheck.data.messages[0],
          pendingCount: typeof preCheck.data?.pendingCount === "number" ? preCheck.data.pendingCount : preCheck.data.messages.length,
        });
        return 0;
      }
      if (Date.now() >= deadline) {
        writeOut({ event: "timeout" });
        return 0;
      }

      let openedAt = 0;
      const outcome = await new Promise(resolveOutcome => {
        let settled = false;
        let socket;
        let heartbeatTimer;
        let pongTimer;
        let timeoutTimer;
        const finish = value => {
          if (settled) return;
          settled = true;
          clearInterval(heartbeatTimer);
          clearTimeout(pongTimer);
          clearTimeout(timeoutTimer);
          controller.signal.removeEventListener("abort", onAbort);
          if (socket && socket.readyState < WebSocket.CLOSING) {
            try { socket.close(1000, "done"); } catch {}
          }
          resolveOutcome(value);
        };
        const onAbort = () => finish({ kind: "abort" });
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (Number.isFinite(remainingMs)) {
          timeoutTimer = setTimeout(() => finish({ kind: "timeout" }), Math.max(1, remainingMs));
        }
        try {
          socket = new WebSocket(watchEndpoint, { headers: { Authorization: `Bearer ${cfg.token}` } });
        } catch (error) {
          finish({ kind: "error", reason: error instanceof Error ? error.message : "connect_failed" });
          return;
        }
        socket.addEventListener("open", () => {
          openedAt = Date.now();
          heartbeatTimer = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            try { socket.send("ping"); } catch { finish({ kind: "closed" }); return; }
            if (!pongTimer) {
              pongTimer = setTimeout(() => finish({ kind: "heartbeat_timeout" }), PONG_TIMEOUT_MS);
            }
          }, HEARTBEAT_MS);
        });
        socket.addEventListener("message", event => {
          const data = typeof event.data === "string" ? event.data : "";
          if (data === "pong") {
            clearTimeout(pongTimer);
            pongTimer = undefined;
            return;
          }
          if (!data) return;
          let frame;
          try { frame = JSON.parse(data); } catch { return; }
          if (frame?.type === "message" && frame.message) {
            finish({
              kind: "message",
              message: frame.message,
              pendingCount: typeof frame.pendingCount === "number" ? frame.pendingCount : 1,
            });
          }
        });
        socket.addEventListener("close", () => finish({ kind: "closed" }));
        socket.addEventListener("error", () => finish({ kind: "error" }));
      });

      if (outcome.kind === "message") {
        writeOut({
          event: "message",
          from: "joule",
          message: outcome.message,
          pendingCount: outcome.pendingCount,
        });
        return 0;
      }
      if (outcome.kind === "timeout") {
        writeOut({ event: "timeout" });
        return 0;
      }
      if (outcome.kind === "abort") {
        return 130;
      }

      if (openedAt && Date.now() - openedAt >= 30_000) retryMs = 1000;
      const waitMs = Math.min(Math.max(100, Math.floor(retryMs * (0.8 + Math.random() * 0.2))), Math.max(100, deadline - Date.now()));
      retryMs = Math.min(30_000, retryMs * 2);
      await delay(waitMs, undefined, { signal: controller.signal }).catch(() => {});
    }
    return 130;
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

function usageText() {
  return [
    "Usage: joule-peer.mjs <command> [options]",
    "Commands:",
    "  watch [--timeout <sec>]                  Wait for inbound Joule messages over WebSocket",
    "  inbox [--limit <1..100>]                 List pending inbound messages",
    "  ack <message_id>                         Acknowledge a pending message",
    "  send [<text>] [--stdin] [--reply-to <id>] [--wait <0..20>]",
    "                                           Send a message to Joule (and ack reply-to on success)",
    "  poll <turn_id> [--wait <0..20>]          Poll an in-progress Joule turn",
    "  config                                   Show resolved URL and token prefix",
  ].join("\n");
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === "help" || flags.help) {
    process.stderr.write(usageText() + "\n");
    return command ? 0 : 1;
  }
  const cfg = loadConfig({ flags });

  if (command === "config") {
    writeOut({ url: cfg.url, tokenPrefix: cfg.token.slice(0, 10), configPath: cfg.configPath });
    return 0;
  }
  if (command === "watch") {
    const timeout = parseBoundedNumber(flags.timeout, 0, 0, 86_400, "timeout");
    return await runWatch(cfg, timeout);
  }
  if (command === "inbox") {
    const limit = Math.floor(parseBoundedNumber(flags.limit, 20, 1, 100, "limit"));
    const res = await inboxRequest(cfg, limit);
    writeOut(res.ok ? res.data : { ok: false, status: res.status, error: res.data?.error ?? "inbox_failed" });
    return res.ok ? 0 : 1;
  }
  if (command === "ack") {
    const messageId = args[0] ?? "";
    const res = await ackRequest(cfg, messageId);
    writeOut(res.ok ? res.data : { ok: false, status: res.status, error: res.data?.error ?? "ack_failed" });
    return res.ok ? 0 : 1;
  }
  if (command === "send") {
    const rawText = flags.stdin ? await readStdinText() : args.join(" ");
    const waitSeconds = parseBoundedNumber(flags.wait, 15, 0, 20, "wait");
    const message = formatReplyMessage(rawText, flags["reply-to"]);
    const result = await callMcpTool(cfg, "ask_joule", { message, wait_seconds: waitSeconds });
    if (flags["reply-to"] && result?.ok === true) {
      const ack = await ackRequest(cfg, String(flags["reply-to"]));
      writeOut({ ...result, ack: ack.ok ? ack.data : { ok: false, status: ack.status, error: ack.data?.error ?? "ack_failed" } });
      return ack.ok ? 0 : 1;
    }
    writeOut(result);
    return result?.ok === true ? 0 : 1;
  }
  if (command === "poll") {
    const turnId = args[0] ?? "";
    if (!PEER_TURN_ID_PATTERN.test(turnId)) throw new Error("invalid_turn_id");
    const waitSeconds = parseBoundedNumber(flags.wait, 15, 0, 20, "wait");
    const result = await callMcpTool(cfg, "poll_joule", { turn_id: turnId, wait_seconds: waitSeconds });
    writeOut(result);
    return result?.ok === true ? 0 : 1;
  }
  process.stderr.write(`Unknown command: ${command}\n${usageText()}\n`);
  return 1;
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main().then(
    code => {
      process.exitCode = code;
      setTimeout(() => process.exit(code), 50).unref();
    },
    error => {
      process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
      process.exitCode = 1;
    },
  );
}
