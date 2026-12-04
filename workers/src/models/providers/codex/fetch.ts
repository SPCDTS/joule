import { zstdDecompressSync } from "node:zlib";
import { htmlToText } from "../../../tools/web-page";

const EDGE_BLOCK_MAX_BYTES = 65_536;
const EDGE_BLOCK_BODY = /(?:Unable to load site[\s\S]{0,400}Please try again later|Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|_cf_chl_opt|cf-browser-verification)/i;
const EDGE_RAY_IN_BODY = /\bRay ID\s*:\s*[0-9a-f]{16}\b/i;

export function isCloudflareEdgeBlock403(response: Response, bodyText: string): boolean {
  if (response.status !== 403) return false;
  if ((response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return false;
  if (response.headers.get("cf-mitigated")?.toLowerCase() === "challenge") return true;
  const hasRay = Boolean(response.headers.get("cf-ray")) || EDGE_RAY_IN_BODY.test(bodyText);
  return hasRay && EDGE_BLOCK_BODY.test(bodyText);
}

async function readPrefixBytes(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  let done = false;
  try {
    while (size < maxBytes) {
      const part = await reader.read();
      if (part.done) { done = true; break; }
      const remaining = maxBytes - size;
      if (part.value.byteLength > remaining) {
        chunks.push(part.value.subarray(0, remaining));
        size += remaining;
        truncated = true;
        break;
      }
      chunks.push(part.value);
      size += part.value.byteLength;
    }
    if (!done && !truncated) {
      // Probe once more or treat reached cap as potentially truncated before cancelling.
      truncated = true;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, truncated };
}

async function normalizeEdgeBlock403(response: Response): Promise<Response> {
  if (response.status !== 403) return response;
  if ((response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return response;
  const isChallenge = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && Number.isFinite(Number(rawLength)) && Number(rawLength) > EDGE_BLOCK_MAX_BYTES) {
    if (!isChallenge) return response;
    await response.body?.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response("Cloudflare edge service temporarily unavailable", { status: 403, statusText: response.statusText, headers });
  }
  const { bytes, truncated } = await readPrefixBytes(response, EDGE_BLOCK_MAX_BYTES);
  const bodyText = new TextDecoder().decode(bytes);
  if (!isCloudflareEdgeBlock403(response, bodyText)) {
    const headers = new Headers(response.headers);
    if (truncated || headers.has("content-encoding")) {
      headers.delete("content-length");
      headers.delete("content-encoding");
    }
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
  }
  const parsed = /<[a-z!/]/i.test(bodyText) ? htmlToText(bodyText) : undefined;
  const summary = (parsed ? [parsed.title, parsed.text].filter(Boolean).join(" — ") : bodyText).replace(/\s+/g, " ").trim();
  const message = "Cloudflare edge service temporarily unavailable" + (summary ? ": " + summary.slice(0, 1000) : "");
  const headers = new Headers(response.headers);
  headers.set("content-type", "text/plain; charset=utf-8");
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(message, { status: 403, statusText: response.statusText, headers });
}

/** Codex 的 Zstd 解码会拒绝部分长请求；统一使用端点支持的原始 JSON，并将边缘瞬时 403 拦截归一化为可重试错误。 */
export function codexFetch(upstream: typeof fetch): typeof fetch {
  return async (input, init) => {
    let request = new Request(input, init);
    if (request.headers.get("content-encoding") === "zstd") {
      // pi-ai 暂无关闭压缩的入口；在进入 ModelAlarm 前还原字节，不截断内容或重试请求。
      const body = new Uint8Array(zstdDecompressSync(new Uint8Array(await request.arrayBuffer())));
      const headers = new Headers(request.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      request = new Request(request, { headers, body });
    }
    return normalizeEdgeBlock403(await upstream(request));
  };
}
