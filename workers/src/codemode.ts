import { createInlineCodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
import type { Registry } from "@earendil-works/pi-durable";
import { createGuardedCodemodeExtension, type GuardedCodemodeOptions } from "./codemode-guard";

export function installCodemode(registry: Registry, options: GuardedCodemodeOptions) {
  const sandbox = createInlineCodemodeSandbox();
  registry.install(createGuardedCodemodeExtension(sandbox, options));
  return { close: () => sandbox.close() };
}
