import { Buffer } from "node:buffer";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { CODEX_BASE_URL, CODEX_PROVIDER, responseDiagnostic } from "../models/providers/codex";
import { FILE_MAX_BYTES, imageMime } from "../media/model";
import { temporaryFileRef } from "../sandbox/object-files";
import { ResourceIdSchema } from "../sandbox/resources";
import { BodyLimitError, readBoundedJson } from "../shared/http-body";

const ImageParameters = Type.Object({
  prompt: Type.String({ minLength: 1, description: "完整的绘图或修改要求。不要包含登录凭据。" }),
  images: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 5, description: "编辑时填写本会话已有图片路径（r2://... 或容器路径），可来自 readIM(action='media') 或上次生成结果；不接受 URL。" })),
  sandboxId: Type.Optional(ResourceIdSchema),
  size: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("1024x1024"), Type.Literal("1536x1024"), Type.Literal("1024x1536")])),
  quality: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])),
  background: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("opaque"), Type.Literal("transparent")])),
  output_format: Type.Optional(Type.Union([Type.Literal("png"), Type.Literal("jpeg"), Type.Literal("webp")])),
}, { additionalProperties: false });
type ImageOptions = Static<typeof ImageParameters>;
const ImageResponse = Type.Object({ data: Type.Array(Type.Object({ b64_json: Type.String({ minLength: 1 }) }), { minItems: 1, maxItems: 1 }) });
const ERRORS = {
  login_required: "请在管理台完成 Codex 原生登录；旧的 ChatGPT 授权不支持订阅生图。", auth_failed: "Codex 授权不可用，请在管理台检查授权状态。",
  unauthorized: "Codex 生图授权已失效，请重新登录。", forbidden: "Codex 拒绝了生图请求，请检查账号生图权限或地区限制。",
  rate_limit: "Codex 生图额度或请求频率受限，请稍后再试或检查订阅用量。", upstream: "Codex 生图请求失败。", response: "Codex 返回的图片数据无效。",
  asset: "参考图片不可读，请使用当前会话内有效的图片路径（r2://... 或容器路径）。", too_large: "图片超出当前媒体资产的 10MiB 大小限制。",
  invalid_request: "生图要求不能为空；透明背景请使用 PNG 或 WebP。", timeout: "生图等待超时，上游可能仍已消耗额度；请勿自动重复生成。",
  aborted: "生图已中断，上游结果未确认；请勿自动重复生成。", network: "生图连接中断，上游结果未确认；请勿自动重复生成。",
  storage: "图片已生成但保存失败；请勿自动重新生成。",
};
type ImageErrorCode = keyof typeof ERRORS;
class ImageGenerationError extends Error { constructor(readonly code: ImageErrorCode, readonly diagnostic?: ReturnType<typeof responseDiagnostic>) { super(ERRORS[code]); } }
async function imageResponse(response: Response): Promise<Static<typeof ImageResponse>> {
  if (!response.body) throw new ImageGenerationError("response");
  let value: unknown;
  try { value = await readBoundedJson(response, { maxBytes: Math.ceil(FILE_MAX_BYTES / 3) * 4 + 64 * 1024, checkContentLength: false, requireBody: true }); }
  catch (error) { if (error instanceof BodyLimitError) throw new ImageGenerationError(error.kind === "too_large" ? "too_large" : "response"); throw error; }
  if (!Check(ImageResponse, value)) throw new ImageGenerationError("response");
  return value;
}
export async function generateImage(
  options: ImageOptions,
  deps: {
    models: Pick<Models, "getAuth">;
    readImage(path: string, sandboxId?: string): Promise<Uint8Array>;
    saveImage(path: string, bytes: Uint8Array): Promise<void>;
    signal?: AbortSignal;
    operationId: string;
    fetch?: typeof globalThis.fetch;
  },
) {
  if (!options.prompt.trim() || options.background === "transparent" && options.output_format === "jpeg") throw new ImageGenerationError("invalid_request");
  const auth = await deps.models.getAuth(CODEX_PROVIDER).catch(() => { throw new ImageGenerationError("auth_failed"); });
  if (!auth?.auth.apiKey || auth.auth.baseUrl !== CODEX_BASE_URL) throw new ImageGenerationError("login_required");
  const images: { image_url: string }[] = [];
  for (let inputBytes = 0, i = 0; i < (options.images?.length ?? 0); i++) {
    const raw = await deps.readImage(options.images![i]!, options.sandboxId).catch(() => { throw new ImageGenerationError("asset"); });
    const mime = imageMime(raw);
    if (!mime) throw new ImageGenerationError("asset");
    if ((inputBytes += raw.byteLength) > FILE_MAX_BYTES) throw new ImageGenerationError("too_large");
    images.push({ image_url: "data:" + mime + ";base64," + Buffer.from(raw).toString("base64") });
  }
  const deadline = AbortSignal.timeout(300_000), signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
  try {
    const headers = new Headers(Object.entries(auth.auth.headers ?? {}).flatMap(([k, v]) => typeof v === "string" ? [[k, v]] : []));
    headers.set("Authorization", "Bearer " + auth.auth.apiKey); headers.set("Content-Type", "application/json"); headers.set("Accept", "application/json");
    headers.set("x-codex-imagegen-request-id", deps.operationId); headers.set("x-codex-image-turn-id", deps.operationId);
    const { images: _references, sandboxId: _sandboxId, ...parameters } = options;
    const response = await (deps.fetch ?? fetch)(CODEX_BASE_URL + (images.length ? "/images/edits" : "/images/generations"), {
      method: "POST", redirect: "manual", headers, signal,
      body: JSON.stringify({ ...parameters, model: "gpt-image-2", n: 1, output_format: options.output_format ?? "png", ...(images.length ? { images } : {}) }),
    });
    if (!response.ok) { const diagnostic = responseDiagnostic(response); await response.body?.cancel(); throw new ImageGenerationError(response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : response.status === 429 ? "rate_limit" : "upstream", diagnostic); }
    const encoded = (await imageResponse(response)).data[0]!.b64_json;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new ImageGenerationError("response");
    const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
    if (bytes.byteLength > FILE_MAX_BYTES) throw new ImageGenerationError("too_large");
    const mime = imageMime(bytes);
    if (!mime) throw new ImageGenerationError("response");
    const ext = mime.split("/")[1] ?? (options.output_format ?? "png");
    const path = temporaryFileRef(`images/${crypto.randomUUID().slice(0, 8)}.${ext}`);
    await deps.saveImage(path, bytes).catch(() => { throw new ImageGenerationError("storage"); });
    return { path, bytes: bytes.byteLength, mime };
  } catch (error) {
    if (error instanceof ImageGenerationError) throw error;
    throw new ImageGenerationError(deps.signal?.aborted ? "aborted" : deadline.aborted ? "timeout" : "network");
  }
}
export function createImageTool(deps: {
  models: Pick<Models, "getAuth">;
  readImage(path: string, sandboxId: string | undefined, api: ToolExecutionApi, context: Context): Promise<Uint8Array>;
  saveImage(path: string, bytes: Uint8Array, api: ToolExecutionApi, context: Context): Promise<void>;
  fetch?: typeof globalThis.fetch;
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  record(detail: object): Promise<unknown>;
}) {
  const record = (detail: object) => deps.record(detail).catch(() => { console.error({ event: "image_audit_failed" }); });
  return defineTool({
    name: "generate_image", replay: "unsafe", callers: ["tools"] as const, parameters: ImageParameters,
    description: "使用已登录的 Codex / ChatGPT 订阅生成一张图片，或按图片路径（r2://... 或容器路径）编辑图片；DeepSeek 与 GPT 均可调用。需要用户明确要求生成或修改图片。结果已存为本会话 7 天私有 r2://.tmp/... 图片；用 sendIM 的 attachments 发送返回的 path，网页回合默认仅展示在网页（显式指定 target 时可发往 QQ）。中断后不要自动重试。",
    execute: async (options, api, context) => {
      if (!await deps.allowed(api, context)) return { isError: true, output: [{ type: "text", text: "本回合无权生成图片。" }] };
      const start = Date.now();
      try {
        const operationId = await api.memo("cs.image.request-id", crypto.randomUUID(), context);
        const image = await generateImage(options, {
          models: deps.models,
          fetch: deps.fetch,
          signal: context.abortSignal,
          operationId,
          readImage: (path, sandboxId) => deps.readImage(path, sandboxId, api, context),
          saveImage: (path, bytes) => deps.saveImage(path, bytes, api, context),
        });
        await record({ result: "ok", ms: Date.now() - start, path: image.path, mode: options.images?.length ? "edit" : "generate" });
        return { output: [{ type: "text", text: JSON.stringify({ path: image.path, bytes: image.bytes, mime: image.mime, send: { attachments: [{ path: image.path }] } }) }] };
      } catch (error) {
        const failure = error instanceof ImageGenerationError ? error : new ImageGenerationError("storage");
        await record({ result: failure.code, ms: Date.now() - start, ...failure.diagnostic });
        return { isError: true, output: [{ type: "text", text: failure.code + "：" + failure.message }] };
      }
    },
  });
}
export function createImageExtension(deps: Parameters<typeof createImageTool>[0]) {
  return defineExtension({
    name: "cs.imagegen",
    namespace: { name: "media", description: "Generate or edit images via Codex subscription" },
    tools: [createImageTool(deps)],
  });
}
