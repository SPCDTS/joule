import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Registry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";

export function installCodemode(registry: Registry, options: { allowed(api: ToolExecutionApi, context: Context): Promise<boolean> }) {
  const sandbox = createInlineCodemodeSandbox(), base = createCodemodeExtension({ sandbox, models: false, inlineBudget: 3000 });
  registry.install(defineExtension({ ...base, name: "cs.codemode",
    tools: (base.tools ?? []).map(t => ({ ...t, execute: async (args, api, c) => await options.allowed(api, c) ? t.execute(args, api, c) : { isError: true, output: [{ type: "text" as const, text: "denied" }] } })),
  }));
  return { close: () => sandbox.close() };
}
