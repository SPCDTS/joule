export function defaultConfigPath(env?: Record<string, string | undefined>): string;
export function normalizeBaseUrl(rawUrl: unknown): string;
export function loadConfig(options?: {
  flags?: Record<string, string | boolean | undefined>;
  env?: Record<string, string | undefined>;
  readJson?: (path: string) => unknown;
}): { url: string; token: string; configPath: string };
export function httpUrl(baseUrl: string, path: string): string;
export function wsWatchUrl(baseUrl: string): string;
export function formatReplyMessage(text: string, replyTo?: string): string;
export function buildMcpToolCall(name: string, args: Record<string, unknown>, id?: number): {
  jsonrpc: "2.0";
  id: number;
  method: "tools/call";
  params: { name: string; arguments: Record<string, unknown> };
};
export function parseMcpToolResponse(payload: unknown): Record<string, unknown>;
export function parseArgs(argv: string[]): {
  command: string;
  args: string[];
  flags: Record<string, string | boolean | undefined>;
};
