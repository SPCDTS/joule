import { timingSafeEqual } from "node:crypto";
import type { Env } from "../env";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import {
  LAYERFS_BRANCH_ID_RE,
  LAYERFS_BRANCH_NAME_RE,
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
export const LAYERFS_UPSTREAM_TIMEOUT_MS = 30_000;
export const LAYERFS_CREDENTIAL_TTL_MS = 2 * 3600_000;

const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const STORE_TOKEN_PREFIX = "lfs1";
const SCOPED_TOKEN_PREFIX = "lfs2";

export type LayerfsAccessRole = "admin" | "branch_rw" | "ro";
export type LayerfsCredentialScope =
  | { role?: "admin" }
  | { role: "ro"; stackId?: string; branchId?: string; branch?: string }
  | { role: "branch_rw"; branchId: string; stackId?: string; branch?: string };

export type LayerfsTokenClaims =
  | { storeKey: string; expSec: number; role: "admin" }
  | { storeKey: string; expSec: number; role: "ro"; stackId?: string; branchId?: string; branch?: string }
  | { storeKey: string; expSec: number; role: "branch_rw"; branchId: string; stackId?: string; branch?: string };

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

function normalizeScope(scope?: LayerfsCredentialScope): { role: "admin" } | { role: "ro"; stackId?: string; branchId?: string; branch?: string } | { role: "branch_rw"; branchId: string; stackId?: string; branch?: string } {
  if (!scope || (scope.role !== "ro" && scope.role !== "branch_rw")) return { role: "admin" };
  if (scope.stackId !== undefined && !LAYERFS_STACK_ID_RE.test(scope.stackId)) throw new Error("invalid_request");
  if (scope.branch !== undefined && !LAYERFS_BRANCH_NAME_RE.test(scope.branch)) throw new Error("invalid_request");
  if (scope.role === "ro") {
    if (scope.branchId !== undefined && !LAYERFS_BRANCH_ID_RE.test(scope.branchId)) throw new Error("invalid_request");
    return {
      role: "ro",
      ...(scope.stackId ? { stackId: scope.stackId.toLowerCase() } : {}),
      ...(scope.branchId ? { branchId: scope.branchId.toLowerCase() } : {}),
      ...(scope.branch ? { branch: scope.branch } : {}),
    };
  }
  if (!LAYERFS_BRANCH_ID_RE.test(scope.branchId)) throw new Error("invalid_request");
  return {
    role: "branch_rw",
    branchId: scope.branchId.toLowerCase(),
    ...(scope.stackId ? { stackId: scope.stackId.toLowerCase() } : {}),
    ...(scope.branch ? { branch: scope.branch } : {}),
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
  expectedStoreKey: string,
  signingKey: string,
  nowMs: number,
): Promise<LayerfsTokenClaims | null> {
  if (!authHeader || !LAYERFS_STORE_KEY_PATTERN.test(expectedStoreKey)) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const parts = match[1]!.split(".");
  if (parts.length === 4 && parts[0] === STORE_TOKEN_PREFIX) {
    const [, tokenStoreKey, expRaw, sigHex] = parts as [string, string, string, string];
    if (!LAYERFS_STORE_KEY_PATTERN.test(tokenStoreKey) || !/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sigHex)) return null;
    if (!(await timingSafeEqualStr(tokenStoreKey, expectedStoreKey))) return null;
    const expSec = Number.parseInt(expRaw, 10);
    if (!Number.isSafeInteger(expSec) || expSec * 1000 <= nowMs) return null;
    const expectedSig = await deriveStoreTokenSig(signingKey, expectedStoreKey, expSec);
    return (await timingSafeEqualStr(sigHex.toLowerCase(), expectedSig))
      ? { storeKey: expectedStoreKey, expSec, role: "admin" }
      : null;
  }
  if (parts.length === 3 && parts[0] === SCOPED_TOKEN_PREFIX) {
    const [, payloadB64, sigHex] = parts as [string, string, string];
    if (!/^[0-9a-f]{64}$/i.test(sigHex)) return null;
    const expectedSig = await deriveScopedStoreTokenSig(signingKey, payloadB64);
    if (!(await timingSafeEqualStr(sigHex.toLowerCase(), expectedSig))) return null;
    const rawBytes = fromBase64Url(payloadB64);
    if (!rawBytes) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(TEXT_DECODER.decode(rawBytes)); } catch { return null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const tokenStoreKey = rec.k, expSec = rec.e, role = rec.r, branchId = rec.b, stackId = rec.s, branch = rec.n;
    if (typeof tokenStoreKey !== "string" || !(await timingSafeEqualStr(tokenStoreKey, expectedStoreKey))) return null;
    if (typeof expSec !== "number" || !Number.isSafeInteger(expSec) || expSec * 1000 <= nowMs) return null;
    if (stackId !== undefined && (typeof stackId !== "string" || !LAYERFS_STACK_ID_RE.test(stackId))) return null;
    if (branch !== undefined && (typeof branch !== "string" || !LAYERFS_BRANCH_NAME_RE.test(branch))) return null;
    if (role === "admin") return { storeKey: expectedStoreKey, expSec, role: "admin" };
    if (role === "ro") {
      if (branchId !== undefined && (typeof branchId !== "string" || !LAYERFS_BRANCH_ID_RE.test(branchId))) return null;
      return {
        storeKey: expectedStoreKey, expSec, role: "ro",
        ...(typeof stackId === "string" ? { stackId: stackId.toLowerCase() } : {}),
        ...(typeof branchId === "string" ? { branchId: branchId.toLowerCase() } : {}),
        ...(typeof branch === "string" ? { branch } : {}),
      };
    }
    if (role === "branch_rw" && typeof branchId === "string" && LAYERFS_BRANCH_ID_RE.test(branchId)) {
      return {
        storeKey: expectedStoreKey, expSec, role: "branch_rw", branchId: branchId.toLowerCase(),
        ...(typeof stackId === "string" ? { stackId: stackId.toLowerCase() } : {}),
        ...(typeof branch === "string" ? { branch } : {}),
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
type StoreAuthResult = { error: Response } | { verifyMountOpId?: string };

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
    const scopeId = typeof intent.scope_id === "string" ? intent.scope_id.toLowerCase() : "";
    const projectId = typeof intent.project_id === "string" ? intent.project_id.toLowerCase() : null;
    const reqStack = typeof parsed.stack === "string" ? parsed.stack.toLowerCase() : null;
    if (
      intent.kind !== "mount"
      || intent.scope_kind !== "branch"
      || scopeId !== claims.branchId
      || (claims.stackId && ((intent.project_id !== undefined && intent.project_id !== null && projectId !== claims.stackId)
        || (parsed.stack !== undefined && parsed.stack !== null && reqStack !== claims.stackId)))
      || (claims.branch && intent.branch !== undefined && intent.branch !== null && intent.branch !== claims.branch)
    ) {
      return { error: scopedScopeError(claims.role, "Scoped token can only register mount intent for its assigned branch") };
    }
    return {};
  }
  if (typeof parsed.op_id !== "string" || !GC_OP_ID_RE.test(parsed.op_id)) {
    return { error: storeJsonError(400, "invalid_input", `invalid ${op} op_id`) };
  }
  return { verifyMountOpId: parsed.op_id.toLowerCase() };
}

function authorizeStoreRequest(claims: LayerfsTokenClaims, method: string, v1Path: string, body: Uint8Array | undefined): StoreAuthResult {
  if (claims.role === "admin") return {};
  const routeKey = `${method.toUpperCase()} ${v1Path}`;
  if (claims.role === "ro") {
    if (!RO_ALLOWED_STORE_ROUTES.has(routeKey)) {
      return { error: storeJsonError(403, "readonly_token", "Read-only LayerFS token cannot invoke write or management endpoints") };
    }
    if (routeKey === "POST /v1/lease/heartbeat") {
      const parsed = parseJsonBodyRecord(body);
      if (!parsed) return { error: storeJsonError(400, "invalid_input", "invalid lease heartbeat JSON") };
      if (parsed.release === true) {
        return { error: storeJsonError(403, "readonly_token", "Read-only LayerFS token cannot release leases") };
      }
      return {};
    }
    if (routeKey === "POST /v1/history/op") {
      const parsed = parseJsonBodyRecord(body);
      if (!parsed || typeof parsed.op !== "string") return { error: storeJsonError(400, "invalid_input", "invalid history/op JSON") };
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

type OwnershipVerdict = "owned" | "foreign" | "not_found";

function classifyGcRegisterEntry(rawPayload: unknown, claims: ScopedClaims, opIdHex: string): OwnershipVerdict {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return "not_found";
  const payload = rawPayload as Record<string, unknown>;
  const opId = typeof payload.op_id === "string" ? payload.op_id.toLowerCase() : "";
  if (opId !== opIdHex) return "not_found";
  const scopeId = typeof payload.scope_id === "string" ? payload.scope_id.toLowerCase() : "";
  const branch = typeof payload.branch === "string" ? payload.branch : null;
  if (
    payload.kind !== "mount"
    || payload.scope_kind !== "branch"
    || !claims.branchId
    || scopeId !== claims.branchId
    || (claims.branch && branch !== null && branch !== claims.branch)
  ) {
    return "foreign";
  }
  return "owned";
}

function scanEntriesForMountIntent(
  entries: unknown,
  claims: ScopedClaims,
  opIdHex: string,
): { verdict: OwnershipVerdict; lastSeq: number | null } {
  if (!Array.isArray(entries)) return { verdict: "not_found", lastSeq: null };
  let lastSeq: number | null = null;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as { seq?: unknown; kind?: unknown; payload?: unknown };
    if (typeof entry.seq === "number" && Number.isInteger(entry.seq)) lastSeq = entry.seq;
    if (entry.kind !== "gc_register") continue;
    const verdict = classifyGcRegisterEntry(entry.payload, claims, opIdHex);
    if (verdict !== "not_found") return { verdict, lastSeq };
  }
  return { verdict: "not_found", lastSeq };
}

async function verifyBranchMountIntentOwnership(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  claims: ScopedClaims,
  opIdHex: string,
): Promise<boolean> {
  if (!claims.branchId || !GC_OP_ID_RE.test(opIdHex)) return false;
  const openRes = await layerfsStoreFetch(env, storeKey, "/v1/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ discover: true }),
  });
  if (!openRes.ok) return false;
  const openJson = await openRes.json().catch(() => null) as {
    head_seq?: unknown;
    compacted_seq?: unknown;
  } | null;
  const headSeq = typeof openJson?.head_seq === "number" && Number.isInteger(openJson.head_seq) && openJson.head_seq >= 0
    ? openJson.head_seq
    : null;
  const compactedSeq = typeof openJson?.compacted_seq === "number" && Number.isInteger(openJson.compacted_seq) && openJson.compacted_seq >= 0
    ? openJson.compacted_seq
    : 0;

  // 大多数挂载卸载发生在近期变更窗口内，先查尾部窗口避免全量翻页。
  const tailAfter = headSeq !== null ? Math.max(compactedSeq, headSeq - 512) : 0;
  let needSnapshot = false;
  let scanCursor: number | null = null;
  const tailRes = await layerfsStoreFetch(env, storeKey, `/v1/sync?after_seq=${tailAfter}&limit=512`);
  if (tailRes.ok) {
    const tailJson = await tailRes.json().catch(() => null) as {
      reset_required?: boolean;
      entries?: unknown[];
      has_more?: boolean;
    } | null;
    if (tailJson) {
      if (tailJson.reset_required) {
        needSnapshot = true;
      } else {
        const { verdict, lastSeq } = scanEntriesForMountIntent(tailJson.entries, claims, opIdHex);
        if (verdict === "owned") return true;
        if (verdict === "foreign") return false;
        if (tailAfter === 0) {
          if (!tailJson.has_more || lastSeq === null || lastSeq === 0) return false;
          scanCursor = lastSeq;
        }
      }
    }
  } else if (tailAfter === 0) {
    needSnapshot = true;
  }

  let afterSeq = scanCursor ?? 0;
  if (needSnapshot || tailAfter > 0) {
    const snapRes = await layerfsStoreFetch(env, storeKey, "/v1/snapshot");
    if (snapRes.ok) {
      let snapAfterSeq: number | null = null;
      const text = await snapRes.text();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { type?: unknown; table?: unknown; row?: unknown; snapshot_seq?: unknown };
          if (rec.type === "header" && typeof rec.snapshot_seq === "number" && Number.isInteger(rec.snapshot_seq)) {
            snapAfterSeq = rec.snapshot_seq;
          }
          if (rec.type !== "row" || rec.table !== "gc_intent") continue;
          const verdict = classifyGcRegisterEntry(rec.row, claims, opIdHex);
          if (verdict === "owned") return true;
          if (verdict === "foreign") return false;
        } catch {}
      }
      if (snapAfterSeq !== null) afterSeq = Math.max(afterSeq, snapAfterSeq);
    }
  }

  for (let pages = 0; pages < 32; pages++) {
    const pageRes = await layerfsStoreFetch(env, storeKey, `/v1/sync?after_seq=${afterSeq}&limit=512`);
    if (!pageRes.ok) break;
    const pageJson = await pageRes.json().catch(() => null) as {
      reset_required?: boolean;
      entries?: unknown[];
      has_more?: boolean;
    } | null;
    if (!pageJson || pageJson.reset_required) break;
    const { verdict, lastSeq } = scanEntriesForMountIntent(pageJson.entries, claims, opIdHex);
    if (verdict === "owned") return true;
    if (verdict === "foreign") return false;
    if (!pageJson.has_more || lastSeq === null || lastSeq === afterSeq) break;
    afterSeq = lastSeq;
    if (tailAfter > 0 && afterSeq >= tailAfter) break;
  }
  return false;
}

async function handleStoreProxy(request: Request, url: URL, env: Env, storeKey: string, v1Path: string): Promise<Response> {
  if (!layerfsConfigured(env)) {
    return storeJsonError(503, "layerfs_unconfigured", "LayerFS store binding is not configured");
  }
  const claims = await verifyStoreBearerToken(request.headers.get("Authorization"), storeKey, env.LAYERFS_SIGNING_KEY!.trim(), Date.now());
  if (!claims) {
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
  const authResult = authorizeStoreRequest(claims, request.method, v1Path, body);
  if ("error" in authResult) return authResult.error;
  if (authResult.verifyMountOpId && claims.role !== "admin") {
    const owned = await verifyBranchMountIntentOwnership(env, storeKey, claims, authResult.verifyMountOpId);
    if (!owned) {
      return scopedScopeError(claims.role, "Scoped token cannot release or mark unowned mount intent");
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

function collectStackIdsFromSync(
  entries: unknown,
  stacks: Map<string, string>,
  retired: Set<string>,
): number | null {
  if (!Array.isArray(entries)) return null;
  let lastSeq: number | null = null;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as { seq?: unknown; kind?: unknown; payload?: unknown };
    if (typeof entry.seq === "number" && Number.isInteger(entry.seq)) lastSeq = entry.seq;
    const payload = entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
      ? entry.payload as Record<string, unknown>
      : null;
    if (!payload) continue;
    if (entry.kind === "initialize_layerstack") {
      const ls = payload.layer_stack && typeof payload.layer_stack === "object" && !Array.isArray(payload.layer_stack)
        ? payload.layer_stack as Record<string, unknown>
        : null;
      const id = typeof ls?.id === "string" ? ls.id : (typeof ls?.layer_stack_id === "string" ? ls.layer_stack_id : undefined);
      const name = typeof ls?.name === "string" ? ls.name : undefined;
      if (id && name && LAYERFS_STACK_ID_RE.test(id)) stacks.set(id.toLowerCase(), name);
    } else if (entry.kind === "remove_layerstack" || entry.kind === "delete_layerstack" || entry.kind === "retire_layerstack") {
      const id = typeof payload.layer_stack_id === "string" ? payload.layer_stack_id : (typeof payload.stack === "string" ? payload.stack : undefined);
      if (id) retired.add(id.toLowerCase());
    }
  }
  return lastSeq;
}

export async function resolveLayerfsProjectStackId(
  env: Pick<Env, "LAYERFS_STORE" | "LAYERFS_STORE_TOKEN">,
  storeKey: string,
  project: string,
): Promise<string | null> {
  const openRes = await layerfsStoreFetch(env, storeKey, "/v1/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ discover: true }),
  });
  if (!openRes.ok) return null;
  const openJson = await openRes.json().catch(() => null) as {
    ok?: boolean;
    head_seq?: number;
    snapshot_seq?: number | null;
  } | null;
  if (!openJson) return null;

  const stacks = new Map<string, string>();
  const retired = new Set<string>();
  let afterSeq = 0;
  let needSnapshot = false;

  let pages = 0;
  while (pages < 16) {
    pages++;
    const pageRes = await layerfsStoreFetch(env, storeKey, `/v1/sync?after_seq=${afterSeq}&limit=256`);
    if (!pageRes.ok) {
      needSnapshot = pages === 1;
      break;
    }
    const pageJson = await pageRes.json().catch(() => null) as { reset_required?: boolean; entries?: unknown[]; has_more?: boolean } | null;
    if (!pageJson) {
      needSnapshot = pages === 1;
      break;
    }
    if (pageJson.reset_required) {
      needSnapshot = true;
      break;
    }
    const nextSeq = collectStackIdsFromSync(pageJson.entries, stacks, retired);
    if (nextSeq === null || nextSeq === afterSeq) break;
    afterSeq = nextSeq;
    if (!pageJson.has_more) break;
  }

  if (needSnapshot) {
    const snapRes = await layerfsStoreFetch(env, storeKey, "/v1/snapshot");
    if (snapRes.ok) {
      let snapAfterSeq: number | null = null;
      const text = await snapRes.text();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { type?: unknown; table?: unknown; row?: unknown; snapshot_seq?: unknown };
          if (rec.type === "header" && typeof rec.snapshot_seq === "number") snapAfterSeq = rec.snapshot_seq;
          if (rec.type !== "row" || !rec.row || typeof rec.row !== "object") continue;
          const row = rec.row as Record<string, unknown>;
          if (rec.table === "layer_stack" && typeof row.layer_stack_id === "string" && typeof row.name === "string") {
            stacks.set(row.layer_stack_id.toLowerCase(), row.name);
          } else if (rec.table === "layer_stack_retired" && typeof row.layer_stack_id === "string") {
            retired.add(row.layer_stack_id.toLowerCase());
          }
        } catch {}
      }
      if (snapAfterSeq !== null) {
        let snapPages = 0;
        let cursorSeq = snapAfterSeq;
        while (snapPages < 16) {
          snapPages++;
          const pageRes = await layerfsStoreFetch(env, storeKey, `/v1/sync?after_seq=${cursorSeq}&limit=256`);
          if (!pageRes.ok) break;
          const pageJson = await pageRes.json().catch(() => null) as { entries?: unknown[]; has_more?: boolean } | null;
          if (!pageJson) break;
          const nextSeq = collectStackIdsFromSync(pageJson.entries, stacks, retired);
          if (nextSeq === null || nextSeq === cursorSeq || !pageJson.has_more) break;
          cursorSeq = nextSeq;
        }
      }
    }
  }

  for (const [id, name] of [...stacks.entries()].reverse()) {
    if (name === project && !retired.has(id)) return id;
  }
  return null;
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
