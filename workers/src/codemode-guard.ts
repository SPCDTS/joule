import type { Context } from "@earendil-works/chord/context";
import type {
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeRun,
  CodemodeRunOptions,
  CodemodeSandboxBase,
} from "@earendil-works/pi-codemode/portable";
import { defineExtension, type JsonObject, type ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension,
  createCodemodeTool,
  type CodemodeToolInput,
} from "@earendil-works/pi-durable/codemode";

export const CODEMODE_IMAGE_DESCRIPTION_NOTE =
  "Never return or text() raw tool results containing image blocks (their base64 payload will be stripped); extract text or structured fields and call image(block) explicitly to view any image.";

export type NestedImageTracker = {
  count: number;
  tools: Set<string>;
};

const BASE64_MIN_LENGTH = 64;
const MAX_TRAVERSAL_DEPTH = 32;
const DATA_IMAGE_URI_EXACT = /^data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const DATA_IMAGE_URI_GLOBAL = /data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]{64,})/g;
const INLINE_IMAGE_OBJECT_GLOBAL = /\{[^{}]*"type"\s*:\s*"image"[^{}]*\}/g;

function estimateBase64Bytes(data: string): number {
  const cleaned = data.replace(/\s+/g, "").replace(/=+$/, "");
  return Math.floor((cleaned.length * 3) / 4);
}

function isImageBlock(value: unknown): value is { type: "image"; data: string; mimeType?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "image" &&
    typeof record.data === "string" &&
    record.data.length > 0 &&
    (record.mimeType === undefined || typeof record.mimeType === "string")
  );
}

function isDataImageUri(value: unknown): value is string {
  return typeof value === "string" && value.length >= BASE64_MIN_LENGTH && DATA_IMAGE_URI_EXACT.test(value);
}

function omittedImageBlock(block: { data: string; mimeType?: string }) {
  const match = DATA_IMAGE_URI_EXACT.exec(block.data);
  const raw = match ? match[2]! : block.data;
  return {
    type: "image" as const,
    ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
    omitted: true,
    approxBytes: estimateBase64Bytes(raw),
    note: "image base64 omitted; call image(block) to view",
  };
}

function omittedDataUriText(payload: string): string {
  return `[image base64 omitted (~${estimateBase64Bytes(payload)} bytes); call image(block) to view]`;
}

export function countImageBlocks(value: unknown, depth = 0, seen = new WeakSet<object>()): number {
  if (depth > MAX_TRAVERSAL_DEPTH) return 0;
  if (isImageBlock(value) || isDataImageUri(value)) return 1;
  if (typeof value !== "object" || value === null) return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  let total = 0;
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) total += countImageBlocks(item, depth + 1, seen);
  seen.delete(value);
  return total;
}

export function scrubImageText(input: string): { text: string; omitted: number } {
  if (input.length < BASE64_MIN_LENGTH) return { text: input, omitted: 0 };
  const trimmed = input.trimStart();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && (input.includes('"image"') || input.includes("data:image/"))) {
    try {
      const parsed: unknown = JSON.parse(input);
      const scrubbed = scrubImageValue(parsed);
      if (scrubbed.omitted > 0) return { text: JSON.stringify(scrubbed.value), omitted: scrubbed.omitted };
    } catch {}
  }
  let omitted = 0;
  let next = input;
  if (next.includes('"image"') && next.includes('"data"')) {
    next = next.replace(INLINE_IMAGE_OBJECT_GLOBAL, (match) => {
      try {
        const parsed: unknown = JSON.parse(match);
        if (isImageBlock(parsed)) {
          omitted++;
          return JSON.stringify(omittedImageBlock(parsed));
        }
      } catch {}
      return match;
    });
  }
  if (next.includes("data:image/")) {
    next = next.replace(DATA_IMAGE_URI_GLOBAL, (_match, _subtype: string, payload: string) => {
      omitted++;
      return omittedDataUriText(payload);
    });
  }
  return { text: next, omitted };
}

export function scrubImageValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): { value: unknown; omitted: number } {
  if (depth > MAX_TRAVERSAL_DEPTH) return { value, omitted: 0 };
  if (isImageBlock(value)) return { value: omittedImageBlock(value), omitted: 1 };
  if (isDataImageUri(value)) {
    const comma = value.indexOf(",");
    return { value: omittedDataUriText(comma === -1 ? value : value.slice(comma + 1)), omitted: 1 };
  }
  if (typeof value === "string") {
    const scrubbed = scrubImageText(value);
    return { value: scrubbed.text, omitted: scrubbed.omitted };
  }
  if (typeof value !== "object" || value === null) return { value, omitted: 0 };
  if (seen.has(value)) return { value, omitted: 0 };
  seen.add(value);
  let omitted = 0;
  if (Array.isArray(value)) {
    const next = value.map((item) => {
      const scrubbed = scrubImageValue(item, depth + 1, seen);
      omitted += scrubbed.omitted;
      return scrubbed.value;
    });
    seen.delete(value);
    return { value: next, omitted };
  }
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const scrubbed = scrubImageValue(item, depth + 1, seen);
    omitted += scrubbed.omitted;
    next[key] = scrubbed.value;
  }
  seen.delete(value);
  return { value: next, omitted };
}

export function transformCodemodeResult(result: CodemodeResult, tracker: NestedImageTracker): CodemodeResult {
  const output: CodemodeOutputItem[] = result.output.map((item) =>
    item.type === "text" ? { ...item, text: scrubImageText(item.text).text } : item,
  );
  const shownImages = output.filter((item) => item.type === "image").length;
  if (tracker.count > 0 && shownImages === 0) {
    const names = [...tracker.tools].sort().join(", ");
    const singular = tracker.count === 1;
    output.push({
      type: "text",
      text: `Note: nested tool${tracker.tools.size === 1 ? "" : "s"} (${names}) returned ${tracker.count} image${singular ? "" : "s"} that the script did not show. You have NOT seen ${singular ? "this image" : "these images"}. Show each image block with image(block) (for example image(block) on content blocks with type === "image", or image(result.image) for read).`,
    });
  }
  if (result.ok) {
    const value = result.value === undefined ? undefined : scrubImageValue(result.value).value;
    return { ...result, value, output };
  }
  return { ...result, output };
}

export function wrapCodemodeApi(api: ToolExecutionApi, tracker: NestedImageTracker): ToolExecutionApi {
  return new Proxy(api, {
    get(target, prop) {
      if (prop === "executeTool") {
        return (async (name: string, toolArgs: JsonObject, callContext: Context, opts?: unknown) => {
          const res = await target.executeTool(name, toolArgs, callContext, opts as never);
          if (res && typeof res === "object" && "structuredOutput" in res) {
            const found = countImageBlocks(res.structuredOutput);
            if (found > 0) {
              tracker.count += found;
              tracker.tools.add(name);
            }
          }
          return res;
        }) as ToolExecutionApi["executeTool"];
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function wrapCodemodeSandbox(
  sandbox: CodemodeSandboxBase,
  tracker: NestedImageTracker,
): CodemodeSandboxBase {
  return new Proxy(sandbox, {
    get(target, prop) {
      if (prop === "start") {
        return (code: string, runOptions: CodemodeRunOptions): CodemodeRun => {
          const run = target.start(code, runOptions);
          return {
            get finished() {
              return run.finished;
            },
            deliver: run.deliver.bind(run),
            result: run.result.then((res) => transformCodemodeResult(res, tracker)),
          };
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createGuardedCodemodeExtension(
  sandbox: CodemodeSandboxBase,
  options: { allowed(api: ToolExecutionApi, context: Context): Promise<boolean>; inlineBudget?: number },
) {
  const inlineBudget = options.inlineBudget ?? 3000;
  const base = createCodemodeExtension({ sandbox, models: false, inlineBudget });
  return defineExtension({
    ...base,
    name: "cs.codemode",
    tools: (base.tools ?? []).map((t) =>
      t.name !== CODEMODE_TOOL_NAME
        ? {
            ...t,
            execute: async (args, api, c) =>
              (await options.allowed(api, c))
                ? t.execute(args, api, c)
                : { isError: true, output: [{ type: "text" as const, text: "denied" }] },
          }
        : {
            ...t,
            description: `${t.description}\n\n${CODEMODE_IMAGE_DESCRIPTION_NOTE}`,
            execute: async (args, api, c) => {
              if (!(await options.allowed(api, c))) {
                return { isError: true, output: [{ type: "text" as const, text: "denied" }] };
              }
              const tracker: NestedImageTracker = { count: 0, tools: new Set() };
              const guarded = createCodemodeTool({
                sandbox: wrapCodemodeSandbox(sandbox, tracker),
                models: false,
                inlineBudget,
              });
              return guarded.execute(args as CodemodeToolInput, wrapCodemodeApi(api, tracker), c);
            },
          },
    ),
  });
}
