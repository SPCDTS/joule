import { DurableObject } from "cloudflare:workers";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { sha256Hex } from "../shared/hash";

const NameSchema = Type.String({ pattern: "^[a-zA-Z0-9:_-]{1,160}$" });
export const ResourceIdSchema = Type.String({ pattern: "^sbx:[a-f0-9-]{36,64}$" });
export const SandboxResourceSchema = Type.Object({
  id: ResourceIdSchema, owner: NameSchema, createdAt: Type.Number(), kind: Type.Literal("cloudflare"), providerId: Type.Literal("cloudflare"), name: NameSchema, sourceId: Type.Optional(ResourceIdSchema),
}, { additionalProperties: false });
export type SandboxResource = Static<typeof SandboxResourceSchema>;
export const CreateResourceSchema = Type.Object({ providerId: Type.Optional(Type.Literal("cloudflare")) }, { additionalProperties: false });
export const ResourceListSchema = Type.Object({ assignedSandboxId: ResourceIdSchema, resources: Type.Array(SandboxResourceSchema) });
type ResourceRecord = { kind: "ready" | "preparing"; resource: SandboxResource; fingerprint?: string };
const prefix = "resource:", key = (id: string) => prefix + id;
const isCloudflareRecord = (r: { resource: unknown }): r is ResourceRecord => Check(SandboxResourceSchema, r.resource);

export class CloudflareWorkspaceResourcesDO extends DurableObject<Env> {
  async list(owner: string): Promise<Static<typeof ResourceListSchema>> {
    if (!Check(NameSchema, owner)) throw new Error("invalid_request");
    const id = "sbx:" + sha256Hex(owner + ":cloudflare"), resource: SandboxResource = { id, owner, kind: "cloudflare", providerId: "cloudflare", name: owner, createdAt: 0 };
    await this.ctx.storage.transaction(async tx => { if (!await tx.get(key(id))) await tx.put(key(id), { kind: "ready", resource } satisfies ResourceRecord); });
    const records = await this.ctx.storage.list<ResourceRecord>({ prefix });
    return { assignedSandboxId: id, resources: [...records.values()].filter(r => isCloudflareRecord(r) && r.kind === "ready" && r.resource.owner === owner).map(r => r.resource) };
  }
  async get(owner: string, id: string): Promise<SandboxResource | null> {
    if (!Check(ResourceIdSchema, id)) return null;
    const record = await this.ctx.storage.get<ResourceRecord>(key(id));
    return record && isCloudflareRecord(record) && record.resource.owner === owner && record.kind === "ready" ? record.resource : null;
  }
  async maintenancePage(owner: string, cursor?: string): Promise<{ resources: SandboxResource[]; cursor?: string }> {
    if (!Check(NameSchema, owner) || (cursor !== undefined && !cursor.startsWith(prefix))) throw new Error("invalid_request");
    const records = await this.ctx.storage.list<ResourceRecord>({ prefix, startAfter: cursor, limit: 5 });
    return { resources: [...records.values()].filter(r => isCloudflareRecord(r) && r.kind === "ready" && r.resource.owner === owner).map(r => r.resource), ...(records.size === 5 ? { cursor: [...records.keys()].at(-1)! } : {}) };
  }
  async create(owner: string, operationId: string, input: unknown): Promise<SandboxResource> {
    if (!Check(NameSchema, owner) || !Check(NameSchema, operationId) || !Check(CreateResourceSchema, input)) throw new Error("invalid_request");
    const id = "sbx:" + sha256Hex(owner + ":create:" + operationId), fingerprint = JSON.stringify({ providerId: "cloudflare" });
    const resource: SandboxResource = { id, owner, createdAt: Date.now(), kind: "cloudflare", providerId: "cloudflare", name: "resource:" + id.slice(4) };
    const record = await this.ctx.storage.transaction(async tx => {
      const prior = await tx.get<ResourceRecord>(key(id));
      if (prior) return prior;
      if ([...(await tx.list<ResourceRecord>({ prefix })).values()].filter(isCloudflareRecord).length >= 256) throw new Error("sandbox_limit");
      const ready: ResourceRecord = { kind: "ready", resource, fingerprint };
      await tx.put(key(id), ready);
      return ready;
    });
    if (!isCloudflareRecord(record) || record.resource.owner !== owner || (record.fingerprint && record.fingerprint !== fingerprint)) throw new Error("operation_conflict");
    if (record.kind === "preparing") await this.ctx.storage.put(key(id), { kind: "ready", resource: record.resource, fingerprint } satisfies ResourceRecord);
    return record.resource;
  }
}
