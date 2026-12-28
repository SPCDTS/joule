import type { Env } from "../env";
import { publicOrigin } from "../mcp/config";
import { cleanFileName, safeMime } from "../media/model";
import { randomSecret } from "../shared/crypto";
import { logDiag } from "../shared/diagnostics";
import { sha256Hex } from "../shared/hash";
import { fileKey, persistentFileKey, resolveObjectKey, temporaryTransferFileRef } from "./object-files";

export const R2_TRANSFER_DEFAULT_TTL_SECONDS = 600;
export const R2_TRANSFER_MIN_TTL_SECONDS = 30;
export const R2_TRANSFER_MAX_TTL_SECONDS = 3600;
export const R2_TRANSFER_DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
export const R2_TRANSFER_MAX_BYTES_CAP = 100 * 1024 * 1024;
export const R2_TRANSFER_MAX_ACTIVE_TOKENS = 500;
export const R2_TRANSFER_MULTIPART_PART_BYTES = 8 * 1024 * 1024;

export type R2TransferDirection = "upload" | "download";
export type R2TransferTokenState = "active" | "uploading" | "consumed";
export type R2TransferFailureReason = "invalid" | "not_found" | "expired" | "used" | "busy";
export type R2TransferRecord = {
  tokenHash: string;
  direction: R2TransferDirection;
  sandboxScope: string;
  r2Path: string;
  objectKey: string;
  filename: string;
  maxBytes: number;
  oneTime: boolean;
  state: R2TransferTokenState;
  createdAt: number;
  expiresAt: number;
};
export type R2TransferIssueInput = {
  direction: R2TransferDirection;
  sandboxScope: string;
  r2Path: string;
  objectKey: string;
  filename: string;
  ttlSeconds?: number;
  maxBytes?: number;
  oneTime?: boolean;
};
export type R2TransferIssued = {
  token: string;
  direction: R2TransferDirection;
  r2Path: string;
  filename: string;
  maxBytes: number;
  oneTime: boolean;
  expiresAt: number;
};
export type R2TransferCheckResult =
  | { ok: true; record: R2TransferRecord }
  | { ok: false; reason: R2TransferFailureReason };
export type R2TransferLinkResult = {
  direction: R2TransferDirection;
  url: string;
  path: string;
  filename: string;
  expiresAt: number;
  maxBytes?: number;
  bytes?: number;
  oneTime: boolean;
  commands: { curl: string; powershell: string };
};

export class R2TransferHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly hint?: string) {
    super(code);
    this.name = "R2TransferHttpError";
  }
}

type TokenRow = {
  token_hash: string;
  direction: string;
  sandbox_scope: string;
  r2_path: string;
  object_key: string;
  filename: string;
  max_bytes: number;
  one_time: number;
  state: string;
  created_at: number;
  expires_at: number;
};

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ROUTE_RE = /^\/t\/(u|d)\/([A-Za-z0-9_-]{1,128})$/;
const CONTENT_LENGTH_RE = /^\d{1,12}$/;
const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const DOWNLOAD_CSP = "default-src 'none'; sandbox";

export function parseByteRange(header: string, size: number): { start: number; end: number; length: number } | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const length = Math.min(suffix, size);
    return { start: size - length, end: size - 1, length };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= size) return null;
  if (!match[2]) return { start, end: size - 1, length: size - start };
  const requestedEnd = Number(match[2]);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return null;
  const end = Math.min(requestedEnd, size - 1);
  return { start, end, length: end - start + 1 };
}

export function ifRangeMatchesEtag(ifRange: string, httpEtag: string): boolean {
  const candidate = ifRange.trim();
  const current = httpEtag.trim();
  return !/^[Ww]\//.test(candidate) && !/^[Ww]\//.test(current) && candidate === current;
}

function rowToRecord(row: TokenRow): R2TransferRecord {
  return {
    tokenHash: row.token_hash,
    direction: row.direction === "upload" ? "upload" : "download",
    sandboxScope: row.sandbox_scope,
    r2Path: row.r2_path,
    objectKey: row.object_key,
    filename: row.filename,
    maxBytes: row.max_bytes,
    oneTime: row.one_time === 1,
    state: row.state === "uploading" ? "uploading" : row.state === "consumed" ? "consumed" : "active",
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function failureForRow(row: TokenRow | undefined, direction: R2TransferDirection, now: number): R2TransferFailureReason {
  if (!row || row.direction !== direction) return "not_found";
  if (row.expires_at <= now) return "expired";
  if (row.state === "uploading") return "busy";
  return "used";
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  const base = value !== undefined && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, base));
}

function jsonError(status: number, error: string, extra?: { hint?: string; allow?: string }): Response {
  const headers: Record<string, string> = { ...BASE_HEADERS, ...(extra?.allow ? { Allow: extra.allow } : {}) };
  return Response.json({ ok: false, error, ...(extra?.hint ? { hint: extra.hint } : {}) }, { status, headers });
}

function downloadHeaders(input: { contentType: string | undefined; size: number; etag: string; filename: string; range?: string }): Headers {
  const headers = new Headers({
    ...BASE_HEADERS,
    "Content-Security-Policy": DOWNLOAD_CSP,
    "Content-Type": safeMime(input.contentType),
    "Content-Length": String(input.size),
    "Accept-Ranges": "bytes",
    ETag: input.etag,
    "Content-Disposition": contentDispositionAttachment(input.filename),
  });
  if (input.range) headers.set("Content-Range", input.range);
  return headers;
}

function statusForReason(reason: R2TransferFailureReason): number {
  if (reason === "invalid" || reason === "not_found") return 404;
  if (reason === "busy") return 409;
  return 410;
}

export class R2TransferStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  initialize(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS r2_transfer_tokens (token_hash TEXT PRIMARY KEY, direction TEXT NOT NULL, sandbox_scope TEXT NOT NULL, r2_path TEXT NOT NULL, object_key TEXT NOT NULL, filename TEXT NOT NULL, max_bytes INTEGER NOT NULL, one_time INTEGER NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS r2_transfer_tokens_exp ON r2_transfer_tokens(expires_at);",
    );
  }
  purgeExpired(now = Date.now()): void {
    this.sql.exec("DELETE FROM r2_transfer_tokens WHERE expires_at <= ?", now);
  }
  issue(input: R2TransferIssueInput, now = Date.now()): R2TransferIssued {
    return this.storage.transactionSync(() => {
      this.purgeExpired(now);
      const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM r2_transfer_tokens").one().n;
      if (count >= R2_TRANSFER_MAX_ACTIVE_TOKENS) throw new Error("transfer_token_limit");
      const ttlSeconds = clampInteger(input.ttlSeconds, R2_TRANSFER_DEFAULT_TTL_SECONDS, R2_TRANSFER_MIN_TTL_SECONDS, R2_TRANSFER_MAX_TTL_SECONDS);
      const maxBytes = clampInteger(input.maxBytes, R2_TRANSFER_DEFAULT_MAX_BYTES, 1, R2_TRANSFER_MAX_BYTES_CAP);
      const oneTime = input.direction === "upload" ? true : Boolean(input.oneTime);
      const expiresAt = now + ttlSeconds * 1000;
      const token = randomSecret();
      const tokenHash = sha256Hex(token);
      this.sql.exec(
        "INSERT INTO r2_transfer_tokens(token_hash, direction, sandbox_scope, r2_path, object_key, filename, max_bytes, one_time, state, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        tokenHash,
        input.direction,
        input.sandboxScope,
        input.r2Path,
        input.objectKey,
        input.filename,
        maxBytes,
        oneTime ? 1 : 0,
        "active",
        now,
        expiresAt,
      );
      return { token, direction: input.direction, r2Path: input.r2Path, filename: input.filename, maxBytes, oneTime, expiresAt };
    });
  }
  inspect(token: string, direction: R2TransferDirection, now = Date.now()): R2TransferCheckResult {
    if (!TOKEN_RE.test(token)) return { ok: false, reason: "invalid" };
    const row = this.sql.exec<TokenRow>("SELECT * FROM r2_transfer_tokens WHERE token_hash = ?", sha256Hex(token)).toArray()[0];
    if (!row || row.direction !== direction || row.state !== "active" || row.expires_at <= now) {
      return { ok: false, reason: failureForRow(row, direction, now) };
    }
    return { ok: true, record: rowToRecord(row) };
  }
  claim(token: string, direction: R2TransferDirection, now = Date.now()): R2TransferCheckResult {
    if (!TOKEN_RE.test(token)) return { ok: false, reason: "invalid" };
    const tokenHash = sha256Hex(token);
    return this.storage.transactionSync(() => {
      if (direction === "upload") {
        const claimed = this.sql.exec<TokenRow>(
          "UPDATE r2_transfer_tokens SET state='uploading' WHERE token_hash=? AND direction='upload' AND state='active' AND expires_at>? RETURNING *",
          tokenHash,
          now,
        ).toArray()[0];
        if (claimed) return { ok: true as const, record: rowToRecord(claimed) };
        const existing = this.sql.exec<TokenRow>("SELECT * FROM r2_transfer_tokens WHERE token_hash=?", tokenHash).toArray()[0];
        return { ok: false as const, reason: failureForRow(existing, direction, now) };
      }
      const existing = this.sql.exec<TokenRow>("SELECT * FROM r2_transfer_tokens WHERE token_hash=?", tokenHash).toArray()[0];
      if (!existing || existing.direction !== "download" || existing.state !== "active" || existing.expires_at <= now) {
        return { ok: false as const, reason: failureForRow(existing, direction, now) };
      }
      if (existing.one_time === 1) {
        const claimed = this.sql.exec<TokenRow>(
          "UPDATE r2_transfer_tokens SET state='consumed' WHERE token_hash=? AND direction='download' AND state='active' AND expires_at>? RETURNING *",
          tokenHash,
          now,
        ).toArray()[0];
        if (!claimed) return { ok: false as const, reason: "used" as const };
        return { ok: true as const, record: rowToRecord(claimed) };
      }
      return { ok: true as const, record: rowToRecord(existing) };
    });
  }
  finishUpload(token: string, outcome: "consumed" | "release", now = Date.now()): void {
    if (!TOKEN_RE.test(token)) return;
    const tokenHash = sha256Hex(token);
    if (outcome === "consumed") {
      this.sql.exec("UPDATE r2_transfer_tokens SET state='consumed' WHERE token_hash=? AND direction='upload' AND state='uploading'", tokenHash);
      return;
    }
    this.sql.exec("UPDATE r2_transfer_tokens SET state='active' WHERE token_hash=? AND direction='upload' AND state='uploading' AND expires_at>?", tokenHash, now);
  }
}

export function shellSafeFilename(filename: string): string {
  const leaf = cleanFileName(filename.split("/").at(-1) ?? filename).replace(/["'`$\\;\r\n]/g, "_").trim();
  return !leaf || leaf === "." || leaf === ".." ? "download.bin" : leaf;
}

export function buildTransferUrlAndCommands(
  origin: string,
  issued: Pick<R2TransferIssued, "token" | "direction" | "filename">,
): { url: string; commands: { curl: string; powershell: string } } {
  const base = publicOrigin(origin);
  const url = `${base}/t/${issued.direction === "upload" ? "u" : "d"}/${issued.token}`;
  if (issued.direction === "upload") {
    return {
      url,
      commands: {
        curl: `curl -fsS -T "<local-file>" "${url}"`,
        powershell: `Invoke-RestMethod -Method Put -InFile "<local-file>" -Uri "${url}"`,
      },
    };
  }
  const safeOut = shellSafeFilename(issued.filename);
  return {
    url,
    commands: {
      curl: `curl -fsSLo "${safeOut}" "${url}"`,
      powershell: `Invoke-WebRequest -Uri "${url}" -OutFile "${safeOut}"`,
    },
  };
}

export function contentDispositionAttachment(filename: string): string {
  const cleaned = cleanFileName(filename.split("/").at(-1) ?? filename);
  const safeName = !cleaned || cleaned === "." || cleaned === ".." ? "download.bin" : cleaned;
  const ascii = safeName.replace(/[^\x20-\x7e]|["\\;]/g, "_").trim() || "download.bin";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safeName)}`;
}

export async function issueR2TransferLink(
  deps: {
    bucket: R2Bucket;
    origin: string;
    issueToken(input: R2TransferIssueInput): Promise<R2TransferIssued>;
  },
  input: {
    direction: R2TransferDirection;
    sandboxScope: string;
    path?: string;
    filename?: string;
    ttlSeconds?: number;
    maxBytes?: number;
    oneTime?: boolean;
  },
): Promise<R2TransferLinkResult> {
  const origin = publicOrigin(deps.origin);
  let r2Path: string;
  let objectKey: string;
  let filename: string;
  let bytes: number | undefined;

  if (input.direction === "upload") {
    if (input.path) {
      const key = persistentFileKey(input.path);
      r2Path = `r2://${key}`;
      filename = cleanFileName(input.filename ?? key.split("/").at(-1) ?? "upload.bin");
    } else {
      r2Path = temporaryTransferFileRef(input.filename);
      filename = cleanFileName(r2Path.split("/").at(-1) ?? "upload.bin");
    }
    objectKey = resolveObjectKey(input.sandboxScope, r2Path);
  } else {
    if (!input.path) throw new Error("invalid_request");
    const key = fileKey(input.path);
    r2Path = `r2://${key}`;
    objectKey = resolveObjectKey(input.sandboxScope, r2Path);
    const head = await deps.bucket.head(objectKey);
    if (!head) throw new Error("not_found");
    bytes = head.size;
    filename = cleanFileName(input.filename ?? key.split("/").at(-1) ?? "download.bin");
  }

  const issued = await deps.issueToken({
    direction: input.direction,
    sandboxScope: input.sandboxScope,
    r2Path,
    objectKey,
    filename,
    ttlSeconds: input.ttlSeconds,
    maxBytes: input.maxBytes,
    oneTime: input.oneTime,
  });
  const { url, commands } = buildTransferUrlAndCommands(origin, issued);
  return {
    direction: issued.direction,
    url,
    path: r2Path,
    filename,
    expiresAt: issued.expiresAt,
    ...(issued.direction === "upload" ? { maxBytes: issued.maxBytes } : { bytes }),
    oneTime: issued.oneTime,
    commands,
  };
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalLength) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function streamChunkedToR2(
  bucket: R2Bucket,
  objectKey: string,
  body: ReadableStream<Uint8Array>,
  options: { maxBytes: number; contentType: string; partBytes: number },
): Promise<{ bytes: number }> {
  const reader = body.getReader();
  const parts: R2UploadedPart[] = [];
  let mpu: R2MultipartUpload | undefined;
  let chunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let totalBytes = 0;
  let partNumber = 1;
  let done = false;

  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) {
        done = true;
        break;
      }
      const value = part.value;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > options.maxBytes) {
        throw new R2TransferHttpError(413, "too_large");
      }
      totalBytes += value.byteLength;
      chunks.push(value);
      bufferedBytes += value.byteLength;

      while (bufferedBytes >= options.partBytes) {
        if (!mpu) {
          mpu = await bucket.createMultipartUpload(objectKey, { httpMetadata: { contentType: options.contentType } });
        }
        const merged = concatChunks(chunks, bufferedBytes);
        const slice = merged.subarray(0, options.partBytes);
        const remainder = merged.byteLength > options.partBytes ? merged.slice(options.partBytes) : new Uint8Array(0);
        parts.push(await mpu.uploadPart(partNumber++, slice));
        chunks = remainder.byteLength > 0 ? [remainder] : [];
        bufferedBytes = remainder.byteLength;
      }
    }

    if (mpu) {
      if (bufferedBytes > 0) {
        parts.push(await mpu.uploadPart(partNumber++, concatChunks(chunks, bufferedBytes)));
      }
      await mpu.complete(parts);
    } else {
      await bucket.put(objectKey, concatChunks(chunks, bufferedBytes), { httpMetadata: { contentType: options.contentType } });
    }
    return { bytes: totalBytes };
  } catch (error) {
    if (mpu) await mpu.abort().catch(() => {});
    throw error;
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function streamBodyToR2(
  bucket: R2Bucket,
  objectKey: string,
  request: Request,
  options: { maxBytes: number; contentType: string; partBytes?: number },
): Promise<{ bytes: number }> {
  const rawContentType = request.headers.get("Content-Type") ?? "";
  if (rawContentType.toLowerCase().includes("multipart/form-data")) {
    await request.body?.cancel().catch(() => {});
    throw new R2TransferHttpError(415, "unsupported_media_type", "Send raw file bytes with PUT (e.g. curl -fsS -T <file> <url>)");
  }

  const rawLength = request.headers.get("Content-Length");
  let declaredLength: number | undefined;
  if (rawLength !== null) {
    if (!CONTENT_LENGTH_RE.test(rawLength)) {
      await request.body?.cancel().catch(() => {});
      throw new R2TransferHttpError(400, "invalid_content_length");
    }
    declaredLength = Number(rawLength);
    if (declaredLength > options.maxBytes) {
      await request.body?.cancel().catch(() => {});
      throw new R2TransferHttpError(413, "too_large");
    }
  }

  if (!request.body) {
    if (declaredLength === 0 || declaredLength === undefined) {
      await bucket.put(objectKey, new Uint8Array(0), { httpMetadata: { contentType: options.contentType } });
      return { bytes: 0 };
    }
    throw new R2TransferHttpError(400, "missing_body");
  }

  if (declaredLength === 0) {
    await request.body.cancel().catch(() => {});
    await bucket.put(objectKey, new Uint8Array(0), { httpMetadata: { contentType: options.contentType } });
    return { bytes: 0 };
  }

  if (declaredLength !== undefined && options.partBytes === undefined && typeof FixedLengthStream === "function") {
    const fixed = new FixedLengthStream(declaredLength);
    const pipe = request.body.pipeTo(fixed.writable);
    const put = bucket.put(objectKey, fixed.readable, { httpMetadata: { contentType: options.contentType } });
    const results = await Promise.allSettled([pipe, put]);
    const pipeResult = results[0];
    const putResult = results[1];
    if (pipeResult.status === "rejected") {
      if (pipeResult.reason instanceof R2TransferHttpError) throw pipeResult.reason;
      throw new R2TransferHttpError(400, "invalid_body_length");
    }
    if (putResult.status === "rejected") {
      if (putResult.reason instanceof R2TransferHttpError) throw putResult.reason;
      throw new R2TransferHttpError(500, "upload_failed");
    }
    return { bytes: declaredLength };
  }

  const partBytes = options.partBytes ?? R2_TRANSFER_MULTIPART_PART_BYTES;
  return streamChunkedToR2(bucket, objectKey, request.body, { maxBytes: options.maxBytes, contentType: options.contentType, partBytes });
}

export async function handleR2TransferRequest(
  request: Request,
  env: Env,
  ctx?: { waitUntil(p: Promise<unknown>): void },
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const match = ROUTE_RE.exec(url.pathname);
  if (!match) return undefined;
  const direction: R2TransferDirection = match[1] === "u" ? "upload" : "download";
  const token = match[2]!;

  if (direction === "upload") {
    if (request.method !== "PUT" && request.method !== "POST") {
      return jsonError(405, "method_not_allowed", { allow: "PUT, POST" });
    }
    if (!TOKEN_RE.test(token)) return jsonError(404, "invalid");
    const registry = env.REGISTRY.getByName("main");
    const claim = await registry.r2TransferClaim(token, "upload");
    if (!claim.ok) {
      return jsonError(statusForReason(claim.reason), claim.reason);
    }
    let uploaded = false;
    try {
      const result = await streamBodyToR2(env.ASSETS, claim.record.objectKey, request, {
        maxBytes: claim.record.maxBytes,
        contentType: safeMime(request.headers.get("Content-Type") ?? undefined),
      });
      uploaded = true;
      await registry.r2TransferFinishUpload(token, "consumed");
      return Response.json({ ok: true, path: claim.record.r2Path, bytes: result.bytes }, { status: 200, headers: BASE_HEADERS });
    } catch (error) {
      if (!uploaded) await registry.r2TransferFinishUpload(token, "release").catch(() => {});
      if (error instanceof R2TransferHttpError) {
        return jsonError(error.status, error.code, error.hint ? { hint: error.hint } : undefined);
      }
      return jsonError(500, "upload_failed");
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed", { allow: "GET, HEAD" });
  }
  if (!TOKEN_RE.test(token)) return jsonError(404, "invalid");
  const registry = env.REGISTRY.getByName("main");
  const logDownloadFailure = (stage: "head" | "get" | "range_get", error: unknown, detail: Record<string, string | number | boolean>) => {
    logDiag(env, ctx, { event: "r2_transfer_download_failed", subsystem: "sandbox", stage, error, detail: { direction: "download", ...detail } });
  };
  if (request.method === "HEAD") {
    const check = await registry.r2TransferInspect(token, "download");
    if (!check.ok) return jsonError(statusForReason(check.reason), check.reason);
    let meta: R2Object | null;
    try { meta = await env.ASSETS.head(check.record.objectKey); }
    catch (error) {
      logDownloadFailure("head", error, { method: "HEAD", ranged: false });
      return jsonError(500, "download_failed");
    }
    if (!meta) return jsonError(404, "not_found");
    return new Response(null, {
      status: 200,
      headers: downloadHeaders({ contentType: meta.httpMetadata?.contentType, size: meta.size, etag: meta.httpEtag, filename: check.record.filename }),
    });
  }

  const claim = await registry.r2TransferClaim(token, "download");
  if (!claim.ok) return jsonError(statusForReason(claim.reason), claim.reason);
  const serveFullDownload = async (fallback?: boolean): Promise<Response> => {
    let fullObject: R2ObjectBody | null;
    try { fullObject = await env.ASSETS.get(claim.record.objectKey); }
    catch (error) {
      logDownloadFailure("get", error, { method: "GET", ranged: Boolean(fallback) });
      return jsonError(500, "download_failed");
    }
    if (!fullObject) return jsonError(404, "not_found");
    return new Response(fullObject.body, {
      status: 200,
      headers: downloadHeaders({ contentType: fullObject.httpMetadata?.contentType, size: fullObject.size, etag: fullObject.httpEtag, filename: claim.record.filename }),
    });
  };
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader !== null) {
    let meta: R2Object | null;
    try { meta = await env.ASSETS.head(claim.record.objectKey); }
    catch (error) {
      logDownloadFailure("head", error, { method: "GET", ranged: true });
      return jsonError(500, "download_failed");
    }
    if (!meta) return jsonError(404, "not_found");
    const ifRange = request.headers.get("If-Range");
    if (ifRange !== null && !ifRangeMatchesEtag(ifRange, meta.httpEtag)) {
      return serveFullDownload(true);
    }
    const range = parseByteRange(rangeHeader, meta.size);
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: {
          ...BASE_HEADERS,
          "Content-Security-Policy": DOWNLOAD_CSP,
          "Content-Range": `bytes */${meta.size}`,
          "Accept-Ranges": "bytes",
          ETag: meta.httpEtag,
        },
      });
    }
    let rangedObject: R2ObjectBody | R2Object | null;
    try {
      rangedObject = await env.ASSETS.get(claim.record.objectKey, {
        range: { offset: range.start, length: range.length },
        onlyIf: { etagMatches: meta.etag },
      });
    } catch (error) {
      logDownloadFailure("range_get", error, { method: "GET", ranged: true, rangeStart: range.start, rangeLength: range.length, expectedBytes: meta.size });
      return jsonError(500, "download_failed");
    }
    if (!rangedObject) return jsonError(404, "not_found");
    if (!("body" in rangedObject) || !rangedObject.body) {
      if (ifRange !== null) return serveFullDownload(true);
      return jsonError(412, "precondition_failed");
    }
    return new Response(rangedObject.body, {
      status: 206,
      headers: downloadHeaders({
        contentType: rangedObject.httpMetadata?.contentType,
        size: range.length,
        etag: rangedObject.httpEtag,
        filename: claim.record.filename,
        range: `bytes ${range.start}-${range.end}/${rangedObject.size}`,
      }),
    });
  }
  return serveFullDownload(false);
}
