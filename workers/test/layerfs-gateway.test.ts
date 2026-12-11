import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import {
  computeLayerfsUsage,
  handleLayerfsGateway,
  LAYERFS_BUCKET_NAME,
  LAYERFS_MAX_OBJECT_BYTES,
  layerfsConfigured,
  layerfsR2Prefix,
  layerfsStoreKey,
  mintLayerfsCredentials,
} from "../src/sandbox/layerfs-gateway";

function createMockBucket(): R2Bucket {
  const store = new Map<string, { data: Uint8Array; httpEtag: string; uploaded: Date; customMetadata: Record<string, string>; contentType: string }>();
  return {
    async list(opts: R2ListOptions = {}) {
      const prefix = opts.prefix ?? "";
      const keys = [...store.keys()].filter(k => k.startsWith(prefix)).sort();
      const objects = keys.slice(0, opts.limit ?? 1000).map(key => {
        const entry = store.get(key)!;
        return { key, size: entry.data.byteLength, httpEtag: entry.httpEtag, uploaded: entry.uploaded };
      });
      return { objects, truncated: false, delimitedPrefixes: [] } as unknown as R2Objects;
    },
    async head(key: string) {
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
      let bytes: Uint8Array;
      if (typeof value === "string") bytes = new TextEncoder().encode(value);
      else if (value instanceof Uint8Array) bytes = new Uint8Array(value);
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else bytes = new Uint8Array(0);
      const httpEtag = `"${createHash("md5").update(bytes).digest("hex")}"`;
      store.set(key, {
        data: bytes,
        httpEtag,
        uploaded: new Date("2026-12-09T00:00:00.000Z"),
        customMetadata: opts?.customMetadata ?? {},
        contentType: (opts?.httpMetadata && "contentType" in opts.httpMetadata && opts.httpMetadata.contentType) || "application/octet-stream",
      });
      return { key, size: bytes.byteLength, httpEtag } as unknown as R2Object;
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
  } as unknown as R2Bucket;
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
    const env = {
      ASSETS: createMockBucket(),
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

    const crossStore = await handleLayerfsGateway(
      new Request(`${credsA.storeBaseUrl}/stores/${storeKeyB}/v1/health`, {
        headers: { Authorization: `Bearer ${credsA.storeToken}` },
      }),
      env,
    );
    expect(crossStore?.status).toBe(401);

    const expired = await mintLayerfsCredentials({
      signingKey: env.LAYERFS_SIGNING_KEY!,
      storeKey: storeKeyA,
      origin: "https://joule.example",
      nowMs: 1_000_000,
      ttlMs: 60_000,
    });
    const expiredRes = await handleLayerfsGateway(
      new Request(`${expired.storeBaseUrl}/stores/${storeKeyA}/v1/health`, {
        headers: { Authorization: `Bearer ${expired.storeToken}` },
      }),
      env,
    );
    expect(expiredRes?.status).toBe(401);

    const unconfiguredRes = await handleLayerfsGateway(
      new Request(`${credsA.storeBaseUrl}/stores/${storeKeyA}/v1/health`),
      { ASSETS: env.ASSETS } as Env,
    );
    expect(unconfiguredRes?.status).toBe(503);
  });

  it("enforces SigV4, prefix confinement, Range GET, max object cap, and store quota on R2 proxy", async () => {
    const bucket = createMockBucket();
    const env = {
      ASSETS: bucket,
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
});
