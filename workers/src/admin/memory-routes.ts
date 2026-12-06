import { Type } from "typebox";
import { Check } from "typebox/value";
import { ADMIN_PAGE_SIZE } from "../shared/pagination";
import type { AdminContext, AdminRoute } from "./route-context";
import { adminJson as json, HttpError, readAdminBody } from "../shared/http";
import type { MemoryListQuery, MemoryStore } from "../memory/store";
import { MEMORY_KINDS, MEMORY_STATUSES, MemoryEditorSchema, isMemoryNs, type MemoryEditor } from "../memory/types";
import type { runConsolidate } from "../maintenance/consolidate";

interface MemoryAdminRpc {
  saveMemory(ns: string, id: number | null, input: MemoryEditor): ReturnType<MemoryStore["update"]>;
  forgetMemory(ns: string, id: number): Promise<{ status: "forgotten" | "not_found" }>;
  restoreMemory(ns: string, id: number): ReturnType<MemoryStore["update"]>;
  consolidateMemory(ns: string): ReturnType<typeof runConsolidate>;
}
interface MemoryReadRpc {
  memoryList(ns: string, query: MemoryListQuery): ReturnType<MemoryStore["list"]>;
}

const strict = { additionalProperties: false } as const;
const ID = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
function nsFrom(ctx: AdminContext) {
  const ns = ctx.url.searchParams.get("ns");
  if (!isMemoryNs(ns)) throw new HttpError(400, "invalid");
  return ns;
}
function listQuery(url: URL): MemoryListQuery {
  const p = url.searchParams, val = (k: string) => p.get(k) ?? undefined;
  const int = (k: string, min: number, max: number) => {
    const raw = val(k);
    if (raw === undefined) return undefined;
    if (!/^[0-9]{1,16}$/.test(raw)) throw new HttpError(400, "invalid");
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, "invalid");
    return n;
  };
  const parsed: unknown = { query: val("q"), status: val("status"), kind: val("kind"), page: int("page", 1, 1_000_000), limit: int("limit", 1, 100) ?? ADMIN_PAGE_SIZE };
  const schema = Type.Object({
    query: Type.Optional(Type.String({ maxLength: 200 })),
    status: Type.Optional(Type.Union([...MEMORY_STATUSES.map(v => Type.Literal(v)), Type.Literal("all")])),
    kind: Type.Optional(Type.Union(MEMORY_KINDS.map(v => Type.Literal(v)))),
    page: Type.Optional(ID), limit: Type.Optional(ID),
  }, strict);
  if (!Check(schema, parsed)) throw new HttpError(400, "invalid");
  return parsed;
}

export function createMemoryAdminRoutes(resolve: (ctx: AdminContext, ns: string) => MemoryAdminRpc, read: (ctx: AdminContext, ns: string) => MemoryReadRpc): AdminRoute[] {
  const guarded = (handle: AdminRoute["handle"]): AdminRoute["handle"] => async ctx => {
    try { return await handle(ctx); } catch (error) {
      if (error instanceof HttpError) return json({ error: error.status === 413 ? "too_large" : error.code }, error.status);
      if (error instanceof Error && /^memory_admin:(not_found|conflict|invalid)$/.test(error.message)) {
        const code = error.message.slice("memory_admin:".length);
        return json({ error: code }, code === "not_found" ? 404 : code === "conflict" ? 409 : 400);
      }
      throw error;
    }
  };
  return [
    { method: "GET", path: "/admin/memory/list", handle: guarded(async ctx => { const ns = nsFrom(ctx); return json(await read(ctx, ns).memoryList(ns, listQuery(ctx.url))); }) },
    { method: "POST", path: "/admin/memory/entries", handle: guarded(async ctx => { const ns = nsFrom(ctx); return json(await resolve(ctx, ns).saveMemory(ns, null, await readAdminBody(ctx.request, MemoryEditorSchema))); }) },
    { method: "PUT", path: /^\/admin\/memory\/(?<id>[1-9]\d{0,14})$/, handle: guarded(async ctx => { const ns = nsFrom(ctx); return json(await resolve(ctx, ns).saveMemory(ns, Number(ctx.params.id), await readAdminBody(ctx.request, MemoryEditorSchema))); }) },
    { method: "DELETE", path: /^\/admin\/memory\/(?<id>[1-9]\d{0,14})$/, handle: guarded(async ctx => {
      const ns = nsFrom(ctx), result = await resolve(ctx, ns).forgetMemory(ns, Number(ctx.params.id));
      if (result.status === "not_found") return json({ error: "not_found" }, 404);
      return json(result);
    }) },
    { method: "POST", path: /^\/admin\/memory\/(?<id>[1-9]\d{0,14})\/restore$/, handle: guarded(async ctx => { const ns = nsFrom(ctx); return json(await resolve(ctx, ns).restoreMemory(ns, Number(ctx.params.id))); }) },
    { method: "POST", path: "/admin/memory/consolidate", handle: guarded(async ctx => { const ns = nsFrom(ctx); return json(await resolve(ctx, ns).consolidateMemory(ns)); }) },
  ];
}
