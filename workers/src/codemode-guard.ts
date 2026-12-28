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
import {
  CODEMODE_RANK_INLINE_BUDGET,
  createRankedCodemodeSection,
  type CodemodeWeights,
} from "./codemode-rank";

export const CODEMODE_IMAGE_DESCRIPTION_NOTE =
  "Never return or text() raw tool results containing image blocks (their base64 payload will be stripped); extract text or structured fields and call image(block) explicitly to view any image.";

export type NestedImageTracker = {
  count: number;
  tools: Set<string>;
};

const BASE64_MIN_LENGTH = 44;
const MAX_TRAVERSAL_DEPTH = 32;
const BASE64_PAYLOAD_EXACT = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_IMAGE_URI_EXACT = /^data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;
const DATA_IMAGE_URI_GLOBAL =
  /data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/]+(?:\r?\n[A-Za-z0-9+/]{40,})*(?:={1,2}|\r?\n[A-Za-z0-9+/]+(?:={1,2}(?![A-Za-z0-9+/=])|(?=$|\r|\n|["')\]}>,;])))?)/gi;
const DATA_IMAGE_PREFIX = /data:image\//i;
const FLAT_OBJECT_GLOBAL = /\{[^{}]*\}/g;

function estimateBase64Bytes(data: string): number {
  const cleaned = data.replace(/\s+/g, "").replace(/=+$/, "");
  return Math.floor((cleaned.length * 3) / 4);
}

function isBase64Payload(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, "");
  return (
    cleaned.length >= BASE64_MIN_LENGTH &&
    cleaned.length % 4 !== 1 &&
    BASE64_PAYLOAD_EXACT.test(cleaned) &&
    (!cleaned.includes("=") || cleaned.length % 4 === 0)
  );
}

function isDataImageBase64Payload(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, "");
  return cleaned.length >= BASE64_MIN_LENGTH && BASE64_PAYLOAD_EXACT.test(cleaned);
}

function isDataImageUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATA_IMAGE_URI_EXACT.exec(value);
  return match !== null && isDataImageBase64Payload(match[2]!);
}

function isImageBlock(value: unknown): value is { type: "image"; data: string; mimeType?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === "image" &&
    typeof record.data === "string" &&
    (record.mimeType === undefined || typeof record.mimeType === "string") &&
    (isDataImageUri(record.data) || isBase64Payload(record.data))
  );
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

function countNode(
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  memo: WeakMap<object, number>,
): { count: number; cyclic: boolean } {
  if (depth > MAX_TRAVERSAL_DEPTH) return { count: 0, cyclic: true };
  if (isImageBlock(value) || isDataImageUri(value)) return { count: 1, cyclic: false };
  if (typeof value !== "object" || value === null) return { count: 0, cyclic: false };
  if (active.has(value)) return { count: 0, cyclic: true };
  const cached = memo.get(value);
  if (cached !== undefined) return { count: cached, cyclic: false };
  active.add(value);
  let total = 0;
  let cyclic = false;
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    const child = countNode(item, depth + 1, active, memo);
    total += child.count;
    if (child.cyclic) cyclic = true;
  }
  active.delete(value);
  if (!cyclic) memo.set(value, total);
  return { count: total, cyclic };
}

export function countImageBlocks(value: unknown): number {
  return countNode(value, 0, new WeakSet(), new WeakMap()).count;
}

export function scrubImageText(input: string): { text: string; omitted: number } {
  if (input.length < BASE64_MIN_LENGTH) return { text: input, omitted: 0 };
  const trimmed = input.trimStart();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && (input.includes('"image"') || DATA_IMAGE_PREFIX.test(input))) {
    try {
      const parsed: unknown = JSON.parse(input);
      const scrubbed = scrubImageValue(parsed);
      if (scrubbed.omitted > 0) return { text: JSON.stringify(scrubbed.value), omitted: scrubbed.omitted };
    } catch {}
  }
  let omitted = 0;
  let next = input;
  if (next.includes('"image"') && next.includes('"data"')) {
    next = next.replace(FLAT_OBJECT_GLOBAL, (match) => {
      if (!match.includes('"image"') || !match.includes('"data"')) return match;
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
  if (DATA_IMAGE_PREFIX.test(next)) {
    next = next.replace(DATA_IMAGE_URI_GLOBAL, (match, _subtype: string, payload: string) => {
      if (!isDataImageBase64Payload(payload)) return match;
      omitted++;
      return omittedDataUriText(payload);
    });
  }
  return { text: next, omitted };
}

function scrubNode(
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  memo: WeakMap<object, { value: unknown; omitted: number }>,
): { value: unknown; omitted: number; cyclic: boolean } {
  if (depth > MAX_TRAVERSAL_DEPTH) return { value, omitted: 0, cyclic: true };
  if (isImageBlock(value)) return { value: omittedImageBlock(value), omitted: 1, cyclic: false };
  if (isDataImageUri(value)) {
    const comma = value.indexOf(",");
    return { value: omittedDataUriText(comma === -1 ? value : value.slice(comma + 1)), omitted: 1, cyclic: false };
  }
  if (typeof value === "string") {
    const scrubbed = scrubImageText(value);
    return { value: scrubbed.text, omitted: scrubbed.omitted, cyclic: false };
  }
  if (typeof value !== "object" || value === null) return { value, omitted: 0, cyclic: false };
  if (active.has(value)) return { value, omitted: 0, cyclic: true };
  const cached = memo.get(value);
  if (cached !== undefined) return { ...cached, cyclic: false };
  active.add(value);
  let omitted = 0;
  let cyclic = false;
  let next: unknown;
  if (Array.isArray(value)) {
    next = value.map((item) => {
      const scrubbed = scrubNode(item, depth + 1, active, memo);
      omitted += scrubbed.omitted;
      if (scrubbed.cyclic) cyclic = true;
      return scrubbed.value;
    });
  } else {
    const obj: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const scrubbed = scrubNode(item, depth + 1, active, memo);
      omitted += scrubbed.omitted;
      if (scrubbed.cyclic) cyclic = true;
      obj[key] = scrubbed.value;
    }
    next = obj;
  }
  active.delete(value);
  if (!cyclic) memo.set(value, { value: next, omitted });
  return { value: next, omitted, cyclic };
}

export function scrubImageValue(value: unknown): { value: unknown; omitted: number } {
  const result = scrubNode(value, 0, new WeakSet(), new WeakMap());
  return { value: result.value, omitted: result.omitted };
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
  const error = {
    ...result.error,
    message: scrubImageText(result.error.message).text,
    ...(result.error.stack !== undefined ? { stack: scrubImageText(result.error.stack).text } : {}),
  };
  return { ...result, error, output };
}

export type CodemodeToolExecutedHook = (
  toolName: string,
  now: number,
  api: ToolExecutionApi,
  context: Context,
) => void | Promise<void>;

export type GuardedCodemodeOptions = {
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  inlineBudget?: number;
  getWeights?: () => CodemodeWeights | Promise<CodemodeWeights>;
  onToolExecuted?: CodemodeToolExecutedHook;
};

async function observeNestedResult(
  name: string,
  res: unknown,
  target: ToolExecutionApi,
  callContext: Context,
  tracker: NestedImageTracker,
  onToolExecuted?: CodemodeToolExecutedHook,
): Promise<void> {
  const isError = Boolean(res && typeof res === "object" && "isError" in res && res.isError);
  if (onToolExecuted && !isError) {
    const now = typeof target.now === "function" ? target.now() : Date.now();
    try {
      await onToolExecuted(name, now, target, callContext);
    } catch {}
  }
  if (res && typeof res === "object" && "structuredOutput" in res) {
    const found = countImageBlocks(res.structuredOutput);
    if (found > 0) {
      tracker.count += found;
      tracker.tools.add(name);
    }
  }
}

export function wrapCodemodeApi(
  api: ToolExecutionApi,
  tracker: NestedImageTracker,
  onToolExecuted?: CodemodeToolExecutedHook,
): ToolExecutionApi {
  return new Proxy(api, {
    get(target, prop) {
      if (prop === "executeTool") {
        return (async (name: string, toolArgs: JsonObject, callContext: Context, opts?: unknown) => {
          const res = await target.executeTool(name, toolArgs, callContext, opts as never);
          if (
            res &&
            typeof res === "object" &&
            "result" in res &&
            typeof (res as { result?: unknown }).result === "function"
          ) {
            const handle = res as { taskId: unknown; result(ctx: Context): Promise<unknown> };
            let observed = false;
            return {
              ...handle,
              result: async (resultContext: Context) => {
                const out = await handle.result(resultContext);
                if (!observed) {
                  observed = true;
                  await observeNestedResult(name, out, target, resultContext, tracker, onToolExecuted);
                }
                return out;
              },
            };
          }
          await observeNestedResult(name, res, target, callContext, tracker, onToolExecuted);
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
  options: GuardedCodemodeOptions,
) {
  const inlineBudget = options.inlineBudget ?? CODEMODE_RANK_INLINE_BUDGET;
  const base = createCodemodeExtension({ sandbox, models: false, inlineBudget });
  return defineExtension({
    ...base,
    name: "cs.codemode",
    sections: options.getWeights
      ? [createRankedCodemodeSection(inlineBudget, options.getWeights)]
      : base.sections,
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
              return guarded.execute(
                args as CodemodeToolInput,
                wrapCodemodeApi(api, tracker, options.onToolExecuted),
                c,
              );
            },
          },
    ),
  });
}
