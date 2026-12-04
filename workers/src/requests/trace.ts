import { Check } from "typebox/value";
import { Delegation } from "./execution-contracts";
import { defineExtension, GenerationTask, hook, ToolTask, type HookApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { Env } from "../env";
import { boundedText } from "./snapshot";
import { argumentPreview, extractStepsSnapshot, toolResultSnapshot } from "./tool-snapshot";
import type { RequestBinding } from "./types";
import { logDiag } from "../shared/diagnostics";
import { TelemetrySink } from "./telemetry-sink";

/** 宿主回合身份在每次请求前捕获；工具身份随 task memo 持久化，重启后仍可配对。 */
export function requestTrace(
  env: Env,
  ctx: Pick<DurableObjectState, "waitUntil"> | undefined,
  thread: string,
  resolve: (api: HookApi, context: Context) => Promise<RequestBinding | undefined>,
  actor = "thread",
) {
  let binding: RequestBinding | undefined;
  const sink = new TelemetrySink(env, ctx, thread, actor);
  const extension = defineExtension({ name: "cs.request-trace", hooks: [
    hook(GenerationTask, { beforeRequest: async (_request, api, context) => {
      binding = undefined;
      try { binding = await resolve(api, context); }
      catch (error) { logDiag(env, ctx, { event: "request_binding_failed", thread, actor, error }); }
    } }),
    hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        try {
          const current = await resolve(api, context);
          if (!current) return;
          const memo = await api.memo("cs.trace", { binding: current, id: crypto.randomUUID(), at: Date.now() }, context);
          const steps = extractStepsSnapshot(call.name, call.arguments);
          sink.enqueueTool({
            id: memo.id, thread, actor, binding: memo.binding, callId: call.id, ...(call.parent ? { parentCallId: call.parent.callId } : {}),
            name: call.name, ...(call.name !== "codemode" ? { argumentPreview: argumentPreview(call.arguments) } : {}), ...(steps !== undefined ? { steps } : {}),
            startedAt: memo.at, endedAt: null, status: "running", arguments: boundedText(JSON.stringify(call.arguments, null, 2)),
          });
        } catch (error) { logDiag(env, ctx, { event: "tool_trace_start_failed", thread, actor, turnId: binding?.turnId, error, detail: { tool: call.name } }); }
      },
      afterTool: async (call, result, api, context) => {
        try {
          const memo = await api.memo<{ binding: RequestBinding; id: string; at: number }>("cs.trace", context);
          if (!memo) return;
          const details = result.details;
          const rawDispatch = (call.name === "subagent" || (call.name === "agent_send" && details && typeof details === "object" && !Array.isArray(details) && details.dispatchThread === thread))
            && !result.isError && details && typeof details === "object" && !Array.isArray(details)
            ? details.dispatch
            : undefined;
          const dispatch = rawDispatch;
          const steps = result.isError ? undefined : extractStepsSnapshot(call.name, call.arguments);
          sink.enqueueTool({
            id: memo.id, thread, actor, binding: memo.binding, callId: call.id, ...(call.parent ? { parentCallId: call.parent.callId } : {}),
            name: call.name, ...(call.name !== "codemode" ? { argumentPreview: argumentPreview(call.arguments) } : {}), ...(steps !== undefined ? { steps } : {}),
            ...(Check(Delegation, dispatch) ? { dispatch } : {}),
            startedAt: memo.at, endedAt: Date.now(), status: result.isError ? "error" : "done",
            arguments: boundedText(JSON.stringify(call.arguments, null, 2)), ...toolResultSnapshot(result),
          });
        } catch (error) { logDiag(env, ctx, { event: "tool_trace_end_failed", thread, actor, turnId: binding?.turnId, error, detail: { tool: call.name } }); }
      },
    }),
  ] });
  return { extension, binding: () => binding, clearBinding: () => { binding = undefined; }, sink };
}
