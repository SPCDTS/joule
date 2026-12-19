import { timingSafeEqual } from "node:crypto";
import type { Env } from "../env";
import { BodyLimitError, readBoundedBytes, readBoundedJson } from "../shared/http-body";
import {
  LAYERFS_BRANCH_ID_RE,
  LAYERFS_BRANCH_NAME_RE,
  LAYERFS_INODE_SCOPE_RE,
  LAYERFS_STACK_ID_RE,
} from "./layerfs-identity";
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
  LAYERFS_STORE_KEY_PATTERN,
  layerfsR2Prefix,
  layerfsStoreKey,
  scanLayerfsUsage,
  type LayerfsUsage,
};

export const LAYERFS_BUCKET_NAME = "joule-layerfs";
export const LAYERFS_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
export const LAYERFS_MAX_OBJECT_BYTES = 64 * 1024 * 1024;
export const LAYERFS_MAX_STORE_BODY_BYTES = 32 * 1024 * 1024;
export const LAYERFS_MAX_SYNC_RESPONSE_BYTES = 8 * 1024 * 1024;
export const LAYERFS_UPSTREAM_TIMEOUT_MS = 30_000;
export const LAYERFS_CREDENTIAL_TTL_MS = 2 * 3600_000;
const LAYERFS_TEARDOWN_GRACE_MS = 30 * 60_000;

const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const STORE_TOKEN_PREFIX = "lfs1";
const SCOPED_TOKEN_PREFIX = "lfs2";

export type LayerfsAccessRole = "admin" | "branch_rw" | "ro";
export type LayerfsCredentialScope =
  | { role?: "admin" }
  | { role: "ro"; stackId?: string; branchId?: string; branch?: string; scopeId?: string }
  | { role: "branch_rw"; branchId: string; stackId?: string; branch?: string; scopeId?: string };

export type LayerfsTokenClaims =
  | { storeKey: string; expSec: number; role: "admin" }
  | { storeKey: string; expSec: number; role: "ro"; stackId?: string; branchId?: string; branch?: string; scopeId?: string }
  | { storeKey: string; expSec: number; role: "branch_rw"; branchId: string; stackId?: string; branch?: string; scopeId?: string };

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

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(raw: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try { return new Uint8Array(Buffer.from(raw, "base64url")); } catch { return null; }
}

const roleTagFor = (role: LayerfsAccessRole): "adm" | "rw" | "ro" =>
  role === "branch_rw" ? "rw" : role === "ro" ? "ro" : "adm";

const roleFromTag = (tag: string): LayerfsAccessRole | null =>
  tag === "adm" ? "admin" : tag === "rw" ? "branch_rw" : tag === "ro" ? "ro" : null;

async function deriveStoreTokenSig(signingKey: string, storeKey: string, expSec: number): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-store:${storeKey}:${expSec}`));
}

async function deriveScopedStoreTokenSig(signingKey: string, payloadB64: string): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-store-v2:${payloadB64}`));
}

async function deriveR2SecretKey(signingKey: string, storeKey: string, expSec: number): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-r2:${storeKey}:${expSec}`));
}

async function deriveScopedR2SecretKey(signingKey: string, roleTag: "adm" | "rw" | "ro", storeKey: string, expSec: number): Promise<string> {
  return toHex(await hmacSha256(signingKey, `layerfs-r2-v2:${roleTag}:${storeKey}:${expSec}`));
}

function normalizeScope(scope?: LayerfsCredentialScope):
  | { role: "admin" }
  | { role: "ro"; stackId?: string; branchId?: string; branch?: string; scopeId?: string }
  | { role: "branch_rw"; branchId: string; stackId?: string; branch?: string; scopeId?: string } {
  if (!scope || (scope.role !== "ro" && scope.role !== "branch_rw")) return { role: "admin" };
  if (scope.stackId !== undefined && !LAYERFS_STACK_ID_RE.test(scope.stackId)) throw new Error("invalid_request");
  if (scope.branch !== undefined && !LAYERFS_BRANCH_NAME_RE.test(scope.branch)) throw new Error("invalid_request");
  if (scope.scopeId !== undefined && !LAYERFS_INODE_SCOPE_RE.test(scope.scopeId)) throw new Error("invalid_request");
  if (scope.role === "ro") {
    if (scope.branchId !== undefined && !LAYERFS_BRANCH_ID_RE.test(scope.branchId)) throw new Error("invalid_request");
    return {
      role: "ro",
      ...(scope.stackId ? { stackId: scope.stackId.toLowerCase() } : {}),
      ...(scope.branchId ? { branchId: scope.branchId.toLowerCase() } : {}),
      ...(scope.branch ? { branch: scope.branch } : {}),
      ...(scope.scopeId ? { scopeId: scope.scopeId.toLowerCase() } : {}),
    };
  }
  if (!LAYERFS_BRANCH_ID_RE.test(scope.branchId)) throw new Error("invalid_request");
  return {
    role: "branch_rw",
    branchId: scope.branchId.toLowerCase(),
    ...(scope.stackId ? { stackId: scope.stackId.toLowerCase() } : {}),
    ...(scope.branch ? { branch: scope.branch } : {}),
    ...(scope.scopeId ? { scopeId: scope.scopeId.toLowerCase() } : {}),
  };
}

export async function mintLayerfsCredentials(input: {
  signingKey: string;
  storeKey: string;
  origin: string;
  nowMs?: number;
  ttlMs?: number;
  scope?: LayerfsCredentialScope;
}): Promise<LayerfsCredentials> {
  if (!LAYERFS_STORE_KEY_PATTERN.test(input.storeKey) || !input.signingKey.trim()) {
    throw new Error("invalid_request");
  }
  const scope = normalizeScope(input.scope);
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = Math.max(60_000, input.ttlMs ?? LAYERFS_CREDENTIAL_TTL_MS);
  const expSec = Math.floor((nowMs + ttlMs) / 1000);
  const baseOrigin = input.origin.replace(/\/+$/, "");

  if (scope.role === "admin") {
    const [storeSig, r2SecretKey] = await Promise.all([
      deriveStoreTokenSig(input.signingKey, input.storeKey, expSec),
      deriveR2SecretKey(input.signingKey, input.storeKey, expSec),
    ]);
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

  const roleTag = roleTagFor(scope.role);
  const payload = {
    k: input.storeKey,
    e: expSec,
    r: scope.role,
    ...(scope.branchId ? { b: scope.branchId } : {}),
    ...(scope.stackId ? { s: scope.stackId } : {}),
    ...(scope.branch ? { n: scope.branch } : {}),
    ...(scope.scopeId ? { c: scope.scopeId } : {}),
  };
  const payloadB64 = toBase64Url(TEXT_ENCODER.encode(JSON.stringify(payload)));
  const [storeSig, r2SecretKey] = await Promise.all([
    deriveScopedStoreTokenSig(input.signingKey, payloadB64),
    deriveScopedR2SecretKey(input.signingKey, roleTag, input.storeKey, expSec),
  ]);
  return {
    storeKey: input.storeKey,
    r2Prefix: layerfsR2Prefix(input.storeKey),
    r2Bucket: LAYERFS_BUCKET_NAME,
    storeBaseUrl: `${baseOrigin}/_internal/layerfs`,
    r2Endpoint: `${baseOrigin}/_internal/layerfs/r2`,
    storeToken: `${SCOPED_TOKEN_PREFIX}.${payloadB64}.${storeSig}`,
    r2AccessKey: `${SCOPED_TOKEN_PREFIX}_${roleTag}_${input.storeKey}_${expSec}`,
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
  signingKey: string,
): Promise<LayerfsTokenClaims | null> {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const parts = match[1]!.split(".");
  if (parts.length === 4 && parts[0] === STORE_TOKEN_PREFIX) {
    const [, tokenStoreKey, expRaw, sigHex] = parts as [string, string, string, string];
    if (!LAYERFS_STORE_KEY_PATTERN.test(tokenStoreKey) || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sigHex)) return null;
    const expSec = Number.parseInt(expRaw, 10);
    if (!Number.isSafeInteger(expSec) || String(expSec) !== expRaw) return null;
    const expectedSig = await deriveStoreTokenSig(signingKey, tokenStoreKey, expSec);
    return (await timingSafeEqualStr(sigHex.toLowerCase(), expectedSig))
      ? { storeKey: tokenStoreKey, expSec, role: "admin" }
      : null;
  }
  if (parts.length === 3 && parts[0] === SCOPED_TOKEN_PREFIX) {
    const [, payloadB64, sigHex] = parts as [string, string, string];
    if (!/^[0-9a-f]{64}$/i.test(sigHex)) return null;
    const expectedSig = await deriveScopedStoreTokenSig(signingKey, payloadB64);
    if (!(await timingSafeEqualStr(sigHex.toLowerCase(), expectedSig))) return null;
    const rawBytes = fromBase64Url(payloadB64);
    if (!rawBytes || toBase64Url(rawBytes) !== payloadB64) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(TEXT_DECODER.decode(rawBytes)); } catch { return null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const tokenStoreKey = rec.k, expSec = rec.e, role = rec.r, branchId = rec.b, stackId = rec.s, branch = rec.n, scopeId = rec.c;
    if (typeof tokenStoreKey !== "string" || !LAYERFS_STORE_KEY_PATTERN.test(tokenStoreKey)) return null;
    if (typeof expSec !== "number" || !Number.isSafeInteger(expSec) || expSec < 0) return null;
    if (stackId !== undefined && (typeof stackId !== "string" || !LAYERFS_STACK_ID_RE.test(stackId))) return null;
    if (branch !== undefined && (typeof branch !== "string" || !LAYERFS_BRANCH_NAME_RE.test(branch))) return null;
    if (scopeId !== undefined && (typeof scopeId !== "string" || !LAYERFS_INODE_SCOPE_RE.test(scopeId))) return null;
    if (branchId !== undefined && (typeof branchId !== "string" || !LAYERFS_BRANCH_ID_RE.test(branchId))) return null;
    if (role === "admin") return { storeKey: tokenStoreKey, expSec, role: "admin" };
    if (role === "ro") {
      return {
        storeKey: tokenStoreKey, expSec, role: "ro",
        ...(typeof stackId === "string" ? { stackId: stackId.toLowerCase() } : {}),
        ...(typeof branchId === "string" ? { branchId: branchId.toLowerCase() } : {}),
        ...(typeof branch === "string" ? { branch } : {}),
        ...(typeof scopeId === "string" ? { scopeId: scopeId.toLowerCase() } : {}),
      };
    }
    if (role === "branch_rw" && typeof branchId === "string") {
      return {
        storeKey: tokenStoreKey, expSec, role: "branch_rw", branchId: branchId.toLowerCase(),
        ...(typeof stackId === "string" ? { stackId: stackId.toLowerCase() } : {}),
        ...(typeof branch === "string" ? { branch } : {}),
        ...(typeof scopeId === "string" ? { scopeId: scopeId.toLowerCase() } : {}),
      };
    }
    return null;
  }
  return null;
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
): Promise<{ storeKey: string; payloadHash: string; role: LayerfsAccessRole } | null> {
  const auth = request.headers.get("Authorization");
  if (!auth) return null;
  const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-fA-F]{64})$/.exec(auth.trim());
  if (!m) return null;
  const reqKey = m[1]!, date = m[2]!, region = m[3]!, signedHeadersRaw = m[4]!, providedSigHex = m[5]!;
  let storeKey: string;
  let expRaw: string;
  let role: LayerfsAccessRole;
  let secretKeyPromise: Promise<string>;
  const v1Match = /^lfs1_([0-9a-f]{32})_(\d+)$/.exec(reqKey);
  const v2Match = /^lfs2_(adm|rw|ro)_([0-9a-f]{32})_(\d+)$/.exec(reqKey);
  if (v1Match) {
    storeKey = v1Match[1]!; expRaw = v1Match[2]!; role = "admin";
    secretKeyPromise = deriveR2SecretKey(signingKey, storeKey, Number.parseInt(expRaw, 10));
  } else if (v2Match) {
    const parsedRole = roleFromTag(v2Match[1]!);
    if (!parsedRole) return null;
    role = parsedRole; storeKey = v2Match[2]!; expRaw = v2Match[3]!;
    secretKeyPromise = deriveScopedR2SecretKey(signingKey, v2Match[1]! as "adm" | "rw" | "ro", storeKey, Number.parseInt(expRaw, 10));
  } else {
    return null;
  }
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

  const secretKey = await secretKeyPromise;
  const kDate = await hmacSha256(TEXT_ENCODER.encode(`AWS4${secretKey}`), date);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const expectedSig = await hmacSha256(kSigning, stringToSign);
  const providedSig = fromHex(providedSigHex);
  if (!providedSig || providedSig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(providedSig, expectedSig)) return null;
  return { storeKey, payloadHash: payloadHash.toLowerCase(), role };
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

const RO_ALLOWED_STORE_ROUTES = new Set(["GET /v1/health", "POST /v1/open", "GET /v1/sync", "GET /v1/snapshot", "GET /v1/commit/by-attempt", "POST /v1/history/op", "POST /v1/lease/heartbeat"]);
const BRANCH_RW_ALLOWED_STORE_ROUTES = new Set([
  "GET /v1/health", "POST /v1/open", "GET /v1/sync", "GET /v1/snapshot", "GET /v1/commit/by-attempt",
  "POST /v1/reserve", "POST /v1/lane/hold", "POST /v1/lane/pass", "POST /v1/publish",
  "POST /v1/commit/fused", "POST /v1/history/op", "POST /v1/lease/heartbeat",
]);
const BRANCH_RW_METADATA_OPS = new Set(["reserve_inodes", "record_bindings", "record_overflow_bindings", "record_file_digests"]);
const BRANCH_RW_MUTATION_OPS = new Set(["commit_branch", "merge_into_branch"]);
const SCOPED_MOUNT_GC_OPS = new Set(["gc_register_mount", "gc_release", "gc_mark_uncertain"]);
const GC_OP_ID_RE = /^[0-9a-f]{32}$/i;
const INODE_SCOPE_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
export const LAYERFS_RO_RESERVE_INODES_MAX_COUNT = 4096;
export const LAYERFS_RO_RESERVE_INODES_MAX_OPS = 16;
export const LAYERFS_RO_RESERVE_INODES_MAX_SERIALS = 32_768;
const LAYERFS_RO_TOKEN_TRACK_LIMIT = 1024;
const LAYERFS_RO_MAX_REGISTERED_LEASES_PER_TOKEN = 16;

const roInodeReserveUsage = new Map<string, { ops: number; serials: number; expSec: number }>();
const roRegisteredLeases = new Map<string, { leases: Set<string>; expSec: number }>();
const proxyKeyLocks = new Map<string, Promise<void>>();

async function withProxyKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = proxyKeyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => mine, () => mine);
  proxyKeyLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (proxyKeyLocks.get(key) === tail) {
      proxyKeyLocks.delete(key);
    }
  }
}

function canonicalizeBearerToken(authHeader: string | null): string | undefined {
  const bearerMatch = /^Bearer\s+(.+)$/i.exec((authHeader ?? "").trim());
  const raw = bearerMatch?.[1]?.trim();
  if (!raw) return undefined;
  const parts = raw.split(".");
  if (parts.length === 4 && parts[0] === STORE_TOKEN_PREFIX) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3]!.toLowerCase()}`;
  }
  if (parts.length === 3 && parts[0] === SCOPED_TOKEN_PREFIX) {
    return `${parts[0]}.${parts[1]}.${parts[2]!.toLowerCase()}`;
  }
  return raw;
}

function pruneExpiredRoTracking(nowSec: number): void {
  for (const [k, entry] of roInodeReserveUsage.entries()) {
    if (entry.expSec <= nowSec) roInodeReserveUsage.delete(k);
  }
  for (const [k, entry] of roRegisteredLeases.entries()) {
    if (entry.expSec <= nowSec) roRegisteredLeases.delete(k);
  }
}

function consumeRoReserveInodeBudget(
  tokenDigestKey: string,
  expSec: number,
  count: number,
): { status: 403 | 429; code: string; message: string } | null {
  const nowSec = Math.floor(Date.now() / 1000);
  pruneExpiredRoTracking(nowSec);
  if (!roInodeReserveUsage.has(tokenDigestKey) && roInodeReserveUsage.size >= LAYERFS_RO_TOKEN_TRACK_LIMIT) {
    return {
      status: 429,
      code: "rate_limited",
      message: "Read-only LayerFS token reserve_inodes tracking capacity reached",
    };
  }
  const prev = roInodeReserveUsage.get(tokenDigestKey);
  const current = prev && prev.expSec > nowSec ? prev : { ops: 0, serials: 0, expSec };
  if (current.ops + 1 > LAYERFS_RO_RESERVE_INODES_MAX_OPS) {
    return {
      status: 403,
      code: "readonly_token",
      message: `Read-only LayerFS token reserve_inodes call budget (${LAYERFS_RO_RESERVE_INODES_MAX_OPS}) exhausted`,
    };
  }
  if (current.serials + count > LAYERFS_RO_RESERVE_INODES_MAX_SERIALS) {
    return {
      status: 403,
      code: "readonly_token",
      message: `Read-only LayerFS token reserve_inodes serial budget (${LAYERFS_RO_RESERVE_INODES_MAX_SERIALS}) exhausted`,
    };
  }
  roInodeReserveUsage.set(tokenDigestKey, {
    ops: current.ops + 1,
    serials: current.serials + count,
    expSec: Math.max(current.expSec, expSec),
  });
  return null;
}

type PendingRoLeaseMutation = {
  action: "register" | "release";
  tokenDigestKey: string;
  leaseId: string;
  expSec: number;
};

function authorizeRoLeaseHeartbeat(
  claims: Extract<LayerfsTokenClaims, { role: "ro" }>,
  parsed: Record<string, unknown>,
  tokenDigestKey: string | undefined,
): StoreAuthResult {
  const leaseId = typeof parsed.lease_id === "string" ? parsed.lease_id.trim() : "";
  if (!leaseId || leaseId !== parsed.lease_id || leaseId.length > 256) {
    return { error: storeJsonError(400, "invalid_input", "lease/heartbeat requires a valid lease_id") };
  }
  if (!tokenDigestKey) {
    return { error: storeJsonError(401, "token_invalid", "Invalid LayerFS store token") };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  pruneExpiredRoTracking(nowSec);
  if (parsed.release === true) {
    const entry = roRegisteredLeases.get(tokenDigestKey);
    if (!entry || entry.expSec <= nowSec || !entry.leases.has(leaseId)) {
      return { error: storeJsonError(403, "readonly_token", "Read-only LayerFS token can only release leases it registered") };
    }
    return {
      roLeaseMutation: {
        action: "release",
        tokenDigestKey,
        leaseId,
        expSec: claims.expSec,
      },
    };
  }
  const machine = typeof parsed.machine === "string" ? parsed.machine.trim() : "";
  const holder = typeof parsed.holder === "string" ? parsed.holder.trim() : "";
  if (!machine || machine.length > 256 || !holder || holder.length > 256) {
    return { error: storeJsonError(400, "invalid_input", "lease/heartbeat requires non-empty machine and holder") };
  }
  if (!roRegisteredLeases.has(tokenDigestKey) && roRegisteredLeases.size >= LAYERFS_RO_TOKEN_TRACK_LIMIT) {
    return { error: storeJsonError(429, "rate_limited", "Read-only LayerFS lease tracking capacity reached") };
  }
  const entry = roRegisteredLeases.get(tokenDigestKey);
  if (entry && entry.expSec > nowSec && !entry.leases.has(leaseId) && entry.leases.size >= LAYERFS_RO_MAX_REGISTERED_LEASES_PER_TOKEN) {
    return { error: storeJsonError(403, "readonly_token", "Read-only LayerFS token registered lease limit exceeded") };
  }
  return {
    roLeaseMutation: {
      action: "register",
      tokenDigestKey,
      leaseId,
      expSec: claims.expSec,
    },
  };
}

function applyRoLeaseMutationAfterUpstreamOk(mutation: PendingRoLeaseMutation): void {
  const nowSec = Math.floor(Date.now() / 1000);
  pruneExpiredRoTracking(nowSec);
  if (mutation.action === "release") {
    const entry = roRegisteredLeases.get(mutation.tokenDigestKey);
    if (!entry) return;
    entry.leases.delete(mutation.leaseId);
    if (entry.leases.size === 0 || entry.expSec <= nowSec) {
      roRegisteredLeases.delete(mutation.tokenDigestKey);
    }
    return;
  }
  let entry = roRegisteredLeases.get(mutation.tokenDigestKey);
  if (!entry || entry.expSec <= nowSec) {
    if (!roRegisteredLeases.has(mutation.tokenDigestKey) && roRegisteredLeases.size >= LAYERFS_RO_TOKEN_TRACK_LIMIT) {
      return;
    }
    entry = { leases: new Set<string>(), expSec: mutation.expSec };
    roRegisteredLeases.set(mutation.tokenDigestKey, entry);
  }
  if (!entry.leases.has(mutation.leaseId) && entry.leases.size >= LAYERFS_RO_MAX_REGISTERED_LEASES_PER_TOKEN) {
    return;
  }
  entry.leases.add(mutation.leaseId);
  entry.expSec = Math.max(entry.expSec, mutation.expSec);
}

function parseJsonBodyRecord(body: Uint8Array | undefined): Record<string, unknown> | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(TEXT_DECODER.decode(body));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

type ScopedClaims = Extract<LayerfsTokenClaims, { role: "ro" | "branch_rw" }>;
type RegisterMountVerification = {
  opId: string;
  kind: "mount";
  scopeKind: "branch";
  scopeId: string;
  stackId: string | null;
  branch: string | null;
  intentBranch: string | null;
  project: string | null;
  workspace: string | null;
  sandbox: string | null;
  machine: string | null;
  ownerRuntime: string | null;
  ownerBoot: string | null;
  machineIncarnation: string | null;
  sandboxGeneration: string | null;
};
type StoreAuthResult =
  | { error: Response }
  | { verifyMountOpId?: string; verifyRegisterMount?: RegisterMountVerification; roLeaseMutation?: PendingRoLeaseMutation };

function authorizeRoReserveInodes(
  claims: Extract<LayerfsTokenClaims, { role: "ro" }>,
  parsed: Record<string, unknown>,
  tokenDigestKey?: string,
): StoreAuthResult {
  if (!claims.branchId || !claims.scopeId) {
    return {
      error: storeJsonError(
        403,
        "readonly_token",
        "Read-only LayerFS token without branchId and project scopeId cannot reserve inodes",
      ),
    };
  }
  if (typeof parsed.scope !== "string" || !INODE_SCOPE_LOWER_HEX_RE.test(parsed.scope)) {
    return { error: storeJsonError(400, "invalid_input", "reserve_inodes requires a 64-character lowercase hex scope") };
  }
  if (parsed.scope !== claims.scopeId) {
    return {
      error: storeJsonError(
        403,
        "readonly_token",
        "Read-only LayerFS token reserve_inodes scope does not match assigned project scope",
      ),
    };
  }
  if (typeof parsed.count !== "number" || !Number.isSafeInteger(parsed.count) || parsed.count < 1) {
    return { error: storeJsonError(400, "invalid_input", "reserve_inodes count must be a positive integer") };
  }
  if (parsed.count > LAYERFS_RO_RESERVE_INODES_MAX_COUNT) {
    return {
      error: storeJsonError(
        403,
        "readonly_token",
        `Read-only LayerFS token reserve_inodes count ${parsed.count} exceeds limit ${LAYERFS_RO_RESERVE_INODES_MAX_COUNT}`,
      ),
    };
  }
  if (tokenDigestKey) {
    const budgetError = consumeRoReserveInodeBudget(tokenDigestKey, claims.expSec, parsed.count);
    if (budgetError) {
      return { error: storeJsonError(budgetError.status, budgetError.code, budgetError.message) };
    }
  }
  return {};
}

function scopedScopeError(role: ScopedClaims["role"], message: string): Response {
  return storeJsonError(403, role === "ro" ? "readonly_token" : "branch_scope_denied", message);
}

function authorizeScopedMountGcOp(
  claims: ScopedClaims,
  parsed: Record<string, unknown>,
  op: string,
): StoreAuthResult {
  if (!claims.branchId) {
    return { error: scopedScopeError(claims.role, "Scoped token without branchId cannot manage branch mount intents") };
  }
  if (op === "gc_register_mount") {
    const rawIntent = parsed.intent;
    if (!rawIntent || typeof rawIntent !== "object" || Array.isArray(rawIntent)) {
      return { error: storeJsonError(400, "invalid_input", "invalid gc_register_mount intent JSON") };
    }
    const intent = rawIntent as Record<string, unknown>;
    if (typeof intent.op_id !== "string" || !GC_OP_ID_RE.test(intent.op_id)) {
      return { error: storeJsonError(400, "invalid_input", "invalid gc_register_mount intent.op_id") };
    }
    if (
      intent.generation != null
      || (intent.uncertain != null && intent.uncertain !== false && intent.uncertain !== 0)
      || (intent.state !== undefined && (typeof intent.state !== "string" || intent.state.toLowerCase() !== "live"))
    ) {
      return { error: scopedScopeError(claims.role, "Scoped token can only register live mount intents") };
    }
    const scopeId = typeof intent.scope_id === "string" ? intent.scope_id.toLowerCase() : "";
    const projectId = typeof intent.project_id === "string" ? intent.project_id.toLowerCase() : null;
    const reqStack = typeof parsed.stack === "string" ? parsed.stack.toLowerCase() : null;
    const intentBranch = typeof intent.branch === "string" && intent.branch ? intent.branch : null;
    const project = asOptionalString(intent.project);
    const workspace = asOptionalLowerString(intent.workspace);
    const sandbox = asOptionalString(intent.sandbox);
    const machine = asOptionalString(intent.machine);
    const ownerRuntime = asOptionalString(intent.owner_runtime);
    const ownerBoot = asOptionalString(intent.owner_boot);
    const derivedEvidenceTokens = [intent.machine_incarnation, intent.sandbox_generation];
    const hasCallerSuppliedEvidence = intent.evidence != null;
    if (hasCallerSuppliedEvidence || derivedEvidenceTokens.some(v => v != null && (typeof v !== "string" || !v.trim() || v.includes(";")))) {
      return { error: storeJsonError(400, "invalid_input", "invalid gc_register_mount intent.evidence") };
    }
    if (
      intent.kind !== "mount"
      || intent.scope_kind !== "branch"
      || scopeId !== claims.branchId
      || (claims.stackId && ((intent.project_id !== undefined && intent.project_id !== null && projectId !== claims.stackId)
        || (parsed.stack !== undefined && parsed.stack !== null && reqStack !== claims.stackId)))
      || (claims.branch && intentBranch !== claims.branch)
    ) {
      return { error: scopedScopeError(claims.role, "Scoped token can only register mount intent for its assigned branch") };
    }
    if (!workspace || !/^[0-9a-f]{64}$/.test(workspace) || !sandbox?.trim() || !machine?.trim() || !ownerRuntime?.trim() || !ownerBoot?.trim()) {
      return { error: storeJsonError(400, "invalid_input", "gc_register_mount requires workspace, sandbox, machine, owner_runtime, and owner_boot") };
    }
    return {
      verifyRegisterMount: {
        opId: intent.op_id.toLowerCase(),
        kind: "mount",
        scopeKind: "branch",
        scopeId: claims.branchId,
        stackId: claims.stackId ?? projectId ?? reqStack,
        branch: claims.branch ?? null,
        intentBranch,
        project,
        workspace,
        sandbox,
        machine,
        ownerRuntime,
        ownerBoot,
        machineIncarnation: asOptionalString(intent.machine_incarnation),
        sandboxGeneration: asOptionalString(intent.sandbox_generation),
      },
    };
  }
  if (typeof parsed.op_id !== "string" || !GC_OP_ID_RE.test(parsed.op_id)) {
    return { error: storeJsonError(400, "invalid_input", `invalid ${op} op_id`) };
  }
  return { verifyMountOpId: parsed.op_id.toLowerCase() };
}

function authorizeStoreRequest(
  claims: LayerfsTokenClaims,
  method: string,
  v1Path: string,
  body: Uint8Array | undefined,
  tokenDigestKey?: string,
): StoreAuthResult {
  if (claims.role === "admin") return {};
  const routeKey = `${method.toUpperCase()} ${v1Path}`;
  if (claims.role === "ro") {
    if (!RO_ALLOWED_STORE_ROUTES.has(routeKey)) {
      return { error: storeJsonError(403, "readonly_token", "Read-only LayerFS token cannot invoke write or management endpoints") };
    }
    if (routeKey === "POST /v1/lease/heartbeat") {
      const parsed = parseJsonBodyRecord(body);
      if (!parsed) return { error: storeJsonError(400, "invalid_input", "invalid lease heartbeat JSON") };
      return authorizeRoLeaseHeartbeat(claims, parsed, tokenDigestKey);
    }
    if (routeKey === "POST /v1/history/op") {
      const parsed = parseJsonBodyRecord(body);
      if (!parsed || typeof parsed.op !== "string") return { error: storeJsonError(400, "invalid_input", "invalid history/op JSON") };
      if (parsed.op === "reserve_inodes") {
        return authorizeRoReserveInodes(claims, parsed, tokenDigestKey);
      }
      if (SCOPED_MOUNT_GC_OPS.has(parsed.op)) {
        return authorizeScopedMountGcOp(claims, parsed, parsed.op);
      }
      return { error: storeJsonError(403, "readonly_token", `Read-only LayerFS token cannot execute history op ${parsed.op}`) };
    }
    return {};
  }
  if (!BRANCH_RW_ALLOWED_STORE_ROUTES.has(routeKey)) {
    return { error: storeJsonError(403, "branch_scope_denied", `Scoped branch token cannot call ${routeKey}`) };
  }
  if (routeKey === "POST /v1/commit/fused") {
    const parsed = parseJsonBodyRecord(body);
    if (!parsed) return { error: storeJsonError(400, "invalid_input", "invalid fused commit JSON") };
    if (typeof parsed.branch !== "string" || parsed.branch.toLowerCase() !== claims.branchId) {
      return { error: storeJsonError(403, "branch_scope_denied", "Scoped branch token cannot commit to another branch") };
    }
  } else if (routeKey === "POST /v1/history/op") {
    const parsed = parseJsonBodyRecord(body);
    if (!parsed || typeof parsed.op !== "string") return { error: storeJsonError(400, "invalid_input", "invalid history/op JSON") };
    if (BRANCH_RW_METADATA_OPS.has(parsed.op)) return {};
    if (BRANCH_RW_MUTATION_OPS.has(parsed.op)) {
      if (typeof parsed.branch !== "string" || parsed.branch.toLowerCase() !== claims.branchId) {
        return { error: storeJsonError(403, "branch_scope_denied", "Scoped branch token cannot mutate another branch") };
      }
      return {};
    }
    if (parsed.op === "fork") {
      if (
        typeof parsed.branch !== "string" || parsed.branch.toLowerCase() !== claims.branchId
        || (claims.stackId && (typeof parsed.stack !== "string" || parsed.stack.toLowerCase() !== claims.stackId))
        || (claims.branch && parsed.name !== claims.branch)
      ) {
        return { error: storeJsonError(403, "branch_scope_denied", "Scoped branch token can only fork its assigned branch") };
      }
      return {};
    }
    if (SCOPED_MOUNT_GC_OPS.has(parsed.op)) {
      return authorizeScopedMountGcOp(claims, parsed, parsed.op);
    }
    return { error: storeJsonError(403, "branch_scope_denied", `Scoped branch token cannot execute history op ${parsed.op}`) };
  }
  return {};
}

type GcIntentLifecycleStatus = "live" | "uncertain";

export interface LayerfsStoreGcIntentRecord {
  opId: string;
  kind: string | null;
  scopeKind: string | null;
  scopeId: string | null;
  projectId: string | null;
  workspace: string | null;
  sandbox: string | null;
  machine: string | null;
  project: string | null;
  branch: string | null;
  ownerRuntime: string | null;
  ownerBoot: string | null;
  machineIncarnation: string | null;
  sandboxGeneration: string | null;
  evidence: string | null;
  phase: string | null;
  updatedMs: number | null;
  status: GcIntentLifecycleStatus;
}

const MAX_STORE_SYNC_REPLAY_PAGES = 256;
const LAYERFS_MAX_SNAPSHOT_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const LAYERFS_MAX_SNAPSHOT_LINE_BYTES = 1024 * 1024;
const LAYERFS_MAX_ACTIVE_REPLAY_RECORDS = 16_384;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function streamSnapshotNdjson(
  snapRes: Response,
  expectedStoreKey: string,
  validateHeaderIdentity: (meta: { incarnation: number; catalogId: string | null }) => boolean,
  onRow: (table: string, row: Record<string, unknown>) => boolean,
): Promise<{ ok: boolean; snapshotSeq: number | null }> {
  const reader = snapRes.body?.getReader();
  if (!reader) return { ok: false, snapshotSeq: null };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let totalBytes = 0;
  let pending = "";
  let sawHeader = false;
  let sawFooter = false;
  let snapSeq: number | null = null;
  let headerIncarnation: number | null = null;
  let rowCount = 0;

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) return true;
    if (TEXT_ENCODER.encode(line).byteLength > LAYERFS_MAX_SNAPSHOT_LINE_BYTES) return false;
    if (sawFooter) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isPlainRecord(parsed) || typeof parsed.type !== "string") return false;
    if (!sawHeader) {
      if (parsed.type !== "header") return false;
      if (typeof parsed.snapshot_seq !== "number" || !Number.isSafeInteger(parsed.snapshot_seq) || parsed.snapshot_seq < 0) {
        return false;
      }
      if (typeof parsed.incarnation !== "number" || !Number.isSafeInteger(parsed.incarnation) || parsed.incarnation < 0) {
        return false;
      }
      if (parsed.store_key !== undefined && parsed.store_key !== expectedStoreKey) {
        return false;
      }
      const catalogId = typeof parsed.catalog_id === "string" && parsed.catalog_id
        ? parsed.catalog_id
        : (typeof parsed.store_id === "string" && parsed.store_id ? parsed.store_id : null);
      if (parsed.catalog_id !== undefined && catalogId === null) return false;
      if (parsed.store_id !== undefined && catalogId === null) return false;
      if (!validateHeaderIdentity({ incarnation: parsed.incarnation, catalogId })) return false;
      sawHeader = true;
      snapSeq = parsed.snapshot_seq;
      headerIncarnation = parsed.incarnation;
      return true;
    }
    if (parsed.type === "row") {
      if (typeof parsed.table !== "string" || !isPlainRecord(parsed.row)) return false;
      rowCount += 1;
      return onRow(parsed.table, parsed.row);
    }
    if (parsed.type === "footer") {
      if (typeof parsed.snapshot_seq !== "number" || parsed.snapshot_seq !== snapSeq) return false;
      if (typeof parsed.row_count !== "number" || !Number.isInteger(parsed.row_count) || parsed.row_count !== rowCount) {
        return false;
      }
      if (parsed.incarnation !== undefined && parsed.incarnation !== headerIncarnation) return false;
      sawFooter = true;
      return true;
    }
    return false;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > LAYERFS_MAX_SNAPSHOT_DECOMPRESSED_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, snapshotSeq: null };
      }
      let decoded: string;
      try {
        decoded = decoder.decode(value, { stream: true });
      } catch {
        await reader.cancel().catch(() => {});
        return { ok: false, snapshotSeq: null };
      }
      pending += decoded;
      let nlIdx = pending.indexOf("\n");
      while (nlIdx !== -1) {
        const line = pending.slice(0, nlIdx);
        pending = pending.slice(nlIdx + 1);
        if (!processLine(line)) {
          await reader.cancel().catch(() => {});
          return { ok: false, snapshotSeq: null };
        }
        nlIdx = pending.indexOf("\n");
      }
      if (TEXT_ENCODER.encode(pending).byteLength > LAYERFS_MAX_SNAPSHOT_LINE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, snapshotSeq: null };
      }
    }
    try {
      pending += decoder.decode();
    } catch {
      return { ok: false, snapshotSeq: null };
    }
    if (pending.length > 0 && !processLine(pending)) {
      return { ok: false, snapshotSeq: null };
    }
  } catch {
    return { ok: false, snapshotSeq: null };
  }
  if (!sawHeader || !sawFooter || snapSeq === null) {
    return { ok: false, snapshotSeq: null };
  }
  return { ok: true, snapshotSeq: snapSeq };
}

async function replayStoreSnapshotAndSync(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  handlers: {
    signal?: AbortSignal;
    reset: () => void;
    onSnapshotRow: (table: string, row: Record<string, unknown>) => boolean;
    onSyncEntry: (kind: string, payload: Record<string, unknown>, seq: number) => boolean;
  },
): Promise<{ ok: boolean; headSeq: number | null; incarnation: number | null }> {
  const { signal } = handlers;
  const openRes = await layerfsStoreFetch(env, storeKey, "/v1/open", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ discover: true }),
  });
  if (!openRes.ok) return { ok: false, headSeq: null, incarnation: null };
  const openJson = await readBoundedJson(openRes, { maxBytes: LAYERFS_MAX_SYNC_RESPONSE_BYTES }).catch(() => null);
  if (!isPlainRecord(openJson)) return { ok: false, headSeq: null, incarnation: null };
  if (openJson.store_key !== undefined && openJson.store_key !== storeKey) {
    return { ok: false, headSeq: null, incarnation: null };
  }
  const openCatalogId = typeof openJson.catalog_id === "string" && openJson.catalog_id
    ? openJson.catalog_id
    : (typeof openJson.store_id === "string" && openJson.store_id ? openJson.store_id : null);
  if (openJson.catalog_id !== undefined && openCatalogId === null) return { ok: false, headSeq: null, incarnation: null };
  if (openJson.store_id !== undefined && openCatalogId === null) return { ok: false, headSeq: null, incarnation: null };

  const openHeadSeq = typeof openJson.head_seq === "number" && Number.isSafeInteger(openJson.head_seq) && openJson.head_seq >= 0
    ? openJson.head_seq
    : null;
  if (openHeadSeq === null) return { ok: false, headSeq: null, incarnation: null };
  if (
    openJson.compacted_seq !== undefined
    && (typeof openJson.compacted_seq !== "number" || !Number.isInteger(openJson.compacted_seq) || openJson.compacted_seq < 0)
  ) {
    return { ok: false, headSeq: null, incarnation: null };
  }
  const compactedSeq = typeof openJson.compacted_seq === "number" ? openJson.compacted_seq : 0;
  let openIncarnation: number | null = null;
  if (openJson.incarnation !== undefined) {
    if (typeof openJson.incarnation !== "number" || !Number.isSafeInteger(openJson.incarnation) || openJson.incarnation < 0) {
      return { ok: false, headSeq: null, incarnation: null };
    }
    openIncarnation = openJson.incarnation;
  }

  let latestHeadSeq = openHeadSeq;
  let latestIncarnation = openIncarnation;
  let expectedCatalogId = openCatalogId;

  const checkCatalogIdentity = (
    obj: Record<string, unknown>,
    attemptState: { catalogId: string | null },
  ): boolean => {
    if (obj.store_key !== undefined && obj.store_key !== storeKey) return false;
    const cid = typeof obj.catalog_id === "string" && obj.catalog_id
      ? obj.catalog_id
      : (typeof obj.store_id === "string" && obj.store_id ? obj.store_id : null);
    if (obj.catalog_id !== undefined && cid === null) return false;
    if (obj.store_id !== undefined && cid === null) return false;
    if (cid !== null) {
      if (expectedCatalogId !== null && cid !== expectedCatalogId) return false;
      if (attemptState.catalogId !== null && cid !== attemptState.catalogId) return false;
      attemptState.catalogId = cid;
      if (expectedCatalogId === null) expectedCatalogId = cid;
    }
    return true;
  };

  const consumeSyncPage = (
    pageJson: unknown,
    afterSeq: number,
    attemptState: { incarnation: number | null; maxHeadSeq: number; catalogId: string | null },
  ): { kind: "done"; afterSeq: number } | { kind: "more"; afterSeq: number } | { kind: "reset" } | { kind: "failed" } => {
    if (!isPlainRecord(pageJson)) return { kind: "failed" };
    if (typeof pageJson.reset_required !== "boolean") return { kind: "failed" };
    if (typeof pageJson.incarnation !== "number" || !Number.isSafeInteger(pageJson.incarnation) || pageJson.incarnation < 0) {
      return { kind: "failed" };
    }
    if (typeof pageJson.head_seq !== "number" || !Number.isSafeInteger(pageJson.head_seq) || pageJson.head_seq < 0) return { kind: "failed" };
    if (pageJson.reset_required) return { kind: "reset" };
    if (!checkCatalogIdentity(pageJson, attemptState)) return { kind: "failed" };
    if (attemptState.incarnation === null) {
      attemptState.incarnation = pageJson.incarnation;
    } else if (pageJson.incarnation !== attemptState.incarnation) {
      return { kind: "failed" };
    }
    if (typeof pageJson.has_more !== "boolean" || !Array.isArray(pageJson.entries)) return { kind: "failed" };
    if (pageJson.head_seq < attemptState.maxHeadSeq) {
      return { kind: "failed" };
    }
    attemptState.maxHeadSeq = pageJson.head_seq;

    let expectedSeq = afterSeq + 1;
    for (const raw of pageJson.entries) {
      if (!isPlainRecord(raw)) return { kind: "failed" };
      if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq !== expectedSeq) {
        return { kind: "failed" };
      }
      if (typeof raw.kind !== "string" || !raw.kind) return { kind: "failed" };
      const payload = raw.payload === undefined ? {} : (isPlainRecord(raw.payload) ? raw.payload : null);
      if (!payload) return { kind: "failed" };
      if (!handlers.onSyncEntry(raw.kind, payload, raw.seq)) return { kind: "failed" };
      expectedSeq += 1;
    }

    const lastSeq = expectedSeq - 1;
    if (pageJson.has_more) {
      if (lastSeq <= afterSeq) return { kind: "failed" };
      return { kind: "more", afterSeq: lastSeq };
    }
    if (lastSeq !== pageJson.head_seq) {
      return { kind: "failed" };
    }
    return { kind: "done", afterSeq: lastSeq };
  };

  for (let snapshotAttempts = 0; snapshotAttempts < 2; snapshotAttempts++) {
    handlers.reset();
    let afterSeq = 0;
    const isInitialAttempt = snapshotAttempts === 0;
    const attemptState = {
      incarnation: isInitialAttempt ? openIncarnation : null,
      maxHeadSeq: isInitialAttempt ? openHeadSeq : 0,
      catalogId: isInitialAttempt ? openCatalogId : null,
    };
    if (!isInitialAttempt) {
      expectedCatalogId = null;
      latestHeadSeq = 0;
      latestIncarnation = null;
    }
    let useSnapshot = compactedSeq > 0 || snapshotAttempts > 0;

    if (!useSnapshot) {
      const firstPageRes = await layerfsStoreFetch(env, storeKey, "/v1/sync?after_seq=0&limit=512", { signal });
      if (!firstPageRes.ok) {
        useSnapshot = true;
      } else {
        const firstJson = await readBoundedJson(firstPageRes, { maxBytes: LAYERFS_MAX_SYNC_RESPONSE_BYTES }).catch(() => null);
        const step = consumeSyncPage(firstJson, afterSeq, attemptState);
        if (step.kind === "failed") return { ok: false, headSeq: null, incarnation: attemptState.incarnation };
        if (step.kind === "reset") {
          handlers.reset();
          afterSeq = 0;
          latestHeadSeq = 0;
          latestIncarnation = null;
          attemptState.catalogId = null;
          expectedCatalogId = null;
          attemptState.incarnation = null;
          attemptState.maxHeadSeq = 0;
          useSnapshot = true;
        } else if (step.kind === "done") {
          return { ok: true, headSeq: Math.max(latestHeadSeq, attemptState.maxHeadSeq), incarnation: attemptState.incarnation };
        } else {
          latestHeadSeq = Math.max(latestHeadSeq, attemptState.maxHeadSeq);
          latestIncarnation = attemptState.incarnation;
          afterSeq = step.afterSeq;
        }
      }
    }

    if (useSnapshot) {
      const snapRes = await layerfsStoreFetch(env, storeKey, "/v1/snapshot", { signal });
      if (!snapRes.ok) return { ok: false, headSeq: null, incarnation: latestIncarnation };
      const snapParsed = await streamSnapshotNdjson(
        snapRes,
        storeKey,
        ({ incarnation, catalogId }) => {
          if (catalogId !== null) {
            if (expectedCatalogId !== null && catalogId !== expectedCatalogId) return false;
            if (attemptState.catalogId !== null && catalogId !== attemptState.catalogId) return false;
            attemptState.catalogId = catalogId;
            if (expectedCatalogId === null) expectedCatalogId = catalogId;
          }
          if (attemptState.incarnation === null) {
            attemptState.incarnation = incarnation;
            return true;
          }
          return incarnation === attemptState.incarnation;
        },
        handlers.onSnapshotRow,
      );
      if (!snapParsed.ok || snapParsed.snapshotSeq === null) {
        return { ok: false, headSeq: null, incarnation: attemptState.incarnation };
      }
      afterSeq = snapParsed.snapshotSeq;
      attemptState.maxHeadSeq = Math.max(attemptState.maxHeadSeq, afterSeq);
    }

    let resetTriggered = false;
    for (let page = 0; page < MAX_STORE_SYNC_REPLAY_PAGES; page++) {
      const pageRes = await layerfsStoreFetch(env, storeKey, `/v1/sync?after_seq=${afterSeq}&limit=512`, { signal });
      if (!pageRes.ok) return { ok: false, headSeq: null, incarnation: attemptState.incarnation };
      const pageJson = await readBoundedJson(pageRes, { maxBytes: LAYERFS_MAX_SYNC_RESPONSE_BYTES }).catch(() => null);
      const step = consumeSyncPage(pageJson, afterSeq, attemptState);
      if (step.kind === "failed") return { ok: false, headSeq: null, incarnation: attemptState.incarnation };
      if (step.kind === "reset") {
        resetTriggered = true;
        break;
      }
      latestHeadSeq = Math.max(latestHeadSeq, attemptState.maxHeadSeq);
      latestIncarnation = attemptState.incarnation;
      if (step.kind === "done") {
        return { ok: true, headSeq: latestHeadSeq, incarnation: attemptState.incarnation };
      }
      afterSeq = step.afterSeq;
    }
    if (!resetTriggered) return { ok: false, headSeq: null, incarnation: attemptState.incarnation };
  }
  return { ok: false, headSeq: null, incarnation: latestIncarnation };
}

function asOptionalLowerString(v: unknown): string | null {
  return typeof v === "string" && v ? v.toLowerCase() : null;
}

function asOptionalString(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function asOptionalInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

function decodePlaceTokens(
  evidence: string | null,
): { valid: boolean; machineIncarnation: string | null; sandboxGeneration: string | null } {
  if (evidence === null) {
    return { valid: true, machineIncarnation: null, sandboxGeneration: null };
  }
  if (!evidence.startsWith("place:v1;")) {
    return { valid: false, machineIncarnation: null, sandboxGeneration: null };
  }
  const rest = evidence.slice("place:v1;".length);
  if (!rest) {
    return { valid: false, machineIncarnation: null, sandboxGeneration: null };
  }
  let machineIncarnation: string | null = null;
  let sandboxGeneration: string | null = null;
  for (const part of rest.split(";")) {
    if (!part) {
      return { valid: false, machineIncarnation: null, sandboxGeneration: null };
    }
    if (part.startsWith("inc=")) {
      const val = part.slice(4);
      if (!val.trim() || machineIncarnation !== null) {
        return { valid: false, machineIncarnation: null, sandboxGeneration: null };
      }
      machineIncarnation = val;
    } else if (part.startsWith("gen=")) {
      const val = part.slice(4);
      if (!val.trim() || sandboxGeneration !== null) {
        return { valid: false, machineIncarnation: null, sandboxGeneration: null };
      }
      sandboxGeneration = val;
    } else {
      return { valid: false, machineIncarnation: null, sandboxGeneration: null };
    }
  }
  if (machineIncarnation === null && sandboxGeneration === null) {
    return { valid: false, machineIncarnation: null, sandboxGeneration: null };
  }
  return { valid: true, machineIncarnation, sandboxGeneration };
}

function parseGcIntentRecord(
  payload: Record<string, unknown>,
  status: GcIntentLifecycleStatus,
): LayerfsStoreGcIntentRecord | null {
  const opId = asOptionalLowerString(payload.op_id);
  if (!opId || !GC_OP_ID_RE.test(opId)) return null;
  if (payload.evidence !== undefined && payload.evidence !== null && typeof payload.evidence !== "string") {
    return null;
  }
  const evidence = asOptionalString(payload.evidence);
  if (payload.evidence === "") return null;
  const place = decodePlaceTokens(evidence);
  if (!place.valid) return null;
  return {
    opId,
    kind: asOptionalString(payload.kind),
    scopeKind: asOptionalString(payload.scope_kind),
    scopeId: asOptionalLowerString(payload.scope_id),
    projectId: asOptionalLowerString(payload.project_id),
    workspace: asOptionalLowerString(payload.workspace),
    sandbox: asOptionalString(payload.sandbox),
    machine: asOptionalString(payload.machine),
    project: asOptionalString(payload.project),
    branch: asOptionalString(payload.branch),
    ownerRuntime: asOptionalString(payload.owner_runtime),
    ownerBoot: asOptionalString(payload.owner_boot),
    machineIncarnation: place.machineIncarnation,
    sandboxGeneration: place.sandboxGeneration,
    evidence,
    phase: asOptionalString(payload.phase),
    updatedMs: asOptionalInt(payload.updated_ms),
    status,
  };
}

function parseGcStateFlag(raw: Record<string, unknown>): GcIntentLifecycleStatus | "done" | null {
  const rawState = typeof raw.state === "string" ? raw.state.toLowerCase() : null;
  if (rawState === "done") return "done";
  if (rawState !== "live" && rawState !== "uncertain") return null;
  if (raw.uncertain !== undefined && ![0, 1, false, true].includes(raw.uncertain as number | boolean)) return null;
  const uncertain = rawState === "uncertain" || raw.uncertain === 1 || raw.uncertain === true;
  return uncertain ? "uncertain" : "live";
}

function createGcIntentReplayCollector(intents: Map<string, LayerfsStoreGcIntentRecord>) {
  return {
    reset() {
      intents.clear();
    },
    onSnapshotRow(table: string, row: Record<string, unknown>): boolean {
      if (table !== "gc_intent") return true;
      const opId = asOptionalLowerString(row.op_id);
      if (!opId || !GC_OP_ID_RE.test(opId)) return false;
      const status = parseGcStateFlag(row);
      if (!status) return false;
      if (status === "done") {
        intents.delete(opId);
        return true;
      }
      const rec = parseGcIntentRecord(row, status);
      if (!rec) return false;
      if (!intents.has(rec.opId) && intents.size >= LAYERFS_MAX_ACTIVE_REPLAY_RECORDS) return false;
      intents.set(rec.opId, rec);
      return true;
    },
    onSyncEntry(kind: string, payload: Record<string, unknown>): boolean {
      if (kind === "gc_register") {
        const opId = asOptionalLowerString(payload.op_id);
        if (!opId || !GC_OP_ID_RE.test(opId)) return false;
        const status = parseGcStateFlag(payload);
        if (!status) return false;
        if (status === "done") {
          intents.delete(opId);
          return true;
        }
        const rec = parseGcIntentRecord(payload, status);
        if (!rec) return false;
        if (!intents.has(rec.opId) && intents.size >= LAYERFS_MAX_ACTIVE_REPLAY_RECORDS) return false;
        intents.set(rec.opId, rec);
        return true;
      }
      if (kind === "gc_reconcile_machine") {
        if (!Array.isArray(payload.settled)) return false;
        for (const rawOp of payload.settled) {
          if (typeof rawOp !== "string" || !GC_OP_ID_RE.test(rawOp)) return false;
          intents.delete(rawOp.toLowerCase());
        }
        return true;
      }
      if (kind === "gc_mark_uncertain") {
        const opId = asOptionalLowerString(payload.op_id);
        if (!opId || !GC_OP_ID_RE.test(opId)) return false;
        const prev = intents.get(opId);
        const phase = asOptionalString(payload.phase) ?? prev?.phase ?? null;
        const updatedMs = asOptionalInt(payload.updated_ms) ?? prev?.updatedMs ?? null;
        if (!prev && intents.size >= LAYERFS_MAX_ACTIVE_REPLAY_RECORDS) return false;
        intents.set(opId, prev ? { ...prev, phase, updatedMs, status: "uncertain" } : {
          opId,
          kind: null,
          scopeKind: null,
          scopeId: null,
          projectId: null,
          workspace: null,
          sandbox: null,
          machine: null,
          project: null,
          branch: null,
          ownerRuntime: null,
          ownerBoot: null,
          machineIncarnation: null,
          sandboxGeneration: null,
          evidence: null,
          phase,
          updatedMs,
          status: "uncertain",
        });
        return true;
      }
      if (kind === "gc_release" || kind === "gc_release_done") {
        const opId = asOptionalLowerString(payload.op_id);
        if (!opId || !GC_OP_ID_RE.test(opId)) return false;
        intents.delete(opId);
        return true;
      }
      return true;
    },
  };
}

function collectSnapshotStackRow(
  table: string,
  row: Record<string, unknown>,
  stacks: Map<string, StackRecord>,
  retired: Set<string>,
): boolean {
  if (table === "layer_stack" && typeof row.layer_stack_id === "string" && typeof row.name === "string") {
    const id = row.layer_stack_id.toLowerCase();
    if (!LAYERFS_STACK_ID_RE.test(id)) return false;
    const scopeId = typeof row.scope_id === "string" && LAYERFS_INODE_SCOPE_RE.test(row.scope_id)
      ? row.scope_id.toLowerCase()
      : null;
    if (!stacks.has(id) && stacks.size >= LAYERFS_MAX_ACTIVE_REPLAY_RECORDS) return false;
    stacks.set(id, { name: row.name, scopeId });
  } else if (table === "layer_stack_retired" && typeof row.layer_stack_id === "string") {
    retired.add(row.layer_stack_id.toLowerCase());
  }
  return true;
}

export async function inspectLayerfsStoreState(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  filter?: { project?: string; branchId?: string; stackId?: string; signal?: AbortSignal },
): Promise<{
  activeIntents: LayerfsStoreGcIntentRecord[];
  headSeq: number | null;
  incarnation: number | null;
  projectStack: { stackId: string; scopeId: string | null } | null;
} | null> {
  const intents = new Map<string, LayerfsStoreGcIntentRecord>();
  const intentCollector = createGcIntentReplayCollector(intents);
  const stacks = new Map<string, StackRecord>();
  const retired = new Set<string>();
  const replayed = await replayStoreSnapshotAndSync(env, storeKey, {
    signal: filter?.signal,
    reset() {
      intentCollector.reset();
      stacks.clear();
      retired.clear();
    },
    onSnapshotRow(table, row) {
      if (!intentCollector.onSnapshotRow(table, row)) return false;
      return collectSnapshotStackRow(table, row, stacks, retired);
    },
    onSyncEntry(kind, payload) {
      if (!intentCollector.onSyncEntry(kind, payload)) return false;
      return applyStackSyncEvent(kind, payload, stacks, retired);
    },
  });
  if (!replayed.ok) return null;

  let projectStack: { stackId: string; scopeId: string | null } | null = null;
  if (filter?.project) {
    for (const [id, rec] of [...stacks.entries()].reverse()) {
      if (rec.name === filter.project && !retired.has(id)) {
        projectStack = { stackId: id, scopeId: rec.scopeId };
        break;
      }
    }
  }

  const activeIntents: LayerfsStoreGcIntentRecord[] = [];
  const wantBranchId = filter?.branchId?.toLowerCase();
  const wantStackId = filter?.stackId?.toLowerCase() ?? projectStack?.stackId;
  const wantProject = filter?.project;
  for (const rec of intents.values()) {
    if (rec.scopeKind === "store") {
      activeIntents.push(rec);
      continue;
    }
    if (rec.scopeKind === "project") {
      if (wantStackId && rec.scopeId !== null && rec.scopeId !== wantStackId) continue;
      if (!wantStackId && wantProject && rec.project !== null && rec.project !== wantProject) continue;
      activeIntents.push(rec);
      continue;
    }
    if (rec.scopeKind === "branch") {
      if (wantBranchId && rec.scopeId !== null && rec.scopeId !== wantBranchId) continue;
      if (wantStackId && rec.projectId !== null && rec.projectId !== wantStackId) continue;
      if (wantProject && rec.project !== null && rec.project !== wantProject) continue;
      activeIntents.push(rec);
      continue;
    }
    activeIntents.push(rec);
  }
  return {
    activeIntents,
    headSeq: replayed.headSeq,
    incarnation: replayed.incarnation,
    projectStack,
  };
}

export async function inspectLayerfsStoreGcIntents(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  filter?: { project?: string; branchId?: string; stackId?: string },
): Promise<{ activeIntents: LayerfsStoreGcIntentRecord[]; headSeq: number | null; incarnation: number | null } | null> {
  const state = await inspectLayerfsStoreState(env, storeKey, filter);
  if (!state) return null;
  return {
    activeIntents: state.activeIntents,
    headSeq: state.headSeq,
    incarnation: state.incarnation,
  };
}

function isOwnedLiveMountIntent(rec: LayerfsStoreGcIntentRecord | undefined, claims: ScopedClaims): boolean {
  if (!rec || rec.status !== "live") return false;
  if (rec.kind !== "mount" || rec.scopeKind !== "branch" || !claims.branchId) return false;
  if (rec.scopeId !== claims.branchId) return false;
  if (claims.stackId && rec.projectId && rec.projectId !== claims.stackId) return false;
  if (claims.branch && rec.branch !== claims.branch) return false;
  return true;
}

function registerMountConflictWithExisting(
  existing: LayerfsStoreGcIntentRecord | undefined,
  req: RegisterMountVerification,
): boolean {
  if (!existing) return false;
  if (existing.status === "uncertain") return true;
  if (existing.kind !== "mount" || existing.scopeKind !== "branch" || existing.scopeId !== req.scopeId) return true;
  if (existing.projectId !== null && existing.projectId !== req.stackId) return true;
  const expectedBranch = req.intentBranch;
  if (expectedBranch !== null && existing.branch !== expectedBranch) return true;
  if (expectedBranch === null && existing.branch !== null) return true;
  if (existing.project !== req.project) return true;
  if (!existing.workspace || !req.workspace || existing.workspace !== req.workspace) return true;
  if (!existing.sandbox || !req.sandbox || existing.sandbox !== req.sandbox) return true;
  if (!existing.machine || !req.machine || existing.machine !== req.machine) return true;
  if (!existing.ownerRuntime || !req.ownerRuntime || existing.ownerRuntime !== req.ownerRuntime) return true;
  if (!existing.ownerBoot || !req.ownerBoot || existing.ownerBoot !== req.ownerBoot) return true;
  if (existing.machineIncarnation !== req.machineIncarnation) return true;
  if (existing.sandboxGeneration !== req.sandboxGeneration) return true;
  return false;
}

async function replayStoreGcIntentMap(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
): Promise<Map<string, LayerfsStoreGcIntentRecord> | null> {
  const intents = new Map<string, LayerfsStoreGcIntentRecord>();
  const replayed = await replayStoreSnapshotAndSync(env, storeKey, createGcIntentReplayCollector(intents));
  return replayed.ok ? intents : null;
}

async function handleExpiredStoreRequest(request: Request, url: URL, env: Env, claims: LayerfsTokenClaims, v1Path: string): Promise<Response> {
  const expired = () => storeJsonError(401, "token_expired", "Expired LayerFS store token");
  const graceEnd = claims.expSec * 1000 + LAYERFS_TEARDOWN_GRACE_MS;
  if (Date.now() >= graceEnd || request.method !== "POST" || v1Path !== "/v1/history/op" || url.search !== "") return expired();
  const body = await readBoundedJson(request, { maxBytes: LAYERFS_MAX_STORE_BODY_BYTES, checkContentLength: "strict", fatal: true }).catch(() => null);
  if (!isPlainRecord(body) || (body.op !== "gc_release" && body.op !== "gc_mark_uncertain")
    || typeof body.op_id !== "string" || !GC_OP_ID_RE.test(body.op_id)) return expired();
  const opId = body.op_id.toLowerCase();
  const { storeKey } = claims;
  return withProxyKeyLock(`gc:${storeKey}:${opId}`, async () => {
    if (Date.now() >= graceEnd) return expired();
    const intents = await replayStoreGcIntentMap(env, storeKey).catch(() => null);
    if (!intents) return storeJsonError(503, "store_unavailable", "Unable to verify active mount intents before teardown");
    const rec = intents.get(opId);
    const allowed = claims.role === "admin"
      ? rec?.status === "live" && rec.kind === "mount" && rec.scopeKind === "branch"
      : isOwnedLiveMountIntent(rec, claims);
    if (!allowed || Date.now() >= graceEnd) return expired();
    const upstreamRes = await layerfsStoreFetch(env, storeKey, v1Path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!upstreamRes.ok || !upstreamRes.body) return upstreamRes;
    const reply = await readBoundedJson(upstreamRes, { maxBytes: LAYERFS_MAX_SYNC_RESPONSE_BYTES }).catch(() => undefined);
    if (reply === undefined) return storeJsonError(502, "store_unavailable", "Invalid LayerFS teardown response");
    if (isPlainRecord(reply)) delete reply.change_entries;
    const headers = new Headers(upstreamRes.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return Response.json(reply, { status: upstreamRes.status, headers });
  });
}

async function handleStoreProxy(request: Request, url: URL, env: Env, storeKey: string, v1Path: string): Promise<Response> {
  if (!layerfsConfigured(env)) {
    return storeJsonError(503, "layerfs_unconfigured", "LayerFS store binding is not configured");
  }
  const authHeader = request.headers.get("Authorization");
  const claims = await verifyStoreBearerToken(authHeader, env.LAYERFS_SIGNING_KEY!.trim());
  if (!claims) return storeJsonError(401, "token_invalid", "Invalid LayerFS store token");
  if (!(await timingSafeEqualStr(claims.storeKey, storeKey))) return storeJsonError(401, "token_store_mismatch", "LayerFS store token mismatch");
  if (claims.expSec * 1000 <= Date.now()) return handleExpiredStoreRequest(request, url, env, claims, v1Path);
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
  const canonicalToken = canonicalizeBearerToken(authHeader);
  const bearerDigestKey = canonicalToken ? toHex(await sha256Bytes(canonicalToken)) : undefined;

  const forwardUpstream = async () => env.LAYERFS_STORE!.fetch(
    `https://layerfs-store.internal/stores/${encodeURIComponent(storeKey)}${v1Path}${url.search}`,
    { method: request.method, headers: forwardHeaders, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(LAYERFS_UPSTREAM_TIMEOUT_MS) },
  );

  if (claims.role === "ro" && request.method.toUpperCase() === "POST" && v1Path === "/v1/lease/heartbeat") {
    return withProxyKeyLock(`ro:${bearerDigestKey ?? "anon"}`, async () => {
      const authResult = authorizeStoreRequest(claims, request.method, v1Path, body, bearerDigestKey);
      if ("error" in authResult) return authResult.error;
      const upstreamRes = await forwardUpstream();
      if (upstreamRes.ok && authResult.roLeaseMutation) {
        applyRoLeaseMutationAfterUpstreamOk(authResult.roLeaseMutation);
      }
      return upstreamRes;
    });
  }

  const authResult = authorizeStoreRequest(claims, request.method, v1Path, body, bearerDigestKey);
  if ("error" in authResult) return authResult.error;
  if (authResult.verifyMountOpId && claims.role !== "admin") {
    if (!claims.branchId || !GC_OP_ID_RE.test(authResult.verifyMountOpId)) {
      return scopedScopeError(claims.role, "Scoped token cannot release or mark unowned mount intent");
    }
    const opId = authResult.verifyMountOpId;
    return withProxyKeyLock(`gc:${storeKey}:${opId}`, async () => {
      const intents = await replayStoreGcIntentMap(env, storeKey);
      if (!intents || !isOwnedLiveMountIntent(intents.get(opId), claims)) {
        return scopedScopeError(claims.role, "Scoped token cannot release or mark unowned mount intent");
      }
      return forwardUpstream();
    });
  }
  if (authResult.verifyRegisterMount && claims.role !== "admin") {
    const regReq = authResult.verifyRegisterMount;
    return withProxyKeyLock(`gc:${storeKey}:${regReq.opId}`, async () => {
      const intents = await replayStoreGcIntentMap(env, storeKey);
      if (!intents) {
        return storeJsonError(503, "store_unavailable", "Unable to verify active mount intents before registration");
      }
      if (registerMountConflictWithExisting(intents.get(regReq.opId), regReq)) {
        return scopedScopeError(claims.role, "Scoped token cannot overwrite an existing mount intent with mismatched scope or uncertain state");
      }
      return forwardUpstream();
    });
  }
  return forwardUpstream();
}

async function handleR2Proxy(request: Request, url: URL, env: Env, ctx?: ExecutionContext): Promise<Response> {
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
    const recordRead = async (kind: "get" | "range_get", bytes: number) => {
      try {
        const quota = env.LAYERFS_QUOTA?.getByName(verified.storeKey);
        if (!quota) return;
        const pending = quota.recordRead({ storeKey: verified.storeKey, kind, bytes });
        if (ctx) ctx.waitUntil(pending.catch(() => {}));
        else await pending;
      } catch {}
    };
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
      const bytes = actualEnd - start + 1;
      await recordRead("range_get", bytes);
      return new Response(obj.body, {
        status: 206,
        headers: {
          "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
          "Content-Length": String(bytes),
          "Content-Range": `bytes ${start}-${actualEnd}/${obj.size}`,
          ETag: obj.httpEtag,
          "Last-Modified": obj.uploaded.toUTCString(),
        },
      });
    }
    const obj = await env.ASSETS.get(key);
    if (!obj) return s3XmlError(404, "NoSuchKey", "The specified key does not exist.");
    await recordRead("get", obj.size);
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
    if (verified.role === "ro") {
      return s3XmlError(403, "AccessDenied", "Read-only LayerFS credentials cannot write to R2");
    }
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
    if (verified.role === "branch_rw") {
      const relKey = key.slice(requiredPrefix.length);
      const packMatch = /^packs\/([0-9a-f]{64})$/.exec(relKey);
      if (!packMatch) {
        return s3XmlError(403, "AccessDenied", "Scoped branch credentials may only write content-addressed packs");
      }
      if (!(await timingSafeEqualStr(packMatch[1]!, computedPayloadHex))) {
        return s3XmlError(403, "AccessDenied", "Pack key digest does not match uploaded content");
      }
      const existing = await env.ASSETS.head(key);
      if (existing) {
        return withStorageTelemetry(
          new Response(null, { status: 200, headers: { ETag: existing.httpEtag } }),
          { metrics: { ...emptyStorageOpMetrics(), headRequests: 1 }, quotaMs: 0 },
        );
      }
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
    if (verified.role !== "admin") {
      return s3XmlError(403, "AccessDenied", "Scoped LayerFS credentials cannot delete objects from R2");
    }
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

type StackRecord = { name: string; scopeId: string | null };

function applyStackSyncEvent(
  kind: string,
  payload: Record<string, unknown>,
  stacks: Map<string, StackRecord>,
  retired: Set<string>,
): boolean {
  if (kind === "initialize_layerstack") {
    const ls = isPlainRecord(payload.layer_stack) ? payload.layer_stack : null;
    const id = typeof ls?.id === "string" ? ls.id : (typeof ls?.layer_stack_id === "string" ? ls.layer_stack_id : undefined);
    const name = typeof ls?.name === "string" ? ls.name : undefined;
    const rawScope = typeof ls?.scope === "string" ? ls.scope : (typeof ls?.scope_id === "string" ? ls.scope_id : undefined);
    const scopeId = rawScope && LAYERFS_INODE_SCOPE_RE.test(rawScope) ? rawScope.toLowerCase() : null;
    if (id && name && LAYERFS_STACK_ID_RE.test(id)) {
      if (!stacks.has(id.toLowerCase()) && stacks.size >= LAYERFS_MAX_ACTIVE_REPLAY_RECORDS) return false;
      stacks.set(id.toLowerCase(), { name, scopeId });
    }
  } else if (
    kind === "remove_layerstack"
    || kind === "delete_layerstack"
    || kind === "retire_layerstack"
    || kind === "mark_stack_deleted"
  ) {
    const id = typeof payload.layer_stack_id === "string"
      ? payload.layer_stack_id
      : (typeof payload.stack === "string" ? payload.stack : undefined);
    if (id) retired.add(id.toLowerCase());
  }
  return true;
}

export async function resolveLayerfsProjectStack(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  project: string,
): Promise<{ stackId: string; scopeId: string | null } | null> {
  const stacks = new Map<string, StackRecord>();
  const retired = new Set<string>();
  const replayed = await replayStoreSnapshotAndSync(env, storeKey, {
    reset() {
      stacks.clear();
      retired.clear();
    },
    onSnapshotRow(table, row) {
      return collectSnapshotStackRow(table, row, stacks, retired);
    },
    onSyncEntry(kind, payload) {
      return applyStackSyncEvent(kind, payload, stacks, retired);
    },
  });
  if (!replayed.ok) return null;

  for (const [id, rec] of [...stacks.entries()].reverse()) {
    if (rec.name === project && !retired.has(id)) {
      return { stackId: id, scopeId: rec.scopeId };
    }
  }
  return null;
}

export async function resolveLayerfsProjectStackId(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  project: string,
): Promise<string | null> {
  const resolved = await resolveLayerfsProjectStack(env, storeKey, project);
  return resolved?.stackId ?? null;
}

export async function handleLayerfsGateway(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/_internal/layerfs/")) return null;
  const storeMatch = /^\/_internal\/layerfs\/stores\/([^/]+)(\/v1\/.*)$/.exec(url.pathname);
  if (storeMatch) {
    const storeKey = safeDecodeURIComponent(storeMatch[1]!);
    if (storeKey === null) return storeJsonError(400, "invalid_input", "malformed percent-encoding in storeKey");
    return handleStoreProxy(request, url, env, storeKey, storeMatch[2]!);
  }
  if (url.pathname.startsWith("/_internal/layerfs/r2/")) {
    return handleR2Proxy(request, url, env, ctx);
  }
  return storeJsonError(404, "not_found", "unknown LayerFS gateway route");
}
