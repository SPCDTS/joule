import { MemoryStoreError } from "../memory/store";
import { MemoryEditorSchema, type MemoryEditor } from "../memory/editor";
import { ADMIN_PAGE_SIZE } from "./pagination";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { AdminContext, AdminRoute } from "./routes";
import { adminJson as json, HttpError, readAdminBody } from "./http";
import { MemoryAdminError, type MemoryListQuery, type MemoryManager, type ProfileProposal } from "../memory/management";
import { MEMORY_KINDS, MEMORY_STATUSES, isMemoryNs } from "../memory/types";
import type { generateProfileProposal } from "../maintenance/profile-proposal";
import type { runConsolidate } from "../maintenance/consolidate";

/** ThreadDO 只需按下列签名转发写操作到同一 SQLite 内的 manager / maintenance。 */
export interface MemoryAdminRpc {
  saveMemory(ns:string,id:number|null,input:MemoryEditor,expectedVersion?:number):ReturnType<MemoryManager["save"]>;
  decideMemoryCandidate(ns:string,id:number,accept:boolean):ReturnType<MemoryManager["decideCandidate"]>;
  forgetMemory(ns:string,id:number,expectedVersion?:number):Promise<{status:"forgotten"|"not_found"}>;
  restoreMemory(ns: string, id: number, options: { expectedVersion: number; versionId?: number }): ReturnType<MemoryManager["restore"]>;
  consolidateMemory(ns: string): ReturnType<typeof runConsolidate>;
  rollbackMemory(ns: string, batchId: string): ReturnType<MemoryManager["rollback"]>;
  generateMemoryProposal(ns: string): ReturnType<typeof generateProfileProposal>;
  decideMemoryProposal(ns: string, id: number, decision: "accepted" | "rejected", expectedRevision: string): ReturnType<MemoryManager["decideProposal"]>;
  restoreProfile(ns: string, versionId: number, expectedRevision: string): ReturnType<MemoryManager["restoreProfile"]>;
}
/** 展示侧只读接口，由 AgentReadView 提供。 */
export interface MemoryReadRpc {
  memoryCandidates(ns:string):ReturnType<MemoryManager["candidates"]>;
  memoryList(ns: string, query: MemoryListQuery): ReturnType<MemoryManager["list"]>;
  memoryDetail(ns: string, id: number): ReturnType<MemoryManager["detail"]>;
  memoryJobs(ns: string): ReturnType<MemoryManager["jobs"]>;
  memoryProposals(ns: string, status: ProfileProposal["status"] | "all"): ReturnType<MemoryManager["proposals"]>;
  profileVersions(ns: string): ReturnType<MemoryManager["profileVersions"]>;
}
const strict = { additionalProperties: false } as const;
const ID = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const REVISION = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const RESTORE = Type.Object({ expectedVersion: REVISION, versionId: Type.Optional(ID) }, strict);
const DECISION = Type.Object({ expectedRevision: Type.String({ minLength: 1, maxLength: 64 }) }, strict);
const PROFILE_RESTORE = Type.Object({ versionId: ID, expectedRevision: Type.String({ minLength: 1, maxLength: 64 }) }, strict);
function nsFrom(ctx: AdminContext) {
  const ns = ctx.url.searchParams.get("ns");
  if (!isMemoryNs(ns)) throw new MemoryAdminError("invalid");
  return ns;
}
const body = readAdminBody;
function query(url: URL): MemoryListQuery {
  const params = url.searchParams, value = (key: string) => params.get(key) ?? undefined;
  const readInt = (key: string, minimum: number, maximum: number) => {
    const raw = value(key);
    if (raw === undefined) return undefined;
    if (!/^[0-9]{1,16}$/.test(raw)) throw new MemoryAdminError("invalid");
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < minimum || n > maximum) throw new MemoryAdminError("invalid");
    return n;
  };
  const parsed: unknown = { query: value("q"), status: value("status"), kind: value("kind"), source: value("source"), validity: value("validity"),
    cursor: readInt("cursor", 1, Number.MAX_SAFE_INTEGER), page: readInt("page", 1, 1000000), limit: readInt("limit", 1, 100) ?? ADMIN_PAGE_SIZE };
  const schema = Type.Object({
    query: Type.Optional(Type.String({ maxLength: 200 })), source: Type.Optional(Type.Union([Type.Literal("explicit"),Type.Literal("extractor")])),
    validity: Type.Optional(Type.Union(["current","expired","future","open","done"].map(v=>Type.Literal(v)))), status: Type.Optional(Type.Union([...MEMORY_STATUSES.map(v => Type.Literal(v)), Type.Literal("all")])),
    kind: Type.Optional(Type.Union(MEMORY_KINDS.map(v => Type.Literal(v)))), cursor: Type.Optional(ID), page: Type.Optional(ID), limit: Type.Optional(ID),
  }, strict);
  if (!Check(schema, parsed)) throw new MemoryAdminError("invalid");
  return parsed;
}

/** 放在旧 memory 路由之前；所有路由由现有 handleAdmin 统一执行 Bearer 鉴权。 */
export function createMemoryAdminRoutes(resolve: (ctx: AdminContext, ns: string) => MemoryAdminRpc, read: (ctx: AdminContext, ns: string) => MemoryReadRpc): AdminRoute[] {
  const guarded = (handle: AdminRoute["handle"]): AdminRoute["handle"] => async ctx => {
    try { return await handle(ctx); }
    catch (error) {
      if (error instanceof HttpError) return json({ error: error.status === 413 ? "too_large" : "invalid" }, error.status);
      if (error instanceof Error && error.message.includes("memory_rule:protected")) return json({error:"rule_management_required"},409);
      // RPC 跨 isolate 时自定义 Error 的原型可能被擦除，Thread 应保留可识别的短错误分类。
      if (error instanceof MemoryStoreError && error.message !== "memory_admin:conflict") return json({error:"invalid"},400);
      if (error instanceof MemoryAdminError) return json({ error: error.code }, error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400);
      if (error instanceof Error && /^memory_admin:(not_found|conflict|invalid)$/.test(error.message)) {
        const code = error.message.slice("memory_admin:".length);
        return json({ error: code }, code === "not_found" ? 404 : code === "conflict" ? 409 : 400);
      }
      throw error;
    }
  };
  return [
    {method:"POST",path:"/admin/memory/entries",handle:guarded(async ctx=>{
      const ns=nsFrom(ctx); return json(await resolve(ctx,ns).saveMemory(ns,null,await body(ctx.request,MemoryEditorSchema)));
    })},
    {method:"PUT",path:/^\/admin\/memory\/(?<id>[1-9]\d{0,14})$/,handle:guarded(async ctx=>{
      const ns=nsFrom(ctx),input=await body(ctx.request,Type.Object({entry:MemoryEditorSchema,expectedVersion:REVISION},strict));
      return json(await resolve(ctx,ns).saveMemory(ns,Number(ctx.params.id),input.entry,input.expectedVersion));
    })},
    {method:"DELETE",path:/^\/admin\/memory\/(?<id>[1-9]\d{0,14})$/,handle:guarded(async ctx=>{
      const ns=nsFrom(ctx),input=ctx.request.body!==null?await body(ctx.request,Type.Object({expectedVersion:Type.Optional(REVISION)},strict)):{};
      const result=await resolve(ctx,ns).forgetMemory(ns,Number(ctx.params.id),input.expectedVersion);
      if(result.status==="not_found")throw new MemoryAdminError("not_found"); return json(result);
    })},
    {method:"GET",path:"/admin/memory/candidates",handle:guarded(async ctx=>{
      const ns=nsFrom(ctx);return json({candidates:await read(ctx,ns).memoryCandidates(ns)});
    })},
    {method:"POST",path:/^\/admin\/memory\/candidates\/(?<id>[1-9]\d{0,14})\/(?<decision>accept|reject)$/,handle:guarded(async ctx=>{
      const ns=nsFrom(ctx);return json(await resolve(ctx,ns).decideMemoryCandidate(ns,Number(ctx.params.id),ctx.params.decision==="accept"));
    })},
    { method: "GET", path: "/admin/memory/list", handle: guarded(async ctx => {
      const ns = nsFrom(ctx), parsed = query(ctx.url); return json(await read(ctx, ns).memoryList(ns, parsed));
    }) },
    { method: "GET", path: /^\/admin\/memory\/(?<id>[1-9]\d{0,14})$/, handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json(await read(ctx, ns).memoryDetail(ns, Number(ctx.params.id)));
    }) },
    { method: "POST", path: /^\/admin\/memory\/(?<id>[1-9]\d{0,14})\/restore$/, handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json(await resolve(ctx, ns).restoreMemory(ns, Number(ctx.params.id), await body(ctx.request, RESTORE)));
    }) },
    { method: "GET", path: "/admin/memory/jobs", handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json({ jobs: await read(ctx, ns).memoryJobs(ns) });
    }) },
    { method: "POST", path: "/admin/memory/consolidate", handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json(await resolve(ctx, ns).consolidateMemory(ns));
    }) },
    { method: "POST", path: /^\/admin\/memory\/jobs\/(?<batchId>[0-9a-f-]{36})\/rollback$/, handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json(await resolve(ctx, ns).rollbackMemory(ns, ctx.params.batchId!));
    }) },
    { method: "GET", path: "/admin/memory/proposals", handle: guarded(async ctx => {
      const ns = nsFrom(ctx), status = ctx.url.searchParams.get("status") ?? "pending";
      if (status !== "pending" && status !== "accepted" && status !== "rejected" && status !== "all") throw new MemoryAdminError("invalid");
      return json({ proposals: await read(ctx, ns).memoryProposals(ns, status) });
    }) },
    { method: "POST", path: "/admin/memory/proposals", handle: guarded(async ctx => {
      const ns = nsFrom(ctx); return json(await resolve(ctx, ns).generateMemoryProposal(ns));
    }) },
    { method: "POST", path: /^\/admin\/memory\/proposals\/(?<id>[1-9]\d{0,14})\/(?<decision>accept|reject)$/, handle: guarded(async ctx => {
      const ns = nsFrom(ctx), input = await body(ctx.request, DECISION);
      return json(await resolve(ctx, ns).decideMemoryProposal(ns, Number(ctx.params.id), ctx.params.decision === "accept" ? "accepted" : "rejected", input.expectedRevision));
    }) },
    { method: "GET", path: "/admin/memory/profile/versions", handle: guarded(async ctx => {
      const ns = nsFrom(ctx);
      return json({ versions: await read(ctx, ns).profileVersions(ns) });
    }) },
    { method: "POST", path: "/admin/memory/profile/restore", handle: guarded(async ctx => {
      const ns = nsFrom(ctx), input = await body(ctx.request, PROFILE_RESTORE);
      return json({ profile: await resolve(ctx, ns).restoreProfile(ns, input.versionId, input.expectedRevision) });
    }) },
  ];
}
