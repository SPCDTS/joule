import { createHash, createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import {
  computeLayerfsUsage,
  deleteLayerfsObjectsWithStats,
  handleLayerfsGateway,
  inspectLayerfsStoreGcIntents,
  LAYERFS_BUCKET_NAME,
  LAYERFS_MAX_OBJECT_BYTES,
  LAYERFS_RO_RESERVE_INODES_MAX_COUNT,
  LAYERFS_RO_RESERVE_INODES_MAX_OPS,
  layerfsConfigured,
  layerfsR2Prefix,
  layerfsStoreKey,
  mintLayerfsCredentials,
  resolveLayerfsProjectStack,
  resolveLayerfsProjectStackId,
} from "../src/sandbox/layerfs-gateway";
import {
  blake3,
  deriveLayerfsBranchId,
  isValidLayerfsBranchName,
  isValidLayerfsCommitOrBranchRef,
  isValidLayerfsCommitRef,
  LAYERFS_COMMIT_ID_RE,
  LAYERFS_LAYER_ID_RE,
  snapshotBranchName,
  subagentBranchName,
} from "../src/sandbox/layerfs-identity";
import {
  LayerfsQuotaLedger,
  type LayerfsQuotaLedgerOptions,
  type QuotaSqlCursor,
  type QuotaSqlRow,
  type QuotaSqlStorage,
} from "../src/sandbox/layerfs-quota-ledger";

type BucketEntry = {
  data: Uint8Array;
  httpEtag: string;
  uploaded: Date;
  customMetadata: Record<string, string>;
  contentType: string;
};

interface MockBucketOptions {
  listPageSize?: number;
  headDelayMs?: number;
  putDelayMs?: number;
  listDelayMs?: number;
  onList?: (opts: R2ListOptions) => void | Promise<void>;
  onHead?: (key: string) => void | Promise<void>;
  onPut?: (key: string, bytes: Uint8Array, rawPut: () => void) => void | Promise<void>;
  onDelete?: (keys: string[]) => void | Promise<void>;
}

function createMockBucket(options: MockBucketOptions = {}) {
  const store = new Map<string, BucketEntry>();
  const calls = { list: 0, head: 0, put: 0, delete: 0 };
  const delay = (ms?: number) => (ms && ms > 0 ? new Promise<void>(r => setTimeout(r, ms)) : Promise.resolve());

  const bucket = {
    async list(opts: R2ListOptions = {}) {
      calls.list += 1;
      await delay(options.listDelayMs);
      if (options.onList) await options.onList(opts);
      const prefix = opts.prefix ?? "";
      const allKeys = [...store.keys()].filter(k => k.startsWith(prefix)).sort();
      const remainingKeys = opts.cursor ? allKeys.filter(k => k > opts.cursor!) : allKeys;
      const effectiveLimit = Math.min(opts.limit ?? 1000, options.listPageSize ?? 1000);
      const slice = remainingKeys.slice(0, effectiveLimit);
      const truncated = remainingKeys.length > effectiveLimit;
      const objects = slice.map(key => {
        const entry = store.get(key)!;
        return { key, size: entry.data.byteLength, httpEtag: entry.httpEtag, uploaded: entry.uploaded };
      });
      return {
        objects,
        truncated,
        ...(truncated && slice.length > 0 ? { cursor: slice.at(-1)! } : {}),
        delimitedPrefixes: [],
      } as unknown as R2Objects;
    },
    async head(key: string) {
      calls.head += 1;
      await delay(options.headDelayMs);
      if (options.onHead) await options.onHead(key);
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.data.byteLength,
        httpEtag: entry.httpEtag,
        uploaded: entry.uploaded,
        customMetadata: entry.customMetadata,
        httpMetadata: { contentType: entry.contentType },
      } as unknown as R2Object;
    },
    async get(key: string, opts?: R2GetOptions) {
      const entry = store.get(key);
      if (!entry) return null;
      let slice = entry.data;
      if (opts && "range" in opts && opts.range && typeof opts.range === "object" && "offset" in opts.range) {
        const start = opts.range.offset ?? 0;
        const length = opts.range.length ?? (entry.data.byteLength - start);
        slice = entry.data.subarray(start, Math.min(entry.data.byteLength, start + length));
      }
      return {
        key,
        size: entry.data.byteLength,
        httpEtag: entry.httpEtag,
        uploaded: entry.uploaded,
        httpMetadata: { contentType: entry.contentType },
        body: new Blob([slice]).stream(),
      } as unknown as R2ObjectBody;
    },
    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null, opts?: R2PutOptions) {
      calls.put += 1;
      await delay(options.putDelayMs);
      let bytes: Uint8Array;
      if (typeof value === "string") bytes = new TextEncoder().encode(value);
      else if (value instanceof Uint8Array) bytes = new Uint8Array(value);
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else bytes = new Uint8Array(0);
      const httpEtag = `"${createHash("md5").update(bytes).digest("hex")}"`;
      const write = () => {
        store.set(key, {
          data: bytes,
          httpEtag,
          uploaded: new Date("2026-12-09T00:00:00.000Z"),
          customMetadata: opts?.customMetadata ?? {},
          contentType: (opts?.httpMetadata && "contentType" in opts.httpMetadata && opts.httpMetadata.contentType) || "application/octet-stream",
        });
      };
      if (options.onPut) await options.onPut(key, bytes, write);
      else write();
      return { key, size: bytes.byteLength, httpEtag } as unknown as R2Object;
    },
    async delete(keys: string | string[]) {
      calls.delete += 1;
      const list = Array.isArray(keys) ? keys : [keys];
      if (options.onDelete) await options.onDelete(list);
      for (const k of list) store.delete(k);
    },
  } as unknown as R2Bucket;

  return { bucket, store, calls };
}

function createNodeSqlStorage(): QuotaSqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends QuotaSqlRow>(query: string, ...bindings: unknown[]): QuotaSqlCursor<T> {
      const trimmed = query.trim();
      const stmt = db.prepare(trimmed);
      const params = bindings as Array<null | number | bigint | string | Uint8Array>;
      if (/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed)) {
        const rows = stmt.all(...params) as T[];
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function createNodeQuotaNamespace(
  bucket: R2Bucket,
  options: LayerfsQuotaLedgerOptions = {},
) {
  const sqls = new Map<string, QuotaSqlStorage>();
  const ledgers = new Map<string, LayerfsQuotaLedger>();

  const getLedger = (name: string) => {
    let sql = sqls.get(name);
    if (!sql) {
      sql = createNodeSqlStorage();
      sqls.set(name, sql);
    }
    let ledger = ledgers.get(name);
    if (!ledger) {
      ledger = new LayerfsQuotaLedger(sql, bucket, options);
      ledgers.set(name, ledger);
    }
    return ledger;
  };

  const namespace = {
    getByName(name: string) {
      return getLedger(name);
    },
  } as unknown as Env["LAYERFS_QUOTA"];

  return {
    namespace,
    getLedger,
    restartLedger(name: string, nextOpts: LayerfsQuotaLedgerOptions = options) {
      const sql = sqls.get(name) ?? createNodeSqlStorage();
      sqls.set(name, sql);
      const fresh = new LayerfsQuotaLedger(sql, bucket, nextOpts);
      ledgers.set(name, fresh);
      return fresh;
    },
  };
}

function signS3Request(input: {
  method: string;
  url: string;
  body?: Uint8Array | string;
  accessKey: string;
  secretKey: string;
  amzDate?: string;
  extraHeaders?: Record<string, string>;
}): Request {
  const u = new URL(input.url);
  const bodyBytes = input.body === undefined
    ? new Uint8Array(0)
    : typeof input.body === "string"
      ? new TextEncoder().encode(input.body)
      : input.body;
  const payloadHash = createHash("sha256").update(bodyBytes).digest("hex");
  const amzDate = input.amzDate ?? "20261209T100000Z";
  const date = amzDate.slice(0, 8);
  const region = "auto";
  const headers: Record<string, string> = {
    host: u.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    ...(input.extraHeaders ?? {}),
  };
  const signedNames = ["host", "x-amz-content-sha256", "x-amz-date"].sort();
  const canonicalHeaders = signedNames.map(n => `${n}:${headers[n]!.trim()}\n`).join("");
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams.entries()) pairs.push([encodeURIComponent(k), encodeURIComponent(v)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalRequest = [
    input.method.toUpperCase(),
    u.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedNames.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key: Buffer | string, msg: string) => createHmac("sha256", key).update(msg).digest();
  const kDate = hmac(`AWS4${input.secretKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const sig = hmac(kSigning, stringToSign).toString("hex");
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedNames.join(";")}, Signature=${sig}`;
  return new Request(u.toString(), {
    method: input.method,
    headers,
    ...(input.method === "GET" || input.method === "HEAD" ? {} : { body: bodyBytes }),
  });
}

describe("layerfs-gateway", () => {
  it("proxies authenticated store requests and rejects invalid/mismatched/expired tokens", async () => {
    const storeCalls: Array<{ url: string; auth: string | null; method: string }> = [];
    const { bucket } = createMockBucket();
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = new Request(input, init);
          storeCalls.push({ url: req.url, auth: req.headers.get("Authorization"), method: req.method });
          return Response.json({ ok: true, seq: 1 });
        },
      } as unknown as Fetcher,
      LAYERFS_STORE_TOKEN: "master-store-token",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
    } as unknown as Env;

    expect(layerfsConfigured(env)).toBe(true);
    const storeKeyA = layerfsStoreKey("owner");
    const storeKeyB = layerfsStoreKey("group:123");
    const credsA = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey: storeKeyA,
      origin: "https://joule.example",
      nowMs: Date.now(),
    });

    const okRes = await handleLayerfsGateway(
      new Request(`${credsA.storeBaseUrl}/stores/${storeKeyA}/v1/health`, {
        headers: { Authorization: `Bearer ${credsA.storeToken}` },
      }),
      env,
    );
    expect(okRes?.status).toBe(200);
    expect(storeCalls).toEqual([
      {
        url: `https://layerfs-store.internal/stores/${storeKeyA}/v1/health`,
        auth: "Bearer master-store-token",
        method: "GET",
      },
    ]);

    const reject = async (token: string, storeKey: string, code: string) => {
      const res = await handleLayerfsGateway(new Request(`${credsA.storeBaseUrl}/stores/${storeKey}/v1/health`, {
        headers: { Authorization: `Bearer ${token}` },
      }), env);
      expect(res?.status).toBe(401);
      expect(await res?.json()).toMatchObject({ error: { code } });
    };
    const forge = (token: string) => token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
    for (const role of ["admin", "ro"] as const) {
      const config = { signingKey: env.LAYERFS_SIGNING_KEY!, storeKey: storeKeyA, origin: "https://joule.example", scope: { role } };
      const valid = await mintLayerfsCredentials(config);
      const expired = await mintLayerfsCredentials({ ...config, nowMs: 1_000_000 });
      await reject(valid.storeToken, storeKeyB, "token_store_mismatch");
      await reject(expired.storeToken, storeKeyA, "token_expired");
      await reject(forge(valid.storeToken), storeKeyA, "token_invalid");
      await reject(forge(valid.storeToken), storeKeyB, "token_invalid");
      await reject(forge(expired.storeToken), storeKeyA, "token_invalid");
      await reject(valid.storeToken + ".extra", storeKeyA, "token_invalid");
    }
    await reject(credsA.storeToken.replace(`.${storeKeyA}.`, `.${storeKeyA}.0`), storeKeyA, "token_invalid");
    expect(storeCalls).toHaveLength(1);

    const unconfiguredRes = await handleLayerfsGateway(
      new Request(`${credsA.storeBaseUrl}/stores/${storeKeyA}/v1/health`),
      { ASSETS: env.ASSETS } as Env,
    );
    expect(unconfiguredRes?.status).toBe(503);
  });

  it("limits expired Store tokens to owned live mount teardown for 30 minutes and omits piggybacked changes", async () => {
    const storeKey = layerfsStoreKey("teardown");
    const stackId = "31" + "ab".repeat(16), branch = "sa-test", branchId = deriveLayerfsBranchId(stackId, branch);
    const config = { storeKey, origin: "https://joule.example", signingKey: "signing-key", ttlMs: 180_000 };
    const live = "aa".repeat(16), foreign = "bb".repeat(16), removal = "cc".repeat(16), project = "dd".repeat(16);
    const entries = [live, foreign, removal, project].map((op_id, i) => ({
      seq: i + 1, kind: "gc_register", payload: {
        op_id, state: "live", kind: op_id === removal ? "removal" : "mount", scope_kind: op_id === project ? "project" : "branch",
        scope_id: op_id === foreign ? deriveLayerfsBranchId(stackId, "work") : branchId, branch, project_id: stackId,
      },
    }));
    const history = vi.fn(async (req: Request) => {
      const { op } = await req.json() as { op: string };
      const text = JSON.stringify({ op, result: { change_entries: [] }, change_entries: entries });
      return new Response(text, { headers: { "content-type": "application/json", "content-length": String(text.length) } });
    });
    let unavailable = false;
    const env = {
      LAYERFS_SIGNING_KEY: config.signingKey, LAYERFS_STORE_TOKEN: "store-token",
      LAYERFS_STORE: { async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init);
        expect(req.headers.get("authorization")).toBe("Bearer store-token");
        const path = new URL(req.url).pathname;
        if (unavailable) return new Response(null, { status: 503 });
        if (path.endsWith("/v1/open")) return Response.json({ head_seq: entries.length, incarnation: 1 });
        if (path.endsWith("/v1/sync")) return Response.json({ head_seq: entries.length, incarnation: 1, entries, has_more: false, reset_required: false });
        return history(req);
      } },
    } as unknown as Env;
    const call = async (token: string, op = "gc_release", op_id = live, path = "history/op", method = "POST") =>
      (await handleLayerfsGateway(new Request(`${config.origin}/_internal/layerfs/stores/${storeKey}/v1/${path}`, {
        method, headers: { Authorization: `Bearer ${token}` }, body: method === "GET" ? undefined : JSON.stringify({ op, op_id }),
      }), env))!;
    const reject = async (...args: Parameters<typeof call>) => {
      const res = await call(...args);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "token_expired" } });
    };
    const fresh = await mintLayerfsCredentials(config);
    expect(await (await call(fresh.storeToken)).json()).toHaveProperty("change_entries", entries);
    for (const role of ["admin", "branch_rw", "ro"] as const) {
      const scope = { role, stackId, branch, branchId };
      const mint = (age: number) => mintLayerfsCredentials({ ...config, scope, nowMs: Date.now() - config.ttlMs - age });
      const { storeToken } = await mint(29 * 60_000);
      await reject((await mint(30 * 60_000)).storeToken);
      for (const path of ["sync", "snapshot", "history/op"]) await reject(storeToken, "gc_release", live, path, "GET");
      for (const path of ["open", "commit/fused", "lease/heartbeat", "history/op?extra=1"]) await reject(storeToken, "gc_release", live, path);
      for (const op of ["gc_register_mount", "gc_register", "commit_branch", "merge_into_branch", "fork", "reserve_inodes"]) await reject(storeToken, op);
      for (const op of ["gc_release", "gc_mark_uncertain"]) {
        for (const id of ["invalid", "ff".repeat(16), removal, project]) await reject(storeToken, op, id);
        if (role !== "admin") await reject(storeToken, op, foreign);
        const res = await call(storeToken, op);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(JSON.parse(text)).toEqual({ op, result: { change_entries: [] } });
        expect(res.headers.get("content-length") ?? String(text.length)).toBe(String(text.length));
      }
      entries[0]!.payload.state = "uncertain";
      await reject(storeToken);
      entries[0]!.payload.state = "live";
      unavailable = true;
      const failed = await call(storeToken);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({ error: { code: "store_unavailable" } });
      unavailable = false;
    }
    expect(history).toHaveBeenCalledTimes(7);
  });

  it("enforces SigV4, prefix confinement, Range GET, max object cap, and store quota on R2 proxy", async () => {
    const { bucket } = createMockBucket();
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE: { fetch: async () => Response.json({ ok: true }) } as unknown as Fetcher,
      LAYERFS_STORE_TOKEN: "master-store-token",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_MAX_BYTES: "32",
    } as unknown as Env;
    const storeKeyA = layerfsStoreKey("owner");
    const storeKeyB = layerfsStoreKey("other");
    const credsA = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey: storeKeyA,
      origin: "https://joule.example",
    });

    const packKeyA = `${layerfsR2Prefix(storeKeyA)}packs/abc`;
    const putReq = signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`,
      body: "hello-world!",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
      extraHeaders: { "content-type": "application/octet-stream" },
    });
    const putRes = await handleLayerfsGateway(putReq, env);
    expect(putRes?.status).toBe(200);

    const headRes = await handleLayerfsGateway(signS3Request({
      method: "HEAD",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(headRes?.status).toBe(200);
    expect(headRes?.headers.get("Content-Length")).toBe("12");

    const rangeRes = await handleLayerfsGateway(signS3Request({
      method: "GET",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
      extraHeaders: { Range: "bytes=6-10" },
    }), env);
    expect(rangeRes?.status).toBe(206);
    expect(rangeRes?.headers.get("Content-Range")).toBe("bytes 6-10/12");
    expect(await rangeRes?.text()).toBe("world");

    const listRes = await handleLayerfsGateway(signS3Request({
      method: "GET",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}?prefix=${encodeURIComponent(layerfsR2Prefix(storeKeyA))}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(listRes?.status).toBe(200);
    expect(await listRes?.text()).toContain(packKeyA);

    const escapeListRes = await handleLayerfsGateway(signS3Request({
      method: "GET",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}?prefix=${encodeURIComponent(layerfsR2Prefix(storeKeyB))}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(escapeListRes?.status).toBe(403);

    const escapePutRes = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyB)}packs/hack`,
      body: "x",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(escapePutRes?.status).toBe(403);

    const wrongBucketRes = await handleLayerfsGateway(signS3Request({
      method: "GET",
      url: `${credsA.r2Endpoint}/wrong-bucket/${packKeyA}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(wrongBucketRes?.status).toBe(404);

    const quotaRes = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyA)}packs/overflow`,
      body: "12345678901234567890123",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(quotaRes?.status).toBe(507);

    // Unauthenticated large PUT is rejected with 403 before buffering/consuming any body bytes
    let bodyPulled = false;
    const unauthStream = new ReadableStream({
      pull(controller) {
        bodyPulled = true;
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const unauthLargeReq = new Request(`${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`, {
      method: "PUT",
      headers: { "Content-Length": String(LAYERFS_MAX_OBJECT_BYTES + 1) },
      body: unauthStream,
      duplex: "half",
    } as RequestInit);
    expect((await handleLayerfsGateway(unauthLargeReq, env))?.status).toBe(403);
    expect(unauthLargeReq.bodyUsed).toBe(false);
    expect(bodyPulled).toBe(false);

    // Authenticated oversized PUT is rejected with 413 before buffering beyond 64 MiB
    const signedLarge = signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`,
      body: "x",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    });
    const authLargeHeaders = new Headers(signedLarge.headers);
    authLargeHeaders.set("Content-Length", String(LAYERFS_MAX_OBJECT_BYTES + 1));
    const authLargeReq = new Request(signedLarge.url, {
      method: "PUT",
      headers: authLargeHeaders,
      body: "x",
    });
    expect((await handleLayerfsGateway(authLargeReq, env))?.status).toBe(413);

    // Malformed percent-encoding returns 400 (never throws URIError 500)
    expect((await handleLayerfsGateway(new Request(`${credsA.storeBaseUrl}/stores/%ZZ/v1/health`), env))?.status).toBe(400);
    expect((await handleLayerfsGateway(new Request(`${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/%ZZ`), env))?.status).toBe(400);

    expect(await computeLayerfsUsage(bucket, storeKeyA)).toEqual({ objects: 1, bytes: 12, truncated: false });

    const delRes = await handleLayerfsGateway(signS3Request({
      method: "DELETE",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${packKeyA}`,
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(delRes?.status).toBe(204);
    expect(await computeLayerfsUsage(bucket, storeKeyA)).toEqual({ objects: 0, bytes: 0, truncated: false });
  });

  async function readFixture() {
    const { bucket } = createMockBucket();
    const quota = createNodeQuotaNamespace(bucket);
    const storeKey = layerfsStoreKey("shared");
    const signingKey = "signing-secret-key";
    const env = { ASSETS: bucket, LAYERFS_QUOTA: quota.namespace, LAYERFS_SIGNING_KEY: signingKey } as Env;
    const options = { signingKey, storeKey, origin: "https://joule.example" };
    const owner = await mintLayerfsCredentials(options);
    const borrower = await mintLayerfsCredentials({ ...options, scope: { role: "ro" } });
    const key = `${owner.r2Prefix}packs/data`;
    await bucket.put(key, "hello-world!");
    const get = (creds = owner, path = `/${key}`, range?: string) => signS3Request({
      method: "GET",
      url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}${path}`,
      accessKey: creds.r2AccessKey,
      secretKey: creds.r2SecretKey,
      extraHeaders: range ? { Range: range } : {},
    });
    const ledger = quota.getLedger(storeKey);
    const summary = () => ledger.summary({ storeKey, maxBytes: 100 });
    return { env, owner, borrower, key, get, ledger, summary };
  }

  it("counts whole and clamped range reads once per request in the shared Store ledger", async () => {
    const { env, owner, borrower, key, get, summary } = await readFixture();
    const before = await summary();
    const whole = await handleLayerfsGateway(get(), env);
    expect(whole?.status).toBe(200);
    expect(whole?.headers.get("Content-Length")).toBe("12");
    expect(await whole?.text()).toBe("hello-world!");
    const single = await handleLayerfsGateway(get(owner, `/${key}`, "bytes=0-0"), env);
    expect(single?.status).toBe(206);
    expect(await single?.text()).toBe("h");
    const range = await handleLayerfsGateway(get(borrower, `/${key}`, "bytes=6-99"), env);
    expect(range?.status).toBe(206);
    expect(range?.headers.get("Content-Range")).toBe("bytes 6-11/12");
    expect(range?.headers.get("Content-Length")).toBe("6");
    expect(await range?.text()).toBe("world!");
    expect(await summary()).toEqual({
      ...before,
      metrics: { ...before.metrics, getRequests: 1, getBytes: 12, rangeGetRequests: 2, rangeGetBytes: 7 },
    });
  });

  it("excludes LIST, missing objects and invalid ranges from successful reads", async () => {
    const { env, owner, key, get, summary } = await readFixture();
    const before = await summary();
    expect((await handleLayerfsGateway(get(owner, `?prefix=${encodeURIComponent(owner.r2Prefix)}`), env))?.status).toBe(200);
    expect((await handleLayerfsGateway(get(owner, `/${key}-missing`), env))?.status).toBe(404);
    expect((await handleLayerfsGateway(get(owner, `/${key}-missing`, "bytes=0-1"), env))?.status).toBe(404);
    expect((await handleLayerfsGateway(get(owner, `/${key}`, "bytes=12-13"), env))?.status).toBe(416);
    expect(await summary()).toEqual(before);
  });

  it("streams reads before background accounting finishes and tolerates telemetry errors", async () => {
    const { env, get, ledger } = await readFixture();
    const pending = Promise.withResolvers<void>();
    const waitUntil = vi.fn<(task: Promise<void>) => void>();
    vi.spyOn(ledger, "recordRead").mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("unavailable"));
    const response = await handleLayerfsGateway(get(), env, { waitUntil } as unknown as ExecutionContext);
    expect(await response?.text()).toBe("hello-world!");
    expect(waitUntil).toHaveBeenCalledTimes(1);
    pending.reject(new Error("unavailable"));
    await expect(waitUntil.mock.calls[0]![0]).resolves.toBeUndefined();
    expect(await (await handleLayerfsGateway(get(), env))?.text()).toBe("hello-world!");
  });

  it("upgrades legacy Store metrics once and preserves counters across restarts", async () => {
    const { bucket } = createMockBucket();
    const sql = createNodeSqlStorage();
    const storeKey = layerfsStoreKey("legacy");
    const input = { storeKey, maxBytes: 100, skipAutoReconcile: true };
    await new LayerfsQuotaLedger(sql, bucket).summary(input);
    sql.exec("UPDATE store_metrics SET put_requests = 7");
    for (const name of ["get_requests", "get_bytes", "range_get_requests", "range_get_bytes"]) {
      sql.exec(`ALTER TABLE store_metrics DROP COLUMN ${name}`);
    }
    const ledger = new LayerfsQuotaLedger(sql, bucket);
    const before = await ledger.summary(input);
    expect(before.metrics).toMatchObject({ putRequests: 7, getRequests: 0, getBytes: 0, rangeGetRequests: 0, rangeGetBytes: 0 });
    await ledger.recordRead({ storeKey, kind: "get", bytes: 4.9 });
    await ledger.recordRead({ storeKey, kind: "get", bytes: -10 });
    await ledger.recordRead({ storeKey, kind: "range_get", bytes: 3 });
    await expect(ledger.recordRead({ storeKey: layerfsStoreKey("other"), kind: "get", bytes: 1 })).rejects.toThrow("store_key_mismatch");
    expect(await new LayerfsQuotaLedger(sql, bucket).summary(input)).toEqual({
      ...before,
      metrics: { ...before.metrics, getRequests: 2, getBytes: 4, rangeGetRequests: 1, rangeGetBytes: 3 },
    });
  });

  it("eliminates per-PUT full LIST scans after initial bootstrap and isolates per-store budgets", async () => {
    const { bucket, calls } = createMockBucket({ listPageSize: 2 });
    const quota = createNodeQuotaNamespace(bucket, { maxPages: 20, pageLimit: 2 });
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: quota.namespace,
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_MAX_BYTES: "25",
    } as unknown as Env;

    const storeKeyA = layerfsStoreKey("store-a");
    const storeKeyB = layerfsStoreKey("store-b");
    const credsA = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey: storeKeyA, origin: "https://joule.example" });
    const credsB = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey: storeKeyB, origin: "https://joule.example" });

    // Pre-seed existing Store A with 10 objects (1 byte each = 10 B across 5 pages)
    for (let i = 0; i < 10; i++) {
      await bucket.put(`${layerfsR2Prefix(storeKeyA)}packs/seed-${i}`, new Uint8Array([1]));
    }
    calls.list = 0;
    calls.head = 0;
    calls.put = 0;

    // First PUT initializes Store A ledger via bounded LIST scan (5 pages)
    const firstRes = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyA)}packs/w0`,
      body: "12345",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(firstRes?.status).toBe(200);
    expect(firstRes?.headers.get("X-Layerfs-Quota-Status")).toBe("ready");
    expect(firstRes?.headers.get("X-Layerfs-Storage-Requests")).toBe("list=5,pages=5,head=1,put=1,delete=0");
    expect(firstRes?.headers.get("Server-Timing")).toContain("quota;dur=");
    expect(calls.list).toBe(5);

    // Steady-state writes execute 0 LIST calls regardless of object count
    for (let i = 1; i <= 5; i++) {
      const res = await handleLayerfsGateway(signS3Request({
        method: "PUT",
        url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyA)}packs/w${i}`,
        body: "ab",
        accessKey: credsA.r2AccessKey,
        secretKey: credsA.r2SecretKey,
      }), env);
      expect(res?.status).toBe(200);
      expect(res?.headers.get("X-Layerfs-Storage-Requests")).toBe("list=0,pages=0,head=1,put=1,delete=0");
    }
    expect(calls.list).toBe(5); // Unchanged!
    expect(calls.head).toBe(6);
    expect(calls.put).toBe(6);

    // Store A is at 10 + 5 + 10 = 25/25 bytes; next write fails 507 without impacting Store B
    const fullA = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${credsA.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyA)}packs/over`,
      body: "x",
      accessKey: credsA.r2AccessKey,
      secretKey: credsA.r2SecretKey,
    }), env);
    expect(fullA?.status).toBe(507);

    const okB = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${credsB.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${layerfsR2Prefix(storeKeyB)}packs/b1`,
      body: "1234567890",
      accessKey: credsB.r2AccessKey,
      secretKey: credsB.r2SecretKey,
    }), env);
    expect(okB?.status).toBe(200);
    const sumA = await quota.getLedger(storeKeyA).summary({ storeKey: storeKeyA, maxBytes: 25 });
    const sumB = await quota.getLedger(storeKeyB).summary({ storeKey: storeKeyB, maxBytes: 25 });
    expect({ objects: sumA.objects, bytes: sumA.bytes, reserved: sumA.reservedBytes }).toEqual({ objects: 16, bytes: 25, reserved: 0 });
    expect({ objects: sumB.objects, bytes: sumB.bytes, reserved: sumB.reservedBytes }).toEqual({ objects: 1, bytes: 10, reserved: 0 });
  });

  it("prevents concurrent quota overruns, serializes same-key overwrites, and allows duplicate writes at capacity", async () => {
    const { bucket, store } = createMockBucket({ headDelayMs: 4, putDelayMs: 8 });
    const quota = createNodeQuotaNamespace(bucket);
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: quota.namespace,
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_MAX_BYTES: "30",
    } as unknown as Env;
    const storeKey = layerfsStoreKey("concurrent");
    const creds = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example" });
    const prefix = layerfsR2Prefix(storeKey);

    // Warm up initialization
    await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 30 });

    // 1. Concurrent writes on distinct keys approaching 30B limit (3 x 15B): at most 2 succeed, total <= 30B
    const concurrentResults = await Promise.all([
      handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/k1`, body: "a".repeat(15), accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env),
      handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/k2`, body: "b".repeat(15), accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env),
      handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/k3`, body: "c".repeat(15), accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env),
    ]);
    const statuses = concurrentResults.map(r => r?.status).sort();
    expect(statuses).toEqual([200, 200, 507]);
    const actualAfterRace = [...store.values()].reduce((s, e) => s + e.data.byteLength, 0);
    expect(actualAfterRace).toBe(30);
    let summary = await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 30 });
    expect({ objects: summary.objects, bytes: summary.bytes, reserved: summary.reservedBytes }).toEqual({ objects: 2, bytes: 30, reserved: 0 });

    // 2. Duplicate PUT at 100% capacity (30/30B) on existing key succeeds cleanly without false 507
    const winningKey = concurrentResults[0]?.status === 200 ? `${prefix}packs/k1` : `${prefix}packs/k2`;
    const dupRes = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${winningKey}`,
      body: "d".repeat(15),
      accessKey: creds.r2AccessKey,
      secretKey: creds.r2SecretKey,
    }), env);
    expect(dupRes?.status).toBe(200);

    // 3. Same-key shrink (15 -> 5) frees 10B for another key, and concurrent same-key overwrites stay exact
    const shrinkRes = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${winningKey}`,
      body: "s".repeat(5),
      accessKey: creds.r2AccessKey,
      secretKey: creds.r2SecretKey,
    }), env);
    expect(shrinkRes?.status).toBe(200);
    summary = await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 30 });
    expect(summary.bytes).toBe(20);

    // Concurrent overwrites on the same key (5 -> 12 and 5 -> 3) serialize cleanly and match actual R2 size
    const sameKeyRes = await Promise.all([
      handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${winningKey}`, body: "x".repeat(12), accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env),
      handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${winningKey}`, body: "y".repeat(3), accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env),
    ]);
    expect(sameKeyRes.map(r => r?.status)).toEqual([200, 200]);
    const actualSameKey = [...store.values()].reduce((s, e) => s + e.data.byteLength, 0);
    summary = await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 30 });
    expect(summary.bytes).toBe(actualSameKey);
    expect(summary.objects).toBe(store.size);
    expect(summary.reservedBytes).toBe(0);
  });

  it("releases reservation on definitive upload failure and fails closed on unknown outcomes & service outages", async () => {
    let putBehavior: "ok" | "fail_before_write" | "write_then_throw" = "ok";
    let headShouldFail = false;
    let listShouldFail = false;
    const { bucket, calls } = createMockBucket({
      onList: async () => {
        if (listShouldFail) throw new Error("r2_list_down");
      },
      onHead: async () => {
        if (headShouldFail) throw new Error("r2_head_down");
      },
      onPut: async (_key, _bytes, write) => {
        if (putBehavior === "fail_before_write") throw new Error("r2_put_rejected");
        if (putBehavior === "write_then_throw") {
          write();
          throw new Error("r2_put_timeout");
        }
        write();
      },
    });
    const quota = createNodeQuotaNamespace(bucket);
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: quota.namespace,
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_MAX_BYTES: "20",
    } as unknown as Env;
    const storeKey = layerfsStoreKey("failures");
    const creds = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example" });
    const prefix = layerfsR2Prefix(storeKey);

    // Seed 10B via normal PUT (initializes via 1 LIST)
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/base`, body: "0123456789", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env))?.status).toBe(200);
    const baselineLists = calls.list;

    // 1. Definitive failure before R2 write -> 503, reservation released with 0 LISTs, valid 10B write succeeds
    putBehavior = "fail_before_write";
    const failRes = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/fail1`, body: "abcdefghij", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env);
    expect(failRes?.status).toBe(503);
    expect(calls.list).toBe(baselineLists);
    let summary = await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 20 });
    expect({ status: summary.status, bytes: summary.bytes, reserved: summary.reservedBytes }).toEqual({ status: "ready", bytes: 10, reserved: 0 });

    // 2. Put wrote 6B then threw while error-probe HEAD failed -> unknown outcome locks reservation and prevents quota relaxation
    let failNextHead = false;
    const { bucket: bUnknown, calls: uCalls } = createMockBucket({
      onList: async () => {
        if (listShouldFail) throw new Error("r2_list_down");
      },
      onHead: async () => {
        if (headShouldFail || failNextHead) {
          failNextHead = false;
          throw new Error("r2_head_down");
        }
      },
      onPut: async (_key, _bytes, write) => {
        if (putBehavior === "fail_before_write") throw new Error("r2_put_rejected");
        if (putBehavior === "write_then_throw") {
          write();
          failNextHead = true;
          throw new Error("r2_put_timeout");
        }
        write();
      },
    });
    const qUnknown = createNodeQuotaNamespace(bUnknown);
    const envUnknown = { ...env, ASSETS: bUnknown, LAYERFS_QUOTA: qUnknown.namespace };
    putBehavior = "ok";
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/base`, body: "0123456789", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), envUnknown))?.status).toBe(200);

    putBehavior = "write_then_throw";
    const unknownRes = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/maybe`, body: "123456", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), envUnknown);
    expect(unknownRes?.status).toBe(503);
    expect(unknownRes?.headers.get("X-Layerfs-Quota-Status")).toBe("reconcile_required");

    // While R2 LIST is down, unknown outcome keeps reservation locked and refuses to relax quota
    listShouldFail = true;
    putBehavior = "ok";
    const blockedWhileDown = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/next`, body: "12345", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), envUnknown);
    expect(blockedWhileDown?.status).toBe(503);

    // Once R2 recovers, next PUT reconciles automatically; actual R2 is 16B so +5B=21 > 20 -> 507, while +4B=20 <= 20 -> 200
    listShouldFail = false;
    const overAfterReconcile = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/next`, body: "12345", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), envUnknown);
    expect(overAfterReconcile?.status).toBe(507);
    const okAfterReconcile = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/next`, body: "1234", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), envUnknown);
    expect(okAfterReconcile?.status).toBe(200);
    summary = await qUnknown.getLedger(storeKey).summary({ storeKey, maxBytes: 20 });
    expect({ status: summary.status, bytes: summary.bytes, driftBytes: summary.driftBytes }).toEqual({ status: "ready", bytes: 20, driftBytes: 6 });
    expect(uCalls.list).toBeGreaterThanOrEqual(2);

    // 4. Write-then-throw with working HEAD probe settles via committed_on_probe without waiting for reconcile
    const { bucket: b2 } = createMockBucket({
      onPut: async (_k, _b, write) => {
        write();
        throw new Error("timeout_after_write");
      },
    });
    const q2 = createNodeQuotaNamespace(b2);
    const env2 = { ...env, ASSETS: b2, LAYERFS_QUOTA: q2.namespace, LAYERFS_MAX_BYTES: "15" } as unknown as Env;
    const probeRes = await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/p1`, body: "1234567890", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), env2);
    expect(probeRes?.status).toBe(503);
    const sum2 = await q2.getLedger(storeKey).summary({ storeKey, maxBytes: 15 });
    expect({ status: sum2.status, bytes: sum2.bytes, objects: sum2.objects }).toEqual({ status: "ready", bytes: 10, objects: 1 });

    // 5. Missing/broken quota DO binding fails closed with 503 on both PUT and DELETE
    const noQuotaEnv = { ...env, LAYERFS_QUOTA: undefined } as unknown as Env;
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/x`, body: "1", accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), noQuotaEnv))?.status).toBe(503);
    expect((await handleLayerfsGateway(signS3Request({ method: "DELETE", url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/x`, accessKey: creds.r2AccessKey, secretKey: creds.r2SecretKey }), noQuotaEnv))?.status).toBe(503);
  });

  it("handles small-page truncation fail-closed, DELETE recovery, purge generation fencing, restart recovery, and periodic alarm reconciliation", async () => {
    let nowMs = 1_000_000;
    const { bucket, store } = createMockBucket({ listPageSize: 2 });
    const quota = createNodeQuotaNamespace(bucket, {
      maxPages: 2,
      pageLimit: 2,
      leaseTtlMs: 200,
      reconcileIntervalMs: 5_000,
      now: () => nowMs,
    });
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: quota.namespace,
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_MAX_BYTES: "100",
    } as unknown as Env;
    const storeKey = layerfsStoreKey("trunc-and-recover");
    const creds = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example" });
    const prefix = layerfsR2Prefix(storeKey);

    // Seed 5 objects x 4B = 20B (< maxBytes 100B, yet exceeds maxPages=2 * pageLimit=2 = 4 objects)
    for (let i = 0; i < 5; i++) {
      await bucket.put(`${prefix}packs/obj-${i}`, new Uint8Array([1, 2, 3, 4]));
    }

    // Truncated scan MUST fail closed (507) even though partial bytes (16) < maxBytes (100)
    const truncPut = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/new`,
      body: "abcd",
      accessKey: creds.r2AccessKey,
      secretKey: creds.r2SecretKey,
    }), env);
    expect(truncPut?.status).toBe(507);
    expect(truncPut?.headers.get("X-Layerfs-Quota-Status")).toBe("truncated");

    // DELETE 2 objects via S3 gateway (5 -> 3 objects); next PUT reconciles and succeeds!
    for (let i = 0; i < 2; i++) {
      const delRes = await handleLayerfsGateway(signS3Request({
        method: "DELETE",
        url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/obj-${i}`,
        accessKey: creds.r2AccessKey,
        secretKey: creds.r2SecretKey,
      }), env);
      expect(delRes?.status).toBe(204);
    }
    const recoveredPut = await handleLayerfsGateway(signS3Request({
      method: "PUT",
      url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/new`,
      body: "abcd",
      accessKey: creds.r2AccessKey,
      secretKey: creds.r2SecretKey,
    }), env);
    expect(recoveredPut?.status).toBe(200);
    expect(recoveredPut?.headers.get("X-Layerfs-Quota-Status")).toBe("ready");

    // Simulate out-of-band R2 write (drift) + periodic alarm reconciliation
    quota.getLedger(storeKey).setScanBounds({ maxPages: 10, pageLimit: 2 });
    await bucket.put(`${prefix}packs/external-gc`, new Uint8Array(10));
    nowMs += 6_000;
    const alarmRes = await quota.getLedger(storeKey).onAlarm();
    expect(alarmRes?.reconciled).toBe(true);
    let summary = await quota.getLedger(storeKey).summary({ storeKey, maxBytes: 100 });
    expect(summary.bytes).toBe(26); // 3*4 + 4 + 10
    expect(summary.objects).toBe(5);
    expect(summary.driftBytes).toBe(10);
    expect(summary.driftObjects).toBe(1);

    // Simulate DO restart with an in-flight lease left open (worker crashed before commitPut)
    const ledger = quota.getLedger(storeKey);
    const leaked = await ledger.reservePut({
      storeKey,
      objectKey: `${prefix}packs/crashed`,
      newBytes: 70,
      maxBytes: 100,
      leaseTtlMs: 200,
    });
    expect(leaked.ok).toBe(true);

    // Restart DO over the same persisted SQLite DB while lease has not expired yet
    const restarted = quota.restartLedger(storeKey, {
      maxPages: 10,
      pageLimit: 2,
      leaseTtlMs: 200,
      reconcileIntervalMs: 5_000,
      now: () => nowMs,
    });
    const blockedByRestartedLease = await restarted.reservePut({
      storeKey,
      objectKey: `${prefix}packs/other`,
      newBytes: 10, // 26 + 70 + 10 = 106 > 100
      maxBytes: 100,
    });
    expect(blockedByRestartedLease.ok).toBe(false);

    // Advance past lease TTL -> alarm promotes expired lease to unknown and reconciles actual R2 (26B)
    nowMs += 300;
    const healed = await restarted.onAlarm();
    expect(healed?.reconciled).toBe(true);
    summary = await restarted.summary({ storeKey, maxBytes: 100 });
    expect({ status: summary.status, bytes: summary.bytes, reserved: summary.reservedBytes }).toEqual({
      status: "ready",
      bytes: 26,
      reserved: 0,
    });

    // Purge with generation++ fences in-flight pre-purge leases
    const prePurgeLease = await restarted.reservePut({
      storeKey,
      objectKey: `${prefix}packs/pre-purge`,
      newBytes: 5,
      maxBytes: 100,
    });
    expect(prePurgeLease.ok).toBe(true);
    if (!prePurgeLease.ok) throw new Error("unreachable");

    const delStats = await deleteLayerfsObjectsWithStats(bucket, storeKey, { maxPages: 10, pageLimit: 2 });
    expect(delStats.deleted).toBe(5);
    expect(store.size).toBe(0);
    const purged = await restarted.markPurged({
      storeKey,
      truncated: delStats.truncated,
      listCalls: delStats.listCalls,
      listPages: delStats.listPages,
      listMs: delStats.listMs,
      deleteCalls: delStats.deleteCalls,
      deleteMs: delStats.deleteMs,
    });
    expect(purged.status).toBe("ready");
    expect(purged.generation).toBeGreaterThan(prePurgeLease.generation);

    // Stale commit from pre-purge generation triggers reconcile_required rather than corrupting post-purge bytes
    const staleCommit = await restarted.commitPut({
      storeKey,
      leaseId: prePurgeLease.leaseId,
      generation: prePurgeLease.generation,
      putMs: 1,
    });
    expect(staleCommit.staleGeneration).toBe(true);
    expect(staleCommit.status).toBe("reconcile_required");
    summary = await restarted.summary({ storeKey, maxBytes: 100 });
    expect({ status: summary.status, bytes: summary.bytes, objects: summary.objects }).toEqual({
      status: "ready",
      bytes: 0,
      objects: 0,
    });
  });

  it("re-reads store state/lease after settlePutAfterError HEAD and fences ultra-late commits after reconcile clears unknown leases", async () => {
    const storeKey = layerfsStoreKey("review-races");
    const prefix = layerfsR2Prefix(storeKey);
    const probeKey = `${prefix}packs/probe`;
    const siblingKey = `${prefix}packs/sibling`;
    const purgeRaceKey = `${prefix}packs/purge-race`;

    let nowMs = 10_000;
    let onProbeHead: (() => Promise<void>) | null = null;
    const { store, bucket } = createMockBucket({
      onHead: async key => {
        if ((key === probeKey || key === purgeRaceKey) && onProbeHead) {
          const hook = onProbeHead;
          onProbeHead = null;
          await hook();
        }
      },
    });
    const quota = createNodeQuotaNamespace(bucket, {
      leaseTtlMs: 500,
      now: () => nowMs,
    });
    const ledger = quota.getLedger(storeKey);

    // Bootstrap empty store
    expect((await ledger.summary({ storeKey, maxBytes: 200 })).status).toBe("ready");

    // 1) Cross-key commitPut while settlePutAfterError awaits R2 HEAD must not be overwritten
    const probeLease = await ledger.reservePut({ storeKey, objectKey: probeKey, newBytes: 15, maxBytes: 200 });
    const siblingLease = await ledger.reservePut({ storeKey, objectKey: siblingKey, newBytes: 25, maxBytes: 200 });
    expect(probeLease.ok && siblingLease.ok).toBe(true);
    if (!probeLease.ok || !siblingLease.ok) throw new Error("unreachable");

    // Simulate both writes actually landing in R2 while probeKey triggers settlePutAfterError
    store.set(probeKey, {
      data: new Uint8Array(15),
      httpEtag: '"probe"',
      uploaded: new Date(nowMs),
      customMetadata: {},
      contentType: "application/octet-stream",
    });
    store.set(siblingKey, {
      data: new Uint8Array(25),
      httpEtag: '"sibling"',
      uploaded: new Date(nowMs),
      customMetadata: {},
      contentType: "application/octet-stream",
    });

    onProbeHead = async () => {
      const siblingCommit = await ledger.commitPut({
        storeKey,
        leaseId: siblingLease.leaseId,
        generation: siblingLease.generation,
        putMs: 1,
      });
      expect(siblingCommit.bytes).toBe(25);
    };

    const settled = await ledger.settlePutAfterError({
      storeKey,
      leaseId: probeLease.leaseId,
      generation: probeLease.generation,
      putMs: 3,
    });
    expect(settled.outcome).toBe("committed_on_probe");

    const afterSiblingAndProbe = await ledger.summary({ storeKey, maxBytes: 200, skipAutoReconcile: true });
    expect({ bytes: afterSiblingAndProbe.bytes, objects: afterSiblingAndProbe.objects, reserved: afterSiblingAndProbe.reservedBytes }).toEqual({
      bytes: 40,
      objects: 2,
      reserved: 0,
    });

    // 2) Concurrent markPurged while settlePutAfterError awaits HEAD must hit generation fence rather than restoring pre-purge bytes
    const purgeRaceLease = await ledger.reservePut({ storeKey, objectKey: purgeRaceKey, newBytes: 12, maxBytes: 200 });
    expect(purgeRaceLease.ok).toBe(true);
    if (!purgeRaceLease.ok) throw new Error("unreachable");

    onProbeHead = async () => {
      store.clear();
      await ledger.markPurged({ storeKey, truncated: false });
    };

    const staleSettle = await ledger.settlePutAfterError({
      storeKey,
      leaseId: purgeRaceLease.leaseId,
      generation: purgeRaceLease.generation,
      putMs: 2,
    });
    expect(staleSettle.outcome).toBe("unknown");
    expect(staleSettle.status).toBe("reconcile_required");
    const postPurgeSummary = await ledger.summary({ storeKey, maxBytes: 200 });
    expect({ status: postPurgeSummary.status, bytes: postPurgeSummary.bytes, objects: postPurgeSummary.objects }).toEqual({
      status: "ready",
      bytes: 0,
      objects: 0,
    });

    // 3) Reconcile clearing expired unknown leases increments generation so ultra-late commitPut triggers reconcile_required
    const slowLease = await ledger.reservePut({ storeKey, objectKey: `${prefix}packs/slow`, newBytes: 30, maxBytes: 200 });
    expect(slowLease.ok).toBe(true);
    if (!slowLease.ok) throw new Error("unreachable");

    nowMs += 600;
    const reconciled = await ledger.reconcile({ storeKey, force: true });
    expect(reconciled.reconciled).toBe(true);
    expect(reconciled.status).toBe("ready");
    expect(reconciled.generation).toBeGreaterThan(slowLease.generation);

    // Late R2 write completes and reports commitPut from pre-reconcile generation
    store.set(`${prefix}packs/slow`, {
      data: new Uint8Array(30),
      httpEtag: '"slow"',
      uploaded: new Date(nowMs),
      customMetadata: {},
      contentType: "application/octet-stream",
    });
    const ultraLate = await ledger.commitPut({
      storeKey,
      leaseId: slowLease.leaseId,
      generation: slowLease.generation,
      putMs: 4,
    });
    expect(ultraLate.staleGeneration).toBe(true);
    expect(ultraLate.status).toBe("reconcile_required");

    const recovered = await ledger.summary({ storeKey, maxBytes: 200 });
    expect({ status: recovered.status, bytes: recovered.bytes, objects: recovered.objects }).toEqual({
      status: "ready",
      bytes: 30,
      objects: 1,
    });
  });

  it("derives BLAKE3 digests and valid LayerFS branch identities deterministically", () => {
    const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
    expect(toHex(blake3(new Uint8Array(0)))).toBe("af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
    expect(toHex(blake3(new TextEncoder().encode("abc")))).toBe("6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
    expect(blake3(new Uint8Array(2500).fill(0x41)).length).toBe(32);

    const stackId = "31" + "ab".repeat(16);
    const branchId = deriveLayerfsBranchId(stackId, "sa-worker-1");
    expect(branchId).toMatch(/^11[0-9a-f]{32}$/);
    expect(deriveLayerfsBranchId(stackId.toUpperCase(), "sa-worker-1")).toBe(branchId);
    expect(() => deriveLayerfsBranchId("11" + "ab".repeat(16), "sa-worker-1")).toThrow("invalid_request");
    expect(() => deriveLayerfsBranchId(stackId, "bad/branch")).toThrow("invalid_request");

    const generated = subagentBranchName("01234567-89ab-cdef-0123-456789abcdef", 2);
    expect(isValidLayerfsBranchName(generated)).toBe(true);
    expect(generated.endsWith("-r2")).toBe(true);
    expect(generated.length).toBeLessThanOrEqual(63);

    const commitId = "12" + "ab".repeat(32);
    const layerId = "32" + "cd".repeat(32);
    expect(LAYERFS_COMMIT_ID_RE.test(commitId)).toBe(true);
    expect(LAYERFS_LAYER_ID_RE.test(layerId)).toBe(true);
    expect(isValidLayerfsCommitRef(commitId)).toBe(true);
    expect(isValidLayerfsCommitRef(layerId)).toBe(true);
    expect(isValidLayerfsCommitRef(commitId.slice(0, 8))).toBe(true);
    expect(isValidLayerfsCommitOrBranchRef(commitId)).toBe(true);
    expect(isValidLayerfsCommitOrBranchRef(layerId)).toBe(true);
    expect(isValidLayerfsBranchName(commitId)).toBe(false);
    expect(isValidLayerfsBranchName(layerId)).toBe(false);

    for (const badCommit of ["", "1234567", "0x" + commitId, commitId.toUpperCase(), commitId + "ff", "--expected", "-at", "../head", "work", "c_base"]) {
      expect(isValidLayerfsCommitRef(badCommit)).toBe(false);
    }
    for (const badBranch of ["", "-bad", "bad-", ".dot", "dot.", ".", "..", "z".repeat(64), "a/b", "Work"]) {
      expect(isValidLayerfsBranchName(badBranch)).toBe(false);
      expect(isValidLayerfsCommitOrBranchRef(badBranch)).toBe(false);
    }
    expect(isValidLayerfsBranchName("a".repeat(64))).toBe(false);
    expect(isValidLayerfsCommitRef("a".repeat(64))).toBe(true);
    expect(isValidLayerfsCommitOrBranchRef("a".repeat(64))).toBe(true);
    for (const goodBranch of ["a", "main", "work", "sa-worker-1", "a".repeat(63)]) {
      expect(isValidLayerfsBranchName(goodBranch)).toBe(true);
      expect(isValidLayerfsCommitOrBranchRef(goodBranch)).toBe(true);
    }
  });

  it("enforces readonly and single-branch ACLs across DO and R2 gateway proxies", async () => {
    const { bucket } = createMockBucket();
    const snapshot = Uint8Array.of(0x4c, 0x46, 0x53, 0x4e, 0x41, 0x50, 0x30, 0x31, 0, 0xff);
    const forwarded: Array<{ path: string; method: string; op?: string }> = [];
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = new Request(input, init);
          const url = new URL(req.url);
          let op: string | undefined;
          if (req.method === "POST") {
            const txt = await req.text().catch(() => "");
            try { op = (JSON.parse(txt) as { op?: string }).op; } catch {}
          }
          forwarded.push({ path: url.pathname, method: req.method, ...(op ? { op } : {}) });
          if (url.pathname.endsWith("/v1/snapshot") && url.searchParams.get("format") === "bin" && url.searchParams.get("seq") === "7") {
            return new Response(snapshot, { headers: { "Content-Type": "application/vnd.layerfs.snapshot; version=1" } });
          }
          return Response.json({ ok: true });
        },
      } as unknown as Fetcher,
      LAYERFS_STORE_TOKEN: "master-store-token",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
    } as unknown as Env;

    const storeKey = layerfsStoreKey("workspace:parent-do");
    const stackId = "31" + "12".repeat(16);
    const childBranch = subagentBranchName("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    const childBranchId = deriveLayerfsBranchId(stackId, childBranch);
    const parentBranchId = deriveLayerfsBranchId(stackId, "work");
    const siblingBranchId = deriveLayerfsBranchId(stackId, "sa-sibling");

    const roCreds = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey,
      origin: "https://joule.example",
      scope: { role: "ro", stackId, branch: childBranch, branchId: childBranchId },
    });
    const rwCreds = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey,
      origin: "https://joule.example",
      scope: { role: "branch_rw", stackId, branch: childBranch, branchId: childBranchId },
    });

    const callStore = (token: string, method: string, v1Path: string, body?: unknown) =>
      handleLayerfsGateway(
        new Request(`${roCreds.storeBaseUrl}/stores/${storeKey}${v1Path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
      );

    // Read-only token allows reads + non-release lease heartbeat, blocks every write/mutation endpoint
    expect((await callStore(roCreds.storeToken, "GET", "/v1/health"))?.status).toBe(200);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/open", { discover: true }))?.status).toBe(200);
    expect((await callStore(roCreds.storeToken, "GET", "/v1/sync?after_seq=0"))?.status).toBe(200);
    const binary = await callStore(roCreds.storeToken, "GET", "/v1/snapshot?seq=7&format=bin");
    expect(binary?.headers.get("Content-Type")).toBe("application/vnd.layerfs.snapshot; version=1");
    expect(new Uint8Array(await binary!.arrayBuffer())).toEqual(snapshot);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/lease/heartbeat", { lease_id: "l1", machine: "m", holder: "h" }))?.status).toBe(200);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/lease/heartbeat", { lease_id: "l1", release: true }))?.status).toBe(200);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/lease/heartbeat", { lease_id: "l-foreign", release: true }))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/commit/fused", { branch: childBranchId }))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/reserve", { packs: 1 }))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/publish", {}))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/lane/hold", {}))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/history/op", { op: "commit_branch", branch: childBranchId }))?.status).toBe(403);
    expect((await callStore(roCreds.storeToken, "POST", "/v1/gc/run", {}))?.status).toBe(403);

    // Branch RW token allows only its own branch commits / merges / metadata ops, rejects parent, sibling, main, and GC
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/commit/fused", { branch: childBranchId }))?.status).toBe(200);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/commit/fused", { branch: parentBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/commit/fused", { branch: siblingBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "commit_branch", branch: childBranchId }))?.status).toBe(200);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "commit_branch", branch: parentBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "merge_into_branch", branch: childBranchId }))?.status).toBe(200);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "merge_into_branch", branch: siblingBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "add_layer_with_root", branch: childBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "mark_branch_removed", branch: childBranchId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "mark_stack_deleted", stack: stackId }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "fork", stack: stackId, branch: siblingBranchId, name: "sa-sibling" }))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/history/op", { op: "record_file_digests", items: [] }))?.status).toBe(200);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/gc/run", {}))?.status).toBe(403);
    expect((await callStore(rwCreds.storeToken, "POST", "/v1/snapshot", {}))?.status).toBe(403);

    // R2 proxy: ro blocks PUT/DELETE; branch_rw enforces SHA-256 content-addressed packs and blocks overwrite/DELETE
    const prefix = layerfsR2Prefix(storeKey);
    const packBody = new TextEncoder().encode("pack-payload-immutable");
    const packDigest = createHash("sha256").update(packBody).digest("hex");
    const validPackKey = `${prefix}packs/${packDigest}`;
    const wrongPackKey = `${prefix}packs/${"0".repeat(64)}`;
    const snapshotKey = `${prefix}snapshots/0001.ndjson.gz`;

    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${roCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${validPackKey}`, body: packBody, accessKey: roCreds.r2AccessKey, secretKey: roCreds.r2SecretKey }), env))?.status).toBe(403);
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${rwCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${snapshotKey}`, body: packBody, accessKey: rwCreds.r2AccessKey, secretKey: rwCreds.r2SecretKey }), env))?.status).toBe(403);
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${rwCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${wrongPackKey}`, body: packBody, accessKey: rwCreds.r2AccessKey, secretKey: rwCreds.r2SecretKey }), env))?.status).toBe(403);
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${rwCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${validPackKey}`, body: packBody, accessKey: rwCreds.r2AccessKey, secretKey: rwCreds.r2SecretKey }), env))?.status).toBe(200);
    // Identical content-addressed pack re-upload returns 200 idempotently (no 409 Refused for LayerFS s3_to_persistence retries)
    expect((await handleLayerfsGateway(signS3Request({ method: "PUT", url: `${rwCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${validPackKey}`, body: packBody, accessKey: rwCreds.r2AccessKey, secretKey: rwCreds.r2SecretKey }), env))?.status).toBe(200);
    expect((await handleLayerfsGateway(signS3Request({ method: "DELETE", url: `${rwCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${validPackKey}`, accessKey: rwCreds.r2AccessKey, secretKey: rwCreds.r2SecretKey }), env))?.status).toBe(403);
    expect((await handleLayerfsGateway(signS3Request({ method: "GET", url: `${roCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${validPackKey}`, accessKey: roCreds.r2AccessKey, secretKey: roCreds.r2SecretKey }), env))?.status).toBe(200);
  });

  it("handles full isolated cold-mount HTTP sequence (connect -> gc_register_mount -> commit -> gc_release/uncertain) for branch_rw and ro while blocking cross-branch release", async () => {
    const { bucket } = createMockBucket();
    const storeKey = layerfsStoreKey("workspace:isolated-e2e");
    const prefix = layerfsR2Prefix(storeKey);
    const seedPack = new TextEncoder().encode("seed-pack-bytes");
    const seedDigest = createHash("sha256").update(seedPack).digest("hex");
    const seedPackKey = `${prefix}packs/${seedDigest}`;
    await bucket.put(seedPackKey, seedPack);

    const stackId = "31" + "12".repeat(16);
    const parentBranchId = deriveLayerfsBranchId(stackId, "work");
    const rwBranch = subagentBranchName("11111111-1111-1111-1111-111111111111");
    const rwBranchId = deriveLayerfsBranchId(stackId, rwBranch);
    const roBranch = snapshotBranchName("22222222-2222-2222-2222-222222222222");
    const roBranchId = deriveLayerfsBranchId(stackId, roBranch);
    const siblingBranchId = deriveLayerfsBranchId(stackId, "sa-sibling");
    const headCommit = "12" + "aa".repeat(32);

    const parentMountOp = "11".repeat(16);
    const rwMountOp = "22".repeat(16);
    const roMountOp = "33".repeat(16);
    const compactedMountOp = "44".repeat(16);

    const projectScope = "5f".repeat(32);
    const activeIntents = new Map<string, Record<string, unknown>>();
    const changeLog: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: projectScope } } },
    ];
    let compactedSeq = 0;
    let snapshotSeq = 0;
    const compactedRows: Array<Record<string, unknown>> = [];

    let heartbeatStatus = 200;
    const appendIntent = (intent: Record<string, unknown>) => {
      const opId = String(intent.op_id).toLowerCase();
      const { machine_incarnation, sandbox_generation, ...fields } = intent;
      const place = [machine_incarnation && "inc=" + machine_incarnation, sandbox_generation && "gen=" + sandbox_generation].filter(Boolean);
      const payload = { ...fields, state: "live", uncertain: 0, evidence: place.length ? "place:v1;" + place.join(";") : null, updated_ms: Date.now() };
      activeIntents.set(opId, payload);
      const seq = changeLog.length + 1;
      changeLog.push({ seq, kind: "gc_register", payload });
      return seq;
    };
    appendIntent({
      op_id: parentMountOp,
      kind: "mount",
      scope_kind: "branch",
      scope_id: parentBranchId,
      branch: "work",
    });

    const storeCalls: Array<{ method: string; path: string; op?: string }> = [];
    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE_TOKEN: "master-store-token",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_STORE: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = new Request(input, init);
          const url = new URL(req.url);
          const text = req.method === "POST" ? await req.text() : "";
          const body = text ? JSON.parse(text) as Record<string, unknown> : {};
          storeCalls.push({ method: req.method, path: url.pathname, ...(typeof body.op === "string" ? { op: body.op } : {}) });

          if (url.pathname.endsWith("/v1/health")) return Response.json({ ok: true, server_version: 2 });
          if (url.pathname.endsWith("/v1/open")) {
            return Response.json({
              ok: true,
              incarnation: 1,
              head_seq: changeLog.at(-1)?.seq ?? 0,
              compacted_seq: compactedSeq,
              snapshot_seq: snapshotSeq || null,
            });
          }
          if (url.pathname.endsWith("/v1/sync")) {
            const afterSeq = Number(url.searchParams.get("after_seq") ?? "0");
            const limit = Number(url.searchParams.get("limit") ?? "256");
            if (afterSeq < compactedSeq) {
              return Response.json({ reset_required: true, incarnation: 1, compacted_seq: compactedSeq, head_seq: changeLog.at(-1)?.seq ?? 0, entries: [], has_more: false });
            }
            const filtered = changeLog.filter(e => e.seq > afterSeq);
            const slice = filtered.slice(0, limit);
            return Response.json({
              reset_required: false,
              incarnation: 1,
              head_seq: changeLog.at(-1)?.seq ?? 0,
              entries: slice,
              has_more: filtered.length > slice.length,
            });
          }
          if (url.pathname.endsWith("/v1/snapshot")) {
            if (url.searchParams.get("format") === "bin") {
              return new Response(Uint8Array.of(1, 2, 3), { headers: { "Content-Type": "application/vnd.layerfs.snapshot; version=1" } });
            }
            const lines = [
              JSON.stringify({ type: "header", incarnation: 1, snapshot_seq: snapshotSeq }),
              JSON.stringify({ type: "row", table: "layer_stack", row: { layer_stack_id: stackId, name: "workspace", scope_id: projectScope } }),
              ...compactedRows.map(row => JSON.stringify({ type: "row", table: "gc_intent", row: { state: "live", uncertain: 0, ...row } })),
              JSON.stringify({ type: "footer", row_count: 1 + compactedRows.length, snapshot_seq: snapshotSeq }),
            ];
            return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "application/x-ndjson" } });
          }
          if (url.pathname.endsWith("/v1/lease/heartbeat")) {
            if (heartbeatStatus !== 200) return new Response(null, { status: heartbeatStatus });
            return Response.json({ lease_id: body.lease_id, active: body.release !== true, expires_ms: body.release ? 0 : Date.now() + 120_000 });
          }
          if (url.pathname.endsWith("/v1/history/op")) {
            if (body.op === "gc_register_mount") {
              appendIntent(body.intent as Record<string, unknown>);
              return Response.json({ markers: { kind: "not_read" } });
            }
            if (body.op === "gc_release") {
              const released = activeIntents.delete(String(body.op_id).toLowerCase());
              if (released) changeLog.push({ seq: changeLog.length + 1, kind: "gc_release", payload: { op_id: body.op_id } });
              return Response.json({ released });
            }
            if (body.op === "gc_mark_uncertain") {
              const opId = String(body.op_id).toLowerCase();
              changeLog.push({ seq: changeLog.length + 1, kind: "gc_mark_uncertain", payload: { op_id: opId } });
              return Response.json({ marked: activeIntents.has(opId) });
            }
            return Response.json({ ok: true });
          }
          return Response.json({ ok: true });
        },
      } as unknown as Fetcher,
    } as unknown as Env;

    const [rwCreds, roCreds] = await Promise.all([
      mintLayerfsCredentials({
        signingKey: env.LAYERFS_SIGNING_KEY!,
        storeKey,
        origin: "https://joule.example",
        scope: { role: "branch_rw", stackId, branch: rwBranch, branchId: rwBranchId },
      }),
      mintLayerfsCredentials({
        signingKey: env.LAYERFS_SIGNING_KEY!,
        storeKey,
        origin: "https://joule.example",
        scope: { role: "ro", stackId, branch: roBranch, branchId: roBranchId },
      }),
    ]);

    const callStore = (creds: Awaited<ReturnType<typeof mintLayerfsCredentials>>, method: string, v1Path: string, body?: unknown) =>
      handleLayerfsGateway(
        new Request(`${creds.storeBaseUrl}/stores/${storeKey}${v1Path}`, {
          method,
          headers: {
            Authorization: `Bearer ${creds.storeToken}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        env,
      );

    // 1. Both branch_rw and ro execute exact cold-mount HTTP sequence:
    //    /v1/health -> R2 ListObjectsV2 -> /v1/open -> /v1/snapshot + /v1/sync -> /v1/lease/heartbeat -> /v1/history/op (gc_register_mount) -> R2 HEAD/GET
    for (const [creds, branch, branchId, opId] of [
      [rwCreds, rwBranch, rwBranchId, rwMountOp],
      [roCreds, roBranch, roBranchId, roMountOp],
    ] as const) {
      expect((await callStore(creds, "GET", "/v1/health"))?.status).toBe(200);
      expect((await handleLayerfsGateway(signS3Request({
        method: "GET",
        url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}?list-type=2&prefix=${encodeURIComponent(prefix)}&max-keys=1`,
        accessKey: creds.r2AccessKey,
        secretKey: creds.r2SecretKey,
      }), env))?.status).toBe(200);
      expect((await callStore(creds, "POST", "/v1/open", { discover: true }))?.status).toBe(200);
      expect((await callStore(creds, "GET", "/v1/sync?after_seq=0&limit=256"))?.status).toBe(200);
      expect((await callStore(creds, "POST", "/v1/lease/heartbeat", {
        lease_id: `lease-${branch}`,
        machine: "sandbox",
        holder: "ws",
        ttl_ms: 120_000,
        pinned_roots: [headCommit],
      }))?.status).toBe(200);

      const regRes = await callStore(creds, "POST", "/v1/history/op", {
        op: "gc_register_mount",
        intent: {
          op_id: opId,
          kind: "mount",
          scope_kind: "branch",
          scope_id: branchId,
          workspace: "aa".repeat(32),
          sandbox: "host",
          machine: "linux-host",
          project: "workspace",
          branch,
          owner_runtime: "pid:100@1",
          owner_boot: "boot:abc",
          phase: null,
          machine_incarnation: null,
          sandbox_generation: null,
          uncertain: false,
        },
        stack: stackId,
        node: headCommit,
      });
      expect(regRes?.status).toBe(200);
      expect((await handleLayerfsGateway(signS3Request({
        method: "HEAD",
        url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${seedPackKey}`,
        accessKey: creds.r2AccessKey,
        secretKey: creds.r2SecretKey,
      }), env))?.status).toBe(200);
      const rangeGet = await handleLayerfsGateway(signS3Request({
        method: "GET",
        url: `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${seedPackKey}`,
        accessKey: creds.r2AccessKey,
        secretKey: creds.r2SecretKey,
        extraHeaders: { range: "bytes=0-3" },
      }), env);
      expect(rangeGet?.status).toBe(206);
      expect(new TextDecoder().decode(await rangeGet!.arrayBuffer())).toBe("seed");
    }

    // 2. Cross-branch / escalation gc_register_mount & non-mount history ops are blocked for both ro and branch_rw
    for (const creds of [rwCreds, roCreds]) {
      expect((await callStore(creds, "POST", "/v1/history/op", {
        op: "gc_register_mount",
        intent: { op_id: "55".repeat(16), kind: "mount", scope_kind: "branch", scope_id: parentBranchId, branch: "work" },
        stack: stackId,
      }))?.status).toBe(403);
      expect((await callStore(creds, "POST", "/v1/history/op", {
        op: "gc_register_mount",
        intent: { op_id: "56".repeat(16), kind: "mount", scope_kind: "branch", scope_id: siblingBranchId, branch: "sa-sibling" },
        stack: stackId,
      }))?.status).toBe(403);
      expect((await callStore(creds, "POST", "/v1/history/op", {
        op: "gc_register_mount",
        intent: { op_id: "57".repeat(16), kind: "removal", scope_kind: "branch", scope_id: creds === rwCreds ? rwBranchId : roBranchId },
      }))?.status).toBe(403);
      expect((await callStore(creds, "POST", "/v1/history/op", {
        op: "gc_register_mount",
        intent: { op_id: "58".repeat(16), kind: "mount", scope_kind: "project", scope_id: stackId },
      }))?.status).toBe(403);
    }
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "commit_branch", branch: roBranchId }))?.status).toBe(403);
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "gc_remove_branch", branch: roBranchId }))?.status).toBe(403);

    // 3. Cross-branch gc_release / gc_mark_uncertain (using parent's op_id visible in /v1/sync) MUST return 403
    expect((await callStore(rwCreds, "POST", "/v1/history/op", { op: "gc_release", op_id: parentMountOp }))?.status).toBe(403);
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "gc_mark_uncertain", op_id: rwMountOp }))?.status).toBe(403);
    expect(activeIntents.has(parentMountOp)).toBe(true);

    const heartbeat = (args: Record<string, unknown>) => callStore(roCreds, "POST", "/v1/lease/heartbeat", { lease_id: "pending", ...args });
    expect((await heartbeat({ machine: "host" }))?.status).toBe(400);
    expect((await heartbeat({ holder: "ws" }))?.status).toBe(400);
    heartbeatStatus = 500;
    expect((await heartbeat({ machine: "host", holder: "ws" }))?.status).toBe(500);
    expect((await heartbeat({ release: true }))?.status).toBe(403);
    heartbeatStatus = 200;
    expect((await heartbeat({ machine: "host", holder: "ws" }))?.status).toBe(200);
    heartbeatStatus = 503;
    expect((await heartbeat({ release: true }))?.status).toBe(503);
    heartbeatStatus = 200;
    expect((await heartbeat({ release: true }))?.status).toBe(200);
    expect((await heartbeat({ release: true }))?.status).toBe(403);

    const register = (patch: Record<string, unknown>) => callStore(roCreds, "POST", "/v1/history/op", {
      op: "gc_register_mount", stack: stackId, node: headCommit,
      intent: { op_id: roMountOp, kind: "mount", scope_kind: "branch", scope_id: roBranchId,
        workspace: "aa".repeat(32), sandbox: "host", machine: "linux-host", project: "workspace", branch: roBranch,
        owner_runtime: "pid:100@1", owner_boot: "boot:abc", ...patch },
    });
    expect((await register({}))?.status).toBe(200);
    for (const patch of [{ workspace: "bb".repeat(32) }, { sandbox: "other" }, { machine: "other" },
      { owner_runtime: "pid:200@2" }, { owner_boot: "boot:other" }, { machine_incarnation: "inc:1" },
      { sandbox_generation: "gen:1" }, { scope_kind: "project" }, { scope_id: siblingBranchId }, { branch: "work" }]) {
      expect((await register(patch))?.status).toBe(403);
    }
    const race = await Promise.all(["pid:1", "pid:2"].map(owner_runtime => register({ op_id: "99".repeat(16), owner_runtime })));
    expect(race.map(res => res?.status).sort()).toEqual([200, 403]);
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "gc_mark_uncertain", op_id: roMountOp }))?.status).toBe(200);
    expect((await register({}))?.status).toBe(403);
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "gc_release", op_id: roMountOp }))?.status).toBe(403);
    expect((await callStore(rwCreds, "POST", "/v1/history/op", { op: "gc_release", op_id: rwMountOp }))?.status).toBe(200);
    expect((await callStore(rwCreds, "POST", "/v1/lease/heartbeat", { lease_id: `lease-${rwBranch}`, release: true }))?.status).toBe(200);
    expect(activeIntents.has(roMountOp)).toBe(true);
    expect(activeIntents.has(rwMountOp)).toBe(false);

    // 5. Snapshot-compacted fallback: when change_log is compacted past mount registration, gateway verifies ownership via /v1/snapshot gc_intent rows
    const compactedRow = { op_id: compactedMountOp, kind: "mount", scope_kind: "branch", scope_id: rwBranchId, branch: rwBranch };
    const compactSeq = appendIntent(compactedRow);
    compactedRows.push(compactedRow);
    snapshotSeq = compactSeq + 5;
    compactedSeq = compactSeq + 5;
    for (let i = 0; i < 6; i++) {
      changeLog.push({ seq: changeLog.length + 1, kind: "noop", payload: {} });
    }
    expect((await callStore(rwCreds, "POST", "/v1/history/op", { op: "gc_release", op_id: compactedMountOp }))?.status).toBe(200);
    expect((await callStore(roCreds, "POST", "/v1/history/op", { op: "gc_release", op_id: compactedMountOp }))?.status).toBe(403);
    expect(activeIntents.has(compactedMountOp)).toBe(false);
  });

  it("formats snapshotBranchName and resolves project stackId from initialize_layerstack or snapshot", async () => {
    const subId = "12345678-90AB-CDEF-1234-567890ABCDEF";
    const snapBranch = snapshotBranchName(subId);
    expect(snapBranch).toMatch(/^sn-/);
    expect(isValidLayerfsBranchName(snapBranch)).toBe(true);
    expect(snapBranch.length).toBeLessThanOrEqual(63);
    expect(snapshotBranchName(subId, 2)).toMatch(/-r2$/);

    const { bucket } = createMockBucket();
    const expectedStack = "31" + "ab".repeat(16);
    const retiredStack = "31" + "cd".repeat(16);
    const expectedScope = "7e".repeat(32);
    const makeEnv = (mode: "init_changelog" | "snapshot_fallback") => ({
      ASSETS: bucket,
      LAYERFS_STORE_TOKEN: "store-tok",
      LAYERFS_SIGNING_KEY: "f".repeat(64),
      LAYERFS_STORE: {
        async fetch(req: RequestInfo | URL, init?: RequestInit) {
          const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
          if (u.pathname.endsWith("/v1/open")) {
            const rawText = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
            const body = rawText ? JSON.parse(rawText) as { discover?: boolean; binding_key?: string } : {};
            if (body.discover !== true && !body.binding_key) {
              return Response.json({ code: "invalid_input", message: "binding_key hex is required unless discover is true" }, { status: 400 });
            }
            return Response.json({
              ok: true,
              incarnation: 1,
              head_seq: mode === "init_changelog" ? 3 : 2,
              snapshot_seq: mode === "snapshot_fallback" ? 2 : null,
              compacted_seq: mode === "snapshot_fallback" ? 2 : 0,
            });
          }
          if (u.pathname.endsWith("/v1/sync")) {
            const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
            if (mode === "snapshot_fallback" && afterSeq < 2) {
              return Response.json({ reset_required: true, incarnation: 1, compacted_seq: 2, head_seq: 2, entries: [], has_more: false });
            }
            if (mode === "init_changelog" && afterSeq === 0) {
              return Response.json({
                reset_required: false,
                incarnation: 1,
                head_seq: 3,
                entries: [
                  { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: retiredStack, name: "workspace", scope: "11".repeat(32) } } },
                  { seq: 2, kind: "mark_stack_deleted", payload: { layer_stack_id: retiredStack } },
                  { seq: 3, kind: "initialize_layerstack", payload: { layer_stack: { id: expectedStack, name: "workspace", scope: expectedScope } } },
                ],
                has_more: false,
              });
            }
            return Response.json({ reset_required: false, incarnation: 1, head_seq: mode === "init_changelog" ? 3 : 2, entries: [], has_more: false });
          }
          if (u.pathname.endsWith("/v1/snapshot")) {
            return new Response(
              JSON.stringify({ type: "header", incarnation: 1, snapshot_seq: 2 }) + "\n"
              + JSON.stringify({ type: "row", table: "layer_stack", row: { layer_stack_id: expectedStack, name: "workspace", scope_id: expectedScope } }) + "\n"
              + JSON.stringify({ type: "footer", row_count: 1, snapshot_seq: 2 }) + "\n",
              { headers: { "Content-Type": "application/x-ndjson" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      },
    }) as unknown as Env;

    const sk = layerfsStoreKey("workspace:stack-probe");
    expect(await resolveLayerfsProjectStackId(makeEnv("init_changelog"), sk, "workspace")).toBe(expectedStack);
    expect(await resolveLayerfsProjectStackId(makeEnv("snapshot_fallback"), sk, "workspace")).toBe(expectedStack);
    expect(await resolveLayerfsProjectStack(makeEnv("init_changelog"), sk, "workspace")).toEqual({ stackId: expectedStack, scopeId: expectedScope });
    expect(await resolveLayerfsProjectStack(makeEnv("snapshot_fallback"), sk, "workspace")).toEqual({ stackId: expectedStack, scopeId: expectedScope });
  });

  it("allows strictly scoped reserve_inodes for ro branch tokens, replays full gc_intent lifecycle chronologically, and handles mark_stack_deleted", async () => {
    const { bucket } = createMockBucket();
    const storeKey = layerfsStoreKey("workspace:ro-reserve-and-replay");
    const stackId = "31" + "22".repeat(16);
    const deletedStackId = "31" + "33".repeat(16);
    const roBranch = snapshotBranchName("33333333-3333-3333-3333-333333333333");
    const roBranchId = deriveLayerfsBranchId(stackId, roBranch);
    const foreignBranchId = deriveLayerfsBranchId(stackId, "work");
    const opReleased = "aa".repeat(16);
    const opUncertain = "bb".repeat(16);
    const opReowned = "cc".repeat(16);
    const opLostOwner = "dd".repeat(16);
    const opReconciled = "ee".repeat(16);
    const opStoreScope = "ff".repeat(16);
    const inodeScope = "9f".repeat(32);
    const foreignInodeScope = "8e".repeat(32);

    const changeLog: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: deletedStackId, name: "gone", scope: "01".repeat(32) } } },
      { seq: 2, kind: "mark_stack_deleted", payload: { layer_stack_id: deletedStackId } },
      { seq: 3, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: inodeScope } } },
      { seq: 4, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opReleased, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "01".repeat(32) } },
      { seq: 5, kind: "gc_release", payload: { op_id: opReleased } },
      { seq: 6, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opUncertain, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "02".repeat(32) } },
      { seq: 7, kind: "gc_mark_uncertain", payload: { op_id: opUncertain } },
      { seq: 8, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opReowned, kind: "mount", scope_kind: "branch", scope_id: foreignBranchId, branch: "work", workspace: "03".repeat(32) } },
      { seq: 9, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opReowned, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "04".repeat(32) } },
      { seq: 10, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opLostOwner, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "05".repeat(32) } },
      { seq: 11, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opLostOwner, kind: "mount", scope_kind: "branch", scope_id: foreignBranchId, branch: "work", workspace: "06".repeat(32) } },
      { seq: 12, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opReconciled, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "07".repeat(32) } },
      { seq: 13, kind: "gc_reconcile_machine", payload: { machine: "linux-host", settled: [opReconciled] } },
      { seq: 14, kind: "gc_register", payload: { state: "live", uncertain: 0, op_id: opStoreScope, kind: "compaction", scope_kind: "store", scope_id: "ab".repeat(32) } },
    ];

    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE_TOKEN: "store-tok",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_STORE: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          if (u.pathname.endsWith("/v1/open")) {
            return Response.json({ ok: true, incarnation: 1, head_seq: changeLog.at(-1)?.seq ?? 0, compacted_seq: 0, snapshot_seq: null });
          }
          if (u.pathname.endsWith("/v1/sync")) {
            const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
            const entries = changeLog.filter(e => e.seq > afterSeq);
            return Response.json({ reset_required: false, incarnation: 1, head_seq: changeLog.at(-1)?.seq ?? 0, entries, has_more: false });
          }
          if (u.pathname.endsWith("/v1/history/op")) {
            const body = await new Request(input, init).json() as { op: string; count: number };
            return Response.json({ op: body.op, result: body.op === "reserve_inodes"
              ? { reservation: { scope: inodeScope, start: 1, count: body.count } } : { released: true },
              head_seq: changeLog.length, incarnation: 1, change_entries: [] });
          }
          return Response.json({ ok: true });
        },
      } as unknown as Fetcher,
    } as unknown as Env;

    const callStore = (token: string, body: unknown) =>
      handleLayerfsGateway(
        new Request(`https://joule.example/_internal/layerfs/stores/${storeKey}/v1/history/op`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
      );

    expect(await resolveLayerfsProjectStack(env, storeKey, "gone")).toBeNull();
    expect(await resolveLayerfsProjectStack(env, storeKey, "workspace")).toEqual({ stackId, scopeId: inodeScope });

    const gcSummary = await inspectLayerfsStoreGcIntents(env, storeKey, { project: "workspace", stackId });
    expect(gcSummary?.activeIntents.some(i => i.opId === opReleased)).toBe(false);
    expect(gcSummary?.activeIntents.some(i => i.opId === opReconciled)).toBe(false);
    expect(gcSummary?.activeIntents.find(i => i.opId === opUncertain)?.status).toBe("uncertain");
    expect(gcSummary?.activeIntents.find(i => i.opId === opReowned)).toMatchObject({ status: "live", scopeId: roBranchId });
    expect(gcSummary?.activeIntents.find(i => i.opId === opStoreScope)).toMatchObject({ scopeKind: "store", kind: "compaction" });

    const unscopedRo = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example", scope: { role: "ro" } });
    const roNoProjectScope = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example", scope: { role: "ro", stackId, branch: roBranch, branchId: roBranchId } });
    const scopedRo = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example", scope: { role: "ro", stackId, branch: roBranch, branchId: roBranchId, scopeId: inodeScope } });

    expect((await callStore(unscopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1024 }))?.status).toBe(403);
    expect((await callStore(roNoProjectScope.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1024 }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: foreignInodeScope, count: 1024 }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: roBranchId, count: 1024 }))?.status).toBe(400);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope.toUpperCase(), count: 1024 }))?.status).toBe(400);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 0 }))?.status).toBe(400);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: LAYERFS_RO_RESERVE_INODES_MAX_COUNT + 1 }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1024 }))?.status).toBe(200);
    for (let i = 1; i < LAYERFS_RO_RESERVE_INODES_MAX_OPS; i++) {
      expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status).toBe(200);
    }
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status).toBe(403);

    const upperSig = scopedRo.storeToken.replace(/[a-f0-9]+$/, s => s.toUpperCase());
    expect(upperSig).not.toBe(scopedRo.storeToken);
    expect((await callStore(upperSig, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status).toBe(403);

    expect((await callStore(scopedRo.storeToken, { op: "gc_release", op_id: opReleased }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "gc_release", op_id: opUncertain }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "gc_release", op_id: opLostOwner }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, {
      op: "gc_register_mount",
      intent: { op_id: opUncertain, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "02".repeat(32), sandbox: "host", machine: "linux-host", owner_runtime: "pid:101@1", owner_boot: "boot:1" },
    }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, {
      op: "gc_register_mount",
      intent: { op_id: opLostOwner, kind: "mount", scope_kind: "branch", scope_id: roBranchId, branch: roBranch, workspace: "02".repeat(32), sandbox: "host", machine: "linux-host", owner_runtime: "pid:101@1", owner_boot: "boot:1" },
    }))?.status).toBe(403);
    expect((await callStore(scopedRo.storeToken, { op: "gc_release", op_id: opReowned }))?.status).toBe(200);

    const now = Date.now();
    const reserve = async (n: number) => {
      const branch = "sn-quota-" + n;
      const creds = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey,
        origin: "https://joule.example", nowMs: now, ttlMs: 60_000,
        scope: { role: "ro", stackId, branch, branchId: deriveLayerfsBranchId(stackId, branch), scopeId: inodeScope } });
      return (await callStore(creds.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status;
    };
    for (let start = 0; start < 1023; start += 32) {
      const results = await Promise.all(Array.from({ length: Math.min(32, 1023 - start) }, (_, i) => reserve(start + i)));
      expect(results.every(status => status === 200)).toBe(true);
    }
    expect(await reserve(1023)).toBe(429);
    expect((await callStore(scopedRo.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status).toBe(403);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      const fresh = await mintLayerfsCredentials({ signingKey: env.LAYERFS_SIGNING_KEY!, storeKey, origin: "https://joule.example",
        scope: { role: "ro", stackId, branch: roBranch, branchId: roBranchId, scopeId: inodeScope } });
      expect((await callStore(fresh.storeToken, { op: "reserve_inodes", scope: inodeScope, count: 1 }))?.status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("fails closed on truncated snapshot without footer, incarnation mismatch, seq gaps, and snapshot integer uncertain=1", async () => {
    const { bucket } = createMockBucket();
    const storeKey = layerfsStoreKey("workspace:stream-fail-closed");
    const stackId = "31" + "44".repeat(16);
    const branch = subagentBranchName("44444444-4444-4444-4444-444444444444");
    const branchId = deriveLayerfsBranchId(stackId, branch);
    const opSnapUncertain = "71".repeat(16);
    let scenario: string = "missing_footer";

    const env = {
      ASSETS: bucket,
      LAYERFS_QUOTA: createNodeQuotaNamespace(bucket).namespace,
      LAYERFS_STORE_TOKEN: "store-tok",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      LAYERFS_STORE: {
        async fetch(input: RequestInfo | URL) {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          if (u.pathname.endsWith("/v1/open")) {
            return Response.json({
              ok: true,
              incarnation: 1,
              head_seq: scenario === "reset" ? 500 : scenario === "seq_gap" ? 3 : 2,
              compacted_seq: ["seq_gap", "reset"].includes(scenario) ? 0 : 2,
              snapshot_seq: scenario === "seq_gap" ? null : 2,
            });
          }
          if (u.pathname.endsWith("/v1/snapshot")) {
            const rows = [
              JSON.stringify({ type: "header", incarnation: scenario === "missing_incarnation" ? undefined : 1, snapshot_seq: 2 }),
              JSON.stringify({ type: "row", table: "layer_stack", row: { layer_stack_id: stackId, name: "workspace", scope_id: "99".repeat(32) } }),
              JSON.stringify({
                type: "row",
                table: "gc_intent",
                row: {
                  op_id: opSnapUncertain,
                  kind: "mount",
                  scope_kind: "branch",
                  scope_id: branchId,
                  branch, evidence: scenario === "bad_place" ? "place:v1;gen=a;gen=b" : null,
                  state: "live",
                  uncertain: scenario === "uncertain_int" ? 1 : 0,
                },
              }),
              ...(scenario === "missing_footer" ? [] : [JSON.stringify({ type: "footer", row_count: scenario === "missing_count" ? undefined : scenario === "wrong_count" ? 1 : 2, snapshot_seq: scenario === "missing_seq" ? undefined : 2 })]),
            ];
            return new Response(rows.join("\n") + "\n", { headers: { "Content-Type": "application/x-ndjson" } });
          }
          if (u.pathname.endsWith("/v1/sync")) {
            const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
            if (scenario === "missing_state") return Response.json({
              reset_required: false, incarnation: 1, head_seq: 3, has_more: false,
              entries: [{ seq: 3, kind: "gc_register", payload: { kind: "mount", op_id: opSnapUncertain, scope_kind: "branch", scope_id: branchId, branch } }],
            });
            if (scenario === "overflow") return new Response(" ".repeat(8 * 1024 * 1024 + 1) + JSON.stringify({ incarnation: 1, head_seq: 2, entries: [], has_more: false }));
            if (scenario === "seq_gap") {
              return Response.json({
                reset_required: false,
                incarnation: 1,
                head_seq: 3,
                entries: [
                  { seq: 1, kind: "noop", payload: {} },
                  { seq: 3, kind: "noop", payload: {} },
                ],
                has_more: false,
              });
            }
            if (afterSeq < 2) {
              return Response.json({ reset_required: true, incarnation: 1, compacted_seq: 2, head_seq: 2, entries: [], has_more: false });
            }
            return Response.json({
              reset_required: false,
              incarnation: scenario === "incarnation_flip" ? 2 : scenario === "missing_sync_incarnation" ? undefined : 1,
              head_seq: scenario === "missing_head" ? undefined : 2,
              entries: [],
              has_more: false,
            });
          }
          return Response.json({ ok: true });
        },
      } as unknown as Fetcher,
    } as unknown as Env;

    const rw = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey,
      origin: "https://joule.example",
      scope: { role: "branch_rw", stackId, branch, branchId },
    });
    const tryRelease = () => handleLayerfsGateway(
      new Request(`https://joule.example/_internal/layerfs/stores/${storeKey}/v1/history/op`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rw.storeToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "gc_release", op_id: opSnapUncertain }),
      }),
      env,
    );

    scenario = "reset";
    expect(await inspectLayerfsStoreGcIntents(env, storeKey)).toMatchObject({ headSeq: 2, incarnation: 1 });
    for (scenario of ["missing_state", "missing_count", "missing_incarnation", "missing_seq", "wrong_count", "bad_place", "overflow", "missing_sync_incarnation", "missing_head"]) {
      expect(await inspectLayerfsStoreGcIntents(env, storeKey), scenario).toBeNull();
    }
    scenario = "missing_footer";
    expect(await inspectLayerfsStoreGcIntents(env, storeKey)).toBeNull();
    expect((await tryRelease())?.status).toBe(403);

    scenario = "incarnation_flip";
    expect(await inspectLayerfsStoreGcIntents(env, storeKey)).toBeNull();
    expect((await tryRelease())?.status).toBe(403);

    scenario = "seq_gap";
    expect(await inspectLayerfsStoreGcIntents(env, storeKey)).toBeNull();
    expect((await tryRelease())?.status).toBe(403);

    scenario = "uncertain_int";
    const summary = await inspectLayerfsStoreGcIntents(env, storeKey);
    expect(summary?.activeIntents.find(i => i.opId === opSnapUncertain)?.status).toBe("uncertain");
    expect((await tryRelease())?.status).toBe(403);
  });
});
