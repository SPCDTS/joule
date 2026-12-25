import type { Context } from "@earendil-works/chord/context";
import type { Registry, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import { createGuardedCodemodeExtension } from "./codemode-guard";

export function installCodemode(registry: Registry, options: { allowed(api: ToolExecutionApi, context: Context): Promise<boolean> }) {
  const sandbox = createInlineCodemodeSandbox();
  registry.install(createGuardedCodemodeExtension(sandbox, options));
  return { close: () => sandbox.close() };
}
