import type { RequestsDO } from "../../src/requests/do";
import type { DiagDetailValue, DiagRecord } from "../../src/shared/diagnostics";

export interface TailEnv {
  REQUESTS: DurableObjectNamespace<RequestsDO>;
}

const TAIL_SCRIPT_NAME = "cs-agent-tail";
const IGNORED_OUTCOMES = new Set(["ok", "responseStreamDisconnected", "canceled"]);
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_BATCH = 20;

const RUNTIME_LOG_PATTERNS: readonly { pattern: RegExp; level: DiagRecord["level"]; event: string; code: string }[] = [
  { pattern: /Durable Object reset/i, level: "error", event: "platform_do_reset", code: "do_reset" },
  { pattern: /An RPC result was not disposed properly/i, level: "warn", event: "platform_rpc_not_disposed", code: "rpc_not_disposed" },
  { pattern: /Network connection lost/i, level: "warn", event: "platform_network_lost", code: "network_lost" },
];

function safePath(item: TraceItem): string | undefined {
  const event = item.event as { request?: { url?: unknown } } | null | undefined;
  const rawUrl = event?.request?.url;
  if (typeof rawUrl !== "string") return undefined;
  try {
    return new URL(rawUrl).pathname.slice(0, 80);
  } catch {
    return undefined;
  }
}

function normalizeOutcomeCode(item: TraceItem): string {
  const excText = item.exceptions.map(e => `${e.name ?? ""} ${e.message ?? ""}`).join(" ");
  if (/Durable Object reset/i.test(excText)) return "do_reset";
  if (/Network connection lost/i.test(excText)) return "network_lost";
  if (item.outcome === "exceededCpu") return "exceeded_cpu";
  if (item.outcome === "exceededMemory") return "exceeded_memory";
  return SAFE_TOKEN.test(item.outcome) ? item.outcome : "unknown_outcome";
}

function logText(message: unknown): string {
  if (typeof message === "string") return message;
  if (Array.isArray(message)) {
    return message.map(part => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
  }
  return message == null ? "" : JSON.stringify(message);
}

export function extractTailDiagnostics(events: readonly TraceItem[], now = Date.now()): DiagRecord[] {
  const deduped = new Map<string, DiagRecord>();

  const push = (record: DiagRecord, path: string | undefined) => {
    const key = `${record.level}\0${record.event}\0${record.code ?? ""}\0${path ?? ""}`;
    const existing = deduped.get(key);
    if (existing) {
      existing.suppressedCount = (existing.suppressedCount ?? 0) + 1;
      return;
    }
    if (deduped.size >= MAX_BATCH) return;
    deduped.set(key, record);
  };

  for (const item of events) {
    if (item.scriptName === TAIL_SCRIPT_NAME) continue;
    if (item.event && typeof item.event === "object" && "consumedEvents" in item.event) continue;

    const at = typeof item.eventTimestamp === "number" ? item.eventTimestamp : now;
    const path = safePath(item);
    const entrypointRaw = (item as { entrypoint?: unknown }).entrypoint;
    const entrypoint = typeof entrypointRaw === "string" && SAFE_TOKEN.test(entrypointRaw) ? entrypointRaw : undefined;
    const scriptVersion = item.scriptVersion?.id ? item.scriptVersion.id.slice(0, 64) : undefined;
    const detail: Record<string, DiagDetailValue> = {
      ...(path ? { path } : {}),
      ...(entrypoint ? { entrypoint } : {}),
      ...(scriptVersion ? { scriptVersion } : {}),
    };

    if (item.outcome && !IGNORED_OUTCOMES.has(item.outcome)) {
      const code = normalizeOutcomeCode(item);
      const firstException = item.exceptions[0];
      const errorName = firstException?.name && SAFE_ERROR_NAME.test(firstException.name) ? firstException.name : undefined;
      push(
        {
          at,
          level: "error",
          event: "platform_invocation_failed",
          subsystem: "worker",
          code,
          ...(errorName ? { errorName } : {}),
          ...(Object.keys(detail).length ? { detail } : {}),
        },
        path,
      );
    }

    for (const entry of item.logs ?? []) {
      const text = logText(entry.message);
      if (!text) continue;
      for (const rule of RUNTIME_LOG_PATTERNS) {
        if (!rule.pattern.test(text)) continue;
        push(
          {
            at: typeof entry.timestamp === "number" ? entry.timestamp : at,
            level: rule.level,
            event: rule.event,
            subsystem: "worker",
            code: rule.code,
            ...(Object.keys(detail).length ? { detail } : {}),
          },
          path,
        );
      }
    }
  }

  return [...deduped.values()];
}

export default {
  async tail(events: TraceItem[], env: TailEnv, ctx: ExecutionContext): Promise<void> {
    const batch = extractTailDiagnostics(events);
    if (batch.length) {
      ctx.waitUntil(env.REQUESTS.getByName("main").recordDiagBatch(batch).catch(() => {}));
    }
  },
} satisfies ExportedHandler<TailEnv>;
