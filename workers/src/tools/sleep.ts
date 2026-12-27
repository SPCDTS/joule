import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";

export const SLEEP_MIN_MS = 10;
export const SLEEP_MAX_MS = 60_000;

export type SleepCheckpoint = {
  requestedMs: number;
  startedAt: number;
  until: number;
};

export const SleepParameters = Type.Object({
  ms: Type.Integer({
    minimum: SLEEP_MIN_MS,
    maximum: SLEEP_MAX_MS,
    description: `Duration to sleep in milliseconds (${SLEEP_MIN_MS}-${SLEEP_MAX_MS}).`,
  }),
}, { additionalProperties: false });

export const SleepOutputSchema = Type.Object({
  sleptMs: Type.Integer({ minimum: 0 }),
  until: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export function createSleepTool(deps: {
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
}) {
  return defineTool<typeof SleepParameters, JsonValue, SleepCheckpoint>({
    name: "sleep",
    replay: "safe",
    callers: ["tools"] as const,
    parameters: SleepParameters,
    structuredOutputSchema: SleepOutputSchema,
    description: "Durable wait inside codemode (10-60000ms) without booting a sandbox container; never use bash(\"sleep ...\"). Prefer android_wait_for_idle for Android UI settling, and schedule for delays over 1 minute.",
    execute: async ({ ms }, api, context) => {
      if (!(await deps.allowed(api, context))) {
        return { isError: true, output: [{ type: "text", text: "denied" }] };
      }
      const now = Math.trunc(api.now());
      if (api.wake !== undefined) {
        const checkpoint = api.checkpoint;
        const startedAt = typeof checkpoint?.startedAt === "number" && Number.isFinite(checkpoint.startedAt)
          ? Math.trunc(checkpoint.startedAt)
          : now - ms;
        const until = typeof checkpoint?.until === "number" && Number.isFinite(checkpoint.until)
          ? Math.trunc(checkpoint.until)
          : now;
        const sleptMs = Math.max(0, Math.trunc(now - startedAt));
        return {
          output: [{ type: "text", text: `slept ${sleptMs}ms` }],
          structuredOutput: { sleptMs, until },
        };
      }
      const until = now + ms;
      return {
        kind: "sleep",
        until,
        checkpoint: { requestedMs: ms, startedAt: now, until },
      };
    },
  });
}

export function createSleepExtension(deps: Parameters<typeof createSleepTool>[0]) {
  return defineExtension({
    name: "cs.sleep",
    namespace: { name: "runtime", description: "Durable codemode runtime utilities" },
    tools: [createSleepTool(deps)],
  });
}
