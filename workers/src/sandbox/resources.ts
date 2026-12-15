import { DurableObject } from "cloudflare:workers";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { sha256Hex } from "../shared/hash";
import { isValidLayerfsBranchName } from "./layerfs-identity";

export const SANDBOX_RESOURCE_LIMIT = 256;
export function resourceSandboxName(id: string): string {
  if (!/^sbx:[a-f0-9-]{36,64}$/.test(id)) throw new Error("invalid_request");
  return "resource:" + id.slice(4);
}
export const defaultSandboxId = (owner: string) => "sbx:" + sha256Hex(owner + ":cloudflare");
const NameSchema = Type.String({ pattern: "^[a-zA-Z0-9:_-]{1,160}$" });
export const ResourceIdSchema = Type.String({ pattern: "^sbx:[a-f0-9-]{36,64}$" });
export const WorkspaceStorageSchema = Type.Union([Type.Literal("scratch"), Type.Literal("layerfs")]);
export type WorkspaceStorageKind = Static<typeof WorkspaceStorageSchema>;
export const SandboxResourceSchema = Type.Object({
  id: ResourceIdSchema, owner: NameSchema, createdAt: Type.Number(), kind: Type.Literal("cloudflare"), providerId: Type.Literal("cloudflare"), name: NameSchema, sourceId: Type.Optional(ResourceIdSchema),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  storage: Type.Optional(WorkspaceStorageSchema),
  parentSandboxId: Type.Optional(ResourceIdSchema),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 63 })),
  readOnly: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type SandboxResource = Static<typeof SandboxResourceSchema>;
export const SandboxToolCreateSchema = Type.Object({
  providerId: Type.Optional(Type.Literal("cloudflare")),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  storage: Type.Optional(WorkspaceStorageSchema),
}, { additionalProperties: false });
export const CreateResourceSchema = Type.Object({
  providerId: Type.Optional(Type.Literal("cloudflare")),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  storage: Type.Optional(WorkspaceStorageSchema),
  parentSandboxId: Type.Optional(ResourceIdSchema),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 63 })),
  readOnly: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const ResourceListSchema = Type.Object({ assignedSandboxId: ResourceIdSchema, resources: Type.Array(SandboxResourceSchema) });
type ResourceRecord = { kind: "ready" | "preparing"; resource: SandboxResource; fingerprint?: string };
const prefix = "resource:", key = (id: string) => prefix + id;
const isCloudflareRecord = (r: { resource: unknown }): r is ResourceRecord => Check(SandboxResourceSchema, r.resource);
const normalizeResource = (resource: SandboxResource): SandboxResource => ({ ...resource, storage: resource.storage ?? "scratch" });

export class CloudflareWorkspaceResourcesDO extends DurableObject<Env> {
  async list(owner: string): Promise<Static<typeof ResourceListSchema>> {
    if (!Check(NameSchema, owner)) throw new Error("invalid_request");
    const id = defaultSandboxId(owner), resource: SandboxResource = { id, owner, kind: "cloudflare", providerId: "cloudflare", name: owner, createdAt: 0, storage: "scratch" };
    await this.ctx.storage.transaction(async tx => { if (!await tx.get(key(id))) await tx.put(key(id), { kind: "ready", resource } satisfies ResourceRecord); });
    const records = await this.ctx.storage.list<ResourceRecord>({ prefix });
    return { assignedSandboxId: id, resources: [...records.values()].filter(r => isCloudflareRecord(r) && r.kind === "ready" && r.resource.owner === owner).map(r => normalizeResource(r.resource)) };
  }
  async get(owner: string, id: string): Promise<SandboxResource | null> {
    if (!Check(ResourceIdSchema, id)) return null;
    const record = await this.ctx.storage.get<ResourceRecord>(key(id));
    return record && isCloudflareRecord(record) && record.resource.owner === owner && record.kind === "ready" ? normalizeResource(record.resource) : null;
  }
  async maintenancePage(owner: string, cursor?: string): Promise<{ resources: SandboxResource[]; cursor?: string }> {
    if (!Check(NameSchema, owner) || (cursor !== undefined && !cursor.startsWith(prefix))) throw new Error("invalid_request");
    const records = await this.ctx.storage.list<ResourceRecord>({ prefix, startAfter: cursor, limit: 5 });
    return { resources: [...records.values()].filter(r => isCloudflareRecord(r) && r.kind === "ready" && r.resource.owner === owner).map(r => normalizeResource(r.resource)), ...(records.size === 5 ? { cursor: [...records.keys()].at(-1)! } : {}) };
  }
  async create(owner: string, operationId: string, input: unknown): Promise<SandboxResource> {
    return (await this.allocate(owner, operationId, input)).resource;
  }
  async allocate(owner: string, operationId: string, input: unknown): Promise<{ resource: SandboxResource; created: boolean }> {
    if (!Check(NameSchema, owner) || !Check(NameSchema, operationId) || !Check(CreateResourceSchema, input)) throw new Error("invalid_request");
    const label = input.label === undefined ? undefined : input.label.trim();
    if (input.label !== undefined && !label) throw new Error("invalid_request");
    const storage: WorkspaceStorageKind = input.storage ?? "scratch";
    const branch = input.branch?.trim() || undefined;
    if (storage === "layerfs" && branch !== undefined && !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
    const parentSandboxId = input.parentSandboxId;
    const readOnly = input.readOnly ? true : undefined;
    const id = "sbx:" + sha256Hex(owner + ":create:" + operationId);
    const fingerprint = JSON.stringify({
      providerId: "cloudflare",
      ...(label ? { label } : {}),
      ...(storage !== "scratch" ? { storage } : {}),
      ...(parentSandboxId ? { parentSandboxId } : {}),
      ...(branch ? { branch } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    });
    const resource: SandboxResource = {
      id,
      owner,
      createdAt: Date.now(),
      kind: "cloudflare",
      providerId: "cloudflare",
      name: resourceSandboxName(id),
      ...(label ? { label } : {}),
      storage,
      ...(parentSandboxId ? { parentSandboxId } : {}),
      ...(branch ? { branch } : {}),
      ...(readOnly ? { readOnly } : {}),
    };
    const { record, created } = await this.ctx.storage.transaction(async tx => {
      const prior = await tx.get<ResourceRecord>(key(id));
      if (prior) return { record: prior, created: false };
      if ([...(await tx.list<ResourceRecord>({ prefix })).values()].filter(isCloudflareRecord).length >= SANDBOX_RESOURCE_LIMIT) throw new Error("sandbox_limit");
      const ready: ResourceRecord = { kind: "ready", resource, fingerprint };
      await tx.put(key(id), ready);
      return { record: ready, created: true };
    });
    if (!isCloudflareRecord(record) || record.resource.owner !== owner || (record.fingerprint && record.fingerprint !== fingerprint)) throw new Error("operation_conflict");
    if (record.kind === "preparing") await this.ctx.storage.put(key(id), { kind: "ready", resource: normalizeResource(record.resource), fingerprint } satisfies ResourceRecord);
    return { resource: normalizeResource(record.resource), created };
  }
  async setStorage(owner: string, id: string, storage: WorkspaceStorageKind): Promise<SandboxResource> {
    if (!Check(NameSchema, owner) || !Check(ResourceIdSchema, id) || !Check(WorkspaceStorageSchema, storage)) throw new Error("invalid_request");
    if (id === defaultSandboxId(owner)) await this.list(owner);
    return this.ctx.storage.transaction(async tx => {
      const record = await tx.get<ResourceRecord>(key(id));
      if (!record || !isCloudflareRecord(record) || record.resource.owner !== owner || record.kind !== "ready") throw new Error("not_found");
      const updated = normalizeResource({ ...record.resource, storage });
      await tx.put(key(id), { ...record, resource: updated } satisfies ResourceRecord);
      return updated;
    });
  }
  async delete(owner: string, id: string): Promise<{ deleted: boolean; resource?: SandboxResource }> {
    if (!Check(NameSchema, owner) || !Check(ResourceIdSchema, id)) throw new Error("invalid_request");
    if (id === defaultSandboxId(owner)) throw new Error("cannot_delete_default_sandbox");
    const record = await this.ctx.storage.get<ResourceRecord>(key(id));
    if (!record || !isCloudflareRecord(record) || record.resource.owner !== owner) return { deleted: false };
    await this.ctx.storage.delete(key(id));
    return { deleted: true, resource: record.resource };
  }
}
