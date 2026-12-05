import { describe, expect, it, vi } from "vitest";
import tailConsumer, { extractTailDiagnostics } from "../tail-consumer/src/index";

describe("tail-consumer", () => {
  it("忽略 ok/responseStreamDisconnected/canceled/自身/consumedEvents，归一化异常并去重计数", async () => {
    const events = [
      { outcome: "ok", exceptions: [], logs: [], eventTimestamp: 1000, scriptName: "cs-agent", event: null },
      { outcome: "responseStreamDisconnected", exceptions: [], logs: [], eventTimestamp: 1000, scriptName: "cs-agent", event: null },
      { outcome: "canceled", exceptions: [], logs: [], eventTimestamp: 1000, scriptName: "cs-agent", event: null },
      { outcome: "exception", exceptions: [], logs: [], eventTimestamp: 1000, scriptName: "cs-agent-tail", event: null },
      { outcome: "exception", exceptions: [], logs: [], eventTimestamp: 1000, scriptName: "cs-agent", event: { consumedEvents: [] } },
      {
        outcome: "exception",
        exceptions: [{ name: "Error", message: "Durable Object reset due to unhandled exception", timestamp: 2000 }],
        logs: [],
        eventTimestamp: 2000,
        scriptName: "cs-agent",
        entrypoint: "ThreadDO",
        scriptVersion: { id: "ver-123" },
        event: { request: { url: "https://agent.example.com/admin/health?token=secret_value" } },
      },
      {
        outcome: "exception",
        exceptions: [{ name: "Error", message: "Durable Object reset due to unhandled exception", timestamp: 2001 }],
        logs: [],
        eventTimestamp: 2001,
        scriptName: "cs-agent",
        event: { request: { url: "https://agent.example.com/admin/health?token=other" } },
      },
      {
        outcome: "ok",
        exceptions: [],
        logs: [
          { timestamp: 3000, level: "warn", message: ["An RPC result was not disposed properly; secret_token=abc"] },
        ],
        eventTimestamp: 3000,
        scriptName: "cs-agent",
        event: { request: { url: "https://agent.example.com/onebot" } },
      },
      {
        outcome: "exceededMemory",
        exceptions: [],
        logs: [],
        eventTimestamp: 4000,
        scriptName: "cs-agent",
        event: null,
      },
    ] as unknown as TraceItem[];

    const batch = extractTailDiagnostics(events);
    expect(batch).toHaveLength(3);
    expect(batch[0]).toMatchObject({
      level: "error",
      event: "platform_invocation_failed",
      subsystem: "worker",
      code: "do_reset",
      errorName: "Error",
      suppressedCount: 1,
      detail: { path: "/admin/health", entrypoint: "ThreadDO", scriptVersion: "ver-123" },
    });
    expect(batch[1]).toMatchObject({
      level: "warn",
      event: "platform_rpc_not_disposed",
      subsystem: "worker",
      code: "rpc_not_disposed",
      detail: { path: "/onebot" },
    });
    expect(batch[2]).toMatchObject({
      level: "error",
      event: "platform_invocation_failed",
      code: "exceeded_memory",
    });
    expect(JSON.stringify(batch)).not.toContain("secret_value");
    expect(JSON.stringify(batch)).not.toContain("secret_token=abc");
    expect(JSON.stringify(batch)).not.toContain("due to unhandled exception");
  });

  it("限制单批最多 20 条并在 recordDiagBatch 拒绝时不抛异常", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      outcome: "exceededCpu",
      exceptions: [],
      logs: [],
      eventTimestamp: 1000 + i,
      scriptName: "cs-agent",
      event: { request: { url: `https://agent.example.com/p/${i}` } },
    })) as unknown as TraceItem[];

    const recordDiagBatch = vi.fn(async (_batch: unknown[]) => { throw new Error("rpc_down"); });
    const pending: Promise<unknown>[] = [];
    await tailConsumer.tail(
      many,
      { REQUESTS: { getByName: () => ({ recordDiagBatch }) } } as unknown as Parameters<typeof tailConsumer.tail>[1],
      { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
    );
    await Promise.all(pending);
    expect(recordDiagBatch).toHaveBeenCalledTimes(1);
    expect(recordDiagBatch.mock.calls[0]?.[0]).toHaveLength(20);
  });
});
