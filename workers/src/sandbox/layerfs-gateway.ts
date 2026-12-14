import { timingSafeEqual } from "node:crypto";
import type { Env } from "../env";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import {
  computeLayerfsUsage,
  deleteLayerfsObjects,
  deleteLayerfsObjectsWithStats,
  emptyStorageOpMetrics,
  LAYERFS_STORE_KEY_PATTERN,
  layerfsR2Prefix,
  layerfsStoreKey,
  scanLayerfsUsage,
  type LayerfsLedgerStatus,
  type LayerfsStorageOpMetrics,
  type LayerfsUsage,
} from "./layerfs-quota-ledger";

export {
  computeLayerfsUsage,
  deleteLayerfsObjects,
  deleteLayerfsObjectsWithStats,
  layerfsR2Prefix,
  layerfsStoreKey,
  scanLayerfsUsage,
  type LayerfsUsage,
};

export const LAYERFS_BUCKET_NAME = "joule-layerfs";
export const LAYERFS_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
export const LAYERFS_MAX_OBJECT_BYTES = 64 * 1024 * 1024;
export const LAYERFS_MAX_STORE_BODY_BYTES = 32 * 1024 * 1024;
export const LAYERFS_UPSTREAM_TIMEOUT_MS = 30_000;
export const LAYERFS_CREDENTIAL_TTL_MS = 2 * 3600_000;

const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const TEXT_ENCODER = new TextEncoder();
const STORE_TOKEN_PREFIX = "lfs1";

export interface LayerfsCredentials {
  storeKey: string;
  r2Prefix: string;
  r2Bucket: string;
  storeBaseUrl: string;
  r2Endpoint: string;
  storeToken: string;
  r2AccessKey: string;
  r2SecretKey: string;
  expiresAt: number;
}

export const layerfsConfigured = (
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN" | "LAYERFS_SIGNING_KEY">,
): boolean => Boolean(env.LAYERFS_STORE && env.LAYERFS_STORE_TOKEN?.trim() && env.LAYERFS_SIGNING_KEY?.trim());

export function layerfsMaxBytes(env: Pick<Env, "LAYERFS_MAX_BYTES">): number {
  const parsed = env.LAYERFS_MAX_BYTES ? Number.parseInt(env.LAYERFS_MAX_BYTES, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LAYERFS_DEFAULT_MAX_BYTES;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function sha256Bytes(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? TEXT_ENCODER.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

async function hmacSha256(key: Uint8Array | string, msg: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? TEXT_ENCODER.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, TEXT_ENCODER.encode(msg)));
}

async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return timingSafeEqual(ha, hb);
}

async function deriveStoreTokenSig(signingKey: string, storeKey: string, expSec: number): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-store:${storeKey}:${expSec}`));
}

async function deriveR2SecretKey(signingKey: string, storeKey: string, expSec: number): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-r2:${storeKey}:${expSec}`));
}

export async function mintLayerfsCredentials(input: {
  signingKey: string;
  storeKey: string;
  origin: string;
  nowMs?: number;
  ttlMs?: number;
}): Promise<LayerfsCredentials> {
  if (!LAYERFS_STORE_KEY_PATTERN.test(input.storeKey) || !input.signingKey.trim()) {
    throw new Error("invalid_request");
  }
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = Math.max(60_000, input.ttlMs ?? LAYERFS_CREDENTIAL_TTL_MS);
  const expSec = Math.floor((nowMs + ttlMs) / 1000);
  const [storeSig, r2SecretKey] = await Promise.all([
    deriveStoreTokenSig(input.signingKey, input.storeKey, expSec),
    deriveR2SecretKey(input.signingKey, input.storeKey, expSec),
  ]);
  const baseOrigin = input.origin.replace(/\/+$/, "");
  return {
    storeKey: input.storeKey,
    r2Prefix: layerfsR2Prefix(input.storeKey),
    r2Bucket: LAYERFS_BUCKET_NAME,
    storeBaseUrl: `${baseOrigin}/_internal/layerfs`,
    r2Endpoint: `${baseOrigin}/_internal/layerfs/r2`,
    storeToken: `${STORE_TOKEN_PREFIX}.${input.storeKey}.${expSec}.${storeSig}`,
    r2AccessKey: `${STORE_TOKEN_PREFIX}_${input.storeKey}_${expSec}`,
    r2SecretKey,
    expiresAt: expSec * 1000,
  };
}

export async function layerfsStoreFetch(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  v1Path: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!env.LAYERFS_STORE || !env.LAYERFS_STORE_TOKEN?.trim()) {
    throw new Error("layerfs_unconfigured");
  }
  const path = v1Path.startsWith("/") ? v1Path : `/${v1Path}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${env.LAYERFS_STORE_TOKEN.trim()}`);
  return env.LAYERFS_STORE.fetch(`https://layerfs-store.internal/stores/${encodeURIComponent(storeKey)}${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(LAYERFS_UPSTREAM_TIMEOUT_MS),
  });
}

function safeDecodeURIComponent(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch { return null; }
}

function storeJsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function s3XmlError(status: number, code: string, message: string): Response {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`;
  return new Response(xml, { status, headers: { "Content-Type": "application/xml", "Cache-Control": "no-store" } });
}

async function verifyStoreBearerToken(
  authHeader: string | null,
  expectedStoreKey: string,
  signingKey: string,
  nowMs: number,
): Promise<boolean> {
  if (!authHeader || !LAYERFS_STORE_KEY_PATTERN.test(expectedStoreKey)) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const parts = match[1]!.split(".");
  if (parts.length !== 4 || parts[0] !== STORE_TOKEN_PREFIX) return false;
  const [, tokenStoreKey, expRaw, sigHex] = parts as [string, string, string, string];
  if (!LAYERFS_STORE_KEY_PATTERN.test(tokenStoreKey) || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sigHex)) return false;
  if (!(await timingSafeEqualStr(tokenStoreKey, expectedStoreKey))) return false;
  const expSec = Number.parseInt(expRaw, 10);
  if (!Number.isSafeInteger(expSec) || expSec * 1000 <= nowMs) return false;
  const expectedSig = await deriveStoreTokenSig(signingKey, expectedStoreKey, expSec);
  return timingSafeEqualStr(sigHex.toLowerCase(), expectedSig);
}

function encodeRfc3986(text: string): string {
  let out = "";
  for (const byte of TEXT_ENCODER.encode(text)) {
    const ch = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      ch === "-" || ch === "_" || ch === "." || ch === "~"
    ) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function canonicalQueryString(url: URL): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of url.searchParams.entries()) pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

async function verifyScopedSigV4(
  request: Request,
  url: URL,
  signingKey: string,
  nowMs: number,
): Promise<{ storeKey: string; payloadHash: string } | null> {
  const auth = request.headers.get("Authorization");
  if (!auth) return null;
  const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-fA-F]{64})$/.exec(auth.trim());
  if (!m) return null;
  const reqKey = m[1]!, date = m[2]!, region = m[3]!, signedHeadersRaw = m[4]!, providedSigHex = m[5]!;
  const keyMatch = /^lfs1_([0-9a-f]{32})_(\d+)$/.exec(reqKey);
  if (!keyMatch) return null;
  const storeKey = keyMatch[1]!, expRaw = keyMatch[2]!;
  const expSec = Number.parseInt(expRaw, 10);
  if (!Number.isSafeInteger(expSec) || expSec * 1000 <= nowMs) return null;

  const amzDate = request.headers.get("x-amz-date");
  const payloadHash = request.headers.get("x-amz-content-sha256");
  if (!amzDate || !payloadHash || !amzDate.startsWith(date) || !/^[0-9a-f]{64}$/i.test(payloadHash)) return null;
  if ((request.method === "GET" || request.method === "HEAD") && !(await timingSafeEqualStr(payloadHash.toLowerCase(), EMPTY_SHA256_HEX))) {
    return null;
  }

  const signedHeaders = signedHeadersRaw.split(";").map(h => h.trim().toLowerCase()).filter(Boolean);
  if (signedHeaders.length === 0 || !signedHeaders.includes("host") || !signedHeaders.includes("x-amz-date") || !signedHeaders.includes("x-amz-content-sha256")) {
    return null;
  }
  const canonicalHeaders = signedHeaders.map(name => `${name}:${(request.headers.get(name) ?? "").trim()}\n`).join("");
  const canonicalRequest = [
    request.method.toUpperCase(),
    url.pathname,
    canonicalQueryString(url),
    canonicalHeaders,
    signedHeaders.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    toHex(await sha256Bytes(canonicalRequest)),
  ].join("\n");

  const secretKey = await deriveR2SecretKey(signingKey, storeKey, expSec);
  const kDate = await hmacSha256(TEXT_ENCODER.encode(`AWS4${secretKey}`), date);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const expectedSig = await hmacSha256(kSigning, stringToSign);
  const providedSig = fromHex(providedSigHex);
  if (!providedSig || providedSig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(providedSig, expectedSig)) return null;
  return { storeKey, payloadHash: payloadHash.toLowerCase() };
}

function hasUnsafeKeySegment(key: string): boolean {
  if (!key || key.includes("\0") || key.startsWith("/") || key.includes("\\")) return true;
  return key.split("/").some(seg => seg === "..");
}

function withStorageTelemetry(
  res: Response,
  info: { status?: LayerfsLedgerStatus; metrics: LayerfsStorageOpMetrics; quotaMs: number },
): Response {
  const headers = new Headers(res.headers);
  const { metrics } = info;
  headers.set(
    "Server-Timing",
    `quota;dur=${Math.round(info.quotaMs)}, list;dur=${metrics.listMs}, head;dur=${metrics.headMs}, put;dur=${metrics.putMs}, delete;dur=${metrics.deleteMs}`,
  );
  headers.set(
    "X-Layerfs-Storage-Requests",
    `list=${metrics.listRequests},pages=${metrics.listPages},head=${metrics.headRequests},put=${metrics.putRequests},delete=${metrics.deleteRequests}`,
  );
  if (info.status) headers.set("X-Layerfs-Quota-Status", info.status);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function retryOnce<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    return await work();
  }
}

async function handleStoreProxy(request: Request, url: URL, env: Env, storeKey: string, v1Path: string): Promise<Response> {
  if (!layerfsConfigured(env)) {
    return storeJsonError(503, "layerfs_unconfigured", "LayerFS store binding is not configured");
  }
  const authorized = await verifyStoreBearerToken(request.headers.get("Authorization"), storeKey, env.LAYERFS_SIGNING_KEY!.trim(), Date.now());
  if (!authorized) {
    return storeJsonError(401, "unauthorized", "invalid, expired, or mismatched LayerFS store token");
  }
  const forwardHeaders = new Headers();
  for (const [k, v] of request.headers.entries()) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "host" || lower === "content-length" || lower === "x-layerfs-store") continue;
    forwardHeaders.set(k, v);
  }
  forwardHeaders.set("Authorization", `Bearer ${env.LAYERFS_STORE_TOKEN!.trim()}`);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let body: Uint8Array | undefined;
  if (hasBody) {
    try {
      body = await readBoundedBytes(request, { maxBytes: LAYERFS_MAX_STORE_BODY_BYTES, checkContentLength: "strict" });
    } catch (error) {
      if (error instanceof BodyLimitError && error.kind === "too_large") {
        return storeJsonError(413, "payload_too_large", "LayerFS store request body exceeds maximum allowed size");
      }
      return storeJsonError(400, "invalid_input", "failed to read LayerFS store request body");
    }
  }
  return env.LAYERFS_STORE!.fetch(
    `https://layerfs-store.internal/stores/${encodeURIComponent(storeKey)}${v1Path}${url.search}`,
    { method: request.method, headers: forwardHeaders, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(LAYERFS_UPSTREAM_TIMEOUT_MS) },
  );
}

async function handleR2Proxy(request: Request, url: URL, env: Env): Promise<Response> {
  const signingKey = env.LAYERFS_SIGNING_KEY?.trim();
  if (!signingKey) {
    return s3XmlError(403, "AccessDenied", "LayerFS credentials are not configured");
  }
  const rel = url.pathname.slice("/_internal/layerfs/r2/".length);
  const slash = rel.indexOf("/");
  const bucket = slash === -1 ? rel : rel.slice(0, slash);
  const key = slash === -1 ? "" : safeDecodeURIComponent(rel.slice(slash + 1));
  if (key === null) {
    return s3XmlError(400, "InvalidURI", "Malformed percent-encoding in object key");
  }
  if (bucket !== LAYERFS_BUCKET_NAME) {
    return s3XmlError(404, "NoSuchBucket", `The specified bucket does not exist: ${bucket}`);
  }
  const verified = await verifyScopedSigV4(request, url, signingKey, Date.now());
  if (!verified) {
    return s3XmlError(403, "AccessDenied", "Invalid or expired LayerFS S3 signature");
  }
  const requiredPrefix = layerfsR2Prefix(verified.storeKey);
  if (request.method === "GET" && key === "") {
    const prefix = url.searchParams.get("prefix") ?? "";
    if (!prefix.startsWith(requiredPrefix) || hasUnsafeKeySegment(prefix)) {
      return s3XmlError(403, "AccessDenied", "List prefix escapes store scope");
    }
    const cursor = url.searchParams.get("continuation-token") ?? undefined;
    const maxKeysRaw = Number(url.searchParams.get("max-keys") ?? "1000");
    const limit = Number.isFinite(maxKeysRaw) && maxKeysRaw > 0 ? Math.min(maxKeysRaw, 1000) : 1000;
    const listed = await env.ASSETS.list({ prefix, cursor, limit });
    const contents = listed.objects
      .map(obj => `<Contents><Key>${escapeXml(obj.key)}</Key><LastModified>${obj.uploaded.toISOString()}</LastModified><ETag>${escapeXml(obj.httpEtag)}</ETag><Size>${obj.size}</Size></Contents>`)
      .join("");
    const nextToken = listed.truncated && "cursor" in listed && listed.cursor ? `<NextContinuationToken>${escapeXml(listed.cursor)}</NextContinuationToken>` : "";
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${listed.objects.length}</KeyCount><MaxKeys>${limit}</MaxKeys><IsTruncated>${listed.truncated ? "true" : "false"}</IsTruncated>${nextToken}${contents}</ListBucketResult>`;
    return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
  }
  if (!key || !key.startsWith(requiredPrefix) || hasUnsafeKeySegment(key)) {
    return s3XmlError(403, "AccessDenied", "Object key escapes store scope");
  }
  if (request.method === "HEAD") {
    const head = await env.ASSETS.head(key);
    if (!head) return s3XmlError(404, "NoSuchKey", "The specified key does not exist.");
    const headers = new Headers({
      "Content-Length": String(head.size),
      ETag: head.httpEtag,
      "Last-Modified": head.uploaded.toUTCString(),
    });
    for (const [k, v] of Object.entries(head.customMetadata ?? {})) headers.set(`x-amz-meta-${k}`, v);
    return new Response(null, { status: 200, headers });
  }
  if (request.method === "GET") {
    const rangeHeader = request.headers.get("Range");
    if (rangeHeader) {
      const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader.trim());
      if (!m) return s3XmlError(416, "InvalidRange", "Unsupported byte range");
      const start = Number(m[1]), end = Number(m[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return s3XmlError(416, "InvalidRange", "Invalid byte range");
      const obj = await env.ASSETS.get(key, { range: { offset: start, length: end - start + 1 } });
      if (!obj) return s3XmlError(404, "NoSuchKey", "The specified key does not exist.");
      if (start >= obj.size) return s3XmlError(416, "InvalidRange", "Requested range not satisfiable");
      const actualEnd = Math.min(end, obj.size - 1);
      return new Response(obj.body, {
        status: 206,
        headers: {
          "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
          "Content-Length": String(actualEnd - start + 1),
          "Content-Range": `bytes ${start}-${actualEnd}/${obj.size}`,
          ETag: obj.httpEtag,
          "Last-Modified": obj.uploaded.toUTCString(),
        },
      });
    }
    const obj = await env.ASSETS.get(key);
    if (!obj) return s3XmlError(404, "NoSuchKey", "The specified key does not exist.");
    return new Response(obj.body, {
      status: 200,
      headers: {
        "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
        "Content-Length": String(obj.size),
        ETag: obj.httpEtag,
        "Last-Modified": obj.uploaded.toUTCString(),
      },
    });
  }
  if (request.method === "PUT") {
    let bodyBytes: Uint8Array;
    try {
      bodyBytes = await readBoundedBytes(request, { maxBytes: LAYERFS_MAX_OBJECT_BYTES, checkContentLength: "strict" });
    } catch (error) {
      if (error instanceof BodyLimitError && error.kind === "too_large") {
        return s3XmlError(413, "EntityTooLarge", "Object exceeds maximum allowed size");
      }
      return s3XmlError(400, "InvalidRequest", "Failed to read PUT body");
    }
    const computedPayloadHex = toHex(await sha256Bytes(bodyBytes));
    if (!(await timingSafeEqualStr(verified.payloadHash, computedPayloadHex))) {
      return s3XmlError(403, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
    }
    const maxBytes = layerfsMaxBytes(env);
    if (!env.LAYERFS_QUOTA) {
      return s3XmlError(503, "ServiceUnavailable", "LayerFS quota ledger is not configured");
    }
    const quota = env.LAYERFS_QUOTA.getByName(verified.storeKey);
    const quotaStart = performance.now();
    let reservation: Awaited<ReturnType<typeof quota.reservePut>>;
    try {
      reservation = await quota.reservePut({
        storeKey: verified.storeKey,
        objectKey: key,
        newBytes: bodyBytes.byteLength,
        maxBytes,
      });
    } catch {
      return withStorageTelemetry(
        s3XmlError(503, "ServiceUnavailable", "LayerFS quota ledger unavailable"),
        { metrics: emptyStorageOpMetrics(), quotaMs: performance.now() - quotaStart },
      );
    }
    if (!reservation.ok) {
      const status = reservation.kind === "quota_exceeded" ? 507 : 503;
      return withStorageTelemetry(
        s3XmlError(status, reservation.code, reservation.message),
        { status: reservation.status, metrics: reservation.opMetrics, quotaMs: performance.now() - quotaStart },
      );
    }

    const opMetrics = { ...reservation.opMetrics };
    const customMetadata: Record<string, string> = {};
    for (const [k, v] of request.headers.entries()) {
      if (k.toLowerCase().startsWith("x-amz-meta-")) customMetadata[k.slice("x-amz-meta-".length)] = v;
    }

    const putStart = performance.now();
    let put: R2Object;
    try {
      put = await env.ASSETS.put(key, bodyBytes, {
        httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
        customMetadata,
      });
    } catch {
      const putMs = Math.round(Math.max(0, performance.now() - putStart));
      opMetrics.putRequests += 1;
      opMetrics.putMs += putMs;
      let status: LayerfsLedgerStatus = "reconcile_required";
      try {
        const settled = await quota.settlePutAfterError({
          storeKey: verified.storeKey,
          leaseId: reservation.leaseId,
          generation: reservation.generation,
          putMs,
        });
        opMetrics.headRequests += settled.headRequests;
        opMetrics.headMs += settled.headMs;
        status = settled.status;
      } catch {
        // Leave lease reserved; TTL expiry promotes it to unknown and forces reconciliation before relaxing quota.
      }
      return withStorageTelemetry(
        s3XmlError(503, "ServiceUnavailable", "Failed to write LayerFS object to storage"),
        { status, metrics: opMetrics, quotaMs: performance.now() - quotaStart },
      );
    }

    const putMs = Math.round(Math.max(0, performance.now() - putStart));
    opMetrics.putRequests += 1;
    opMetrics.putMs += putMs;
    let finalStatus: LayerfsLedgerStatus = reservation.status;
    try {
      const committed = await retryOnce(() =>
        quota.commitPut({
          storeKey: verified.storeKey,
          leaseId: reservation.leaseId,
          generation: reservation.generation,
          putMs,
        }),
      );
      finalStatus = committed.status;
    } catch {
      // Reservation remains conservatively held in LayerfsQuotaDO until alarm/reconcile settles it.
    }
    return withStorageTelemetry(
      new Response(null, { status: 200, headers: { ETag: put.httpEtag } }),
      { status: finalStatus, metrics: opMetrics, quotaMs: performance.now() - quotaStart },
    );
  }
  if (request.method === "DELETE") {
    if (!env.LAYERFS_QUOTA) {
      return s3XmlError(503, "ServiceUnavailable", "LayerFS quota ledger is not configured");
    }
    const quota = env.LAYERFS_QUOTA.getByName(verified.storeKey);
    const quotaStart = performance.now();
    let delBegin: Awaited<ReturnType<typeof quota.beginDelete>>;
    try {
      delBegin = await quota.beginDelete({ storeKey: verified.storeKey, objectKey: key });
    } catch {
      return withStorageTelemetry(
        s3XmlError(503, "ServiceUnavailable", "LayerFS quota ledger unavailable"),
        { metrics: emptyStorageOpMetrics(), quotaMs: performance.now() - quotaStart },
      );
    }
    if (!delBegin.ok) {
      return withStorageTelemetry(
        s3XmlError(503, delBegin.code, delBegin.message),
        { status: delBegin.status, metrics: delBegin.opMetrics, quotaMs: performance.now() - quotaStart },
      );
    }
    const opMetrics = { ...delBegin.opMetrics };
    const delStart = performance.now();
    try {
      await env.ASSETS.delete(key);
    } catch {
      const deleteMs = Math.round(Math.max(0, performance.now() - delStart));
      opMetrics.deleteRequests += 1;
      opMetrics.deleteMs += deleteMs;
      await quota.releaseDelete({
        storeKey: verified.storeKey,
        leaseId: delBegin.leaseId,
        generation: delBegin.generation,
        deleteMs,
      }).catch(() => {});
      return withStorageTelemetry(
        s3XmlError(503, "ServiceUnavailable", "Failed to delete LayerFS object from storage"),
        { status: delBegin.status, metrics: opMetrics, quotaMs: performance.now() - quotaStart },
      );
    }
    const deleteMs = Math.round(Math.max(0, performance.now() - delStart));
    opMetrics.deleteRequests += 1;
    opMetrics.deleteMs += deleteMs;
    let finalStatus: LayerfsLedgerStatus = delBegin.status;
    try {
      const committed = await retryOnce(() =>
        quota.commitDelete({
          storeKey: verified.storeKey,
          leaseId: delBegin.leaseId,
          generation: delBegin.generation,
          deleteMs,
        }),
      );
      finalStatus = committed.status;
    } catch {
      // Lease expiry will force reconcile.
    }
    return withStorageTelemetry(
      new Response(null, { status: 204 }),
      { status: finalStatus, metrics: opMetrics, quotaMs: performance.now() - quotaStart },
    );
  }
  return s3XmlError(405, "MethodNotAllowed", `Unsupported method: ${request.method}`);
}

export async function handleLayerfsGateway(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/_internal/layerfs/")) return null;
  const storeMatch = /^\/_internal\/layerfs\/stores\/([^/]+)(\/v1\/.*)$/.exec(url.pathname);
  if (storeMatch) {
    const storeKey = safeDecodeURIComponent(storeMatch[1]!);
    if (storeKey === null) return storeJsonError(400, "invalid_input", "malformed percent-encoding in storeKey");
    return handleStoreProxy(request, url, env, storeKey, storeMatch[2]!);
  }
  if (url.pathname.startsWith("/_internal/layerfs/r2/")) {
    return handleR2Proxy(request, url, env);
  }
  return storeJsonError(404, "not_found", "unknown LayerFS gateway route");
}
