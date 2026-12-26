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
export const SandboxResourceSchema = Type.Object({
  id: ResourceIdSchema, owner: NameSchema, createdAt: Type.Number(), kind: Type.Literal("cloudflare"), providerId: Type.Literal("cloudflare"), name: NameSchema, sourceId: Type.Optional(ResourceIdSchema),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  parentSandboxId: Type.Optional(ResourceIdSchema),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 63 })),
  readOnly: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type SandboxResource = Static<typeof SandboxResourceSchema>;
export const SandboxToolCreateSchema = Type.Object({
  providerId: Type.Optional(Type.Literal("cloudflare")),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
}, { additionalProperties: false });
export const CreateResourceSchema = Type.Object({
  providerId: Type.Optional(Type.Literal("cloudflare")),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  parentSandboxId: Type.Optional(ResourceIdSchema),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 63 })),
  readOnly: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const ResourceListSchema = Type.Object({ assignedSandboxId: ResourceIdSchema, resources: Type.Array(SandboxResourceSchema) });
type ResourceRecord = { kind: "ready" | "preparing"; resource: SandboxResource; fingerprint?: string };
const prefix = "resource:", key = (id: string) => prefix + id;
function stripLegacyResourceStorage(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy.storage;
  return copy;
}
function readStoredRecord(raw: unknown): ResourceRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { kind?: unknown; resource?: unknown; fingerprint?: unknown };
  if (rec.kind !== "ready" && rec.kind !== "preparing") return null;
  const resource = stripLegacyResourceStorage(rec.resource);
  if (!Check(SandboxResourceSchema, resource)) return null;
  return {
    kind: rec.kind,
    resource,
    ...(typeof rec.fingerprint === "string" ? { fingerprint: rec.fingerprint } : {}),
  };
}
function normalizeStoredFingerprint(fp: string | undefined): string | undefined {
  if (!fp) return fp;
  try {
    const parsed = JSON.parse(fp) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fp;
    const copy = { ...(parsed as Record<string, unknown>) };
    delete copy.storage;
    return JSON.stringify(copy);
  } catch {
    return fp;
  }
}

export class CloudflareWorkspaceResourcesDO extends DurableObject<Env> {
  async list(owner: string): Promise<Static<typeof ResourceListSchema>> {
    if (!Check(NameSchema, owner)) throw new Error("invalid_request");
    const id = defaultSandboxId(owner), resource: SandboxResource = { id, owner, kind: "cloudflare", providerId: "cloudflare", name: owner, createdAt: 0 };
    await this.ctx.storage.transaction(async tx => { if (!await tx.get(key(id))) await tx.put(key(id), { kind: "ready", resource } satisfies ResourceRecord); });
    const records = await this.ctx.storage.list({ prefix });
    const resources: SandboxResource[] = [];
    for (const raw of records.values()) {
      const record = readStoredRecord(raw);
      if (record && record.kind === "ready" && record.resource.owner === owner) resources.push(record.resource);
    }
    return { assignedSandboxId: id, resources };
  }
  async get(owner: string, id: string): Promise<SandboxResource | null> {
    if (!Check(ResourceIdSchema, id)) return null;
    const record = readStoredRecord(await this.ctx.storage.get(key(id)));
    return record && record.resource.owner === owner && record.kind === "ready" ? record.resource : null;
  }
  async maintenancePage(owner: string, cursor?: string): Promise<{ resources: SandboxResource[]; cursor?: string }> {
    if (!Check(NameSchema, owner) || (cursor !== undefined && !cursor.startsWith(prefix))) throw new Error("invalid_request");
    const records = await this.ctx.storage.list({ prefix, startAfter: cursor, limit: 5 });
    const resources: SandboxResource[] = [];
    for (const raw of records.values()) {
      const record = readStoredRecord(raw);
      if (record && record.kind === "ready" && record.resource.owner === owner) resources.push(record.resource);
    }
    return { resources, ...(records.size === 5 ? { cursor: [...records.keys()].at(-1)! } : {}) };
  }
  async create(owner: string, operationId: string, input: unknown): Promise<SandboxResource> {
    return (await this.allocate(owner, operationId, input)).resource;
  }
  async allocate(owner: string, operationId: string, input: unknown): Promise<{ resource: SandboxResource; created: boolean }> {
    if (!Check(NameSchema, owner) || !Check(NameSchema, operationId) || !Check(CreateResourceSchema, input)) throw new Error("invalid_request");
    const label = input.label === undefined ? undefined : input.label.trim();
    if (input.label !== undefined && !label) throw new Error("invalid_request");
    const branch = input.branch?.trim() || undefined;
    if (branch !== undefined && !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
    const parentSandboxId = input.parentSandboxId;
    const readOnly = input.readOnly ? true : undefined;
    const id = "sbx:" + sha256Hex(owner + ":create:" + operationId);
    const fingerprint = JSON.stringify({
      providerId: "cloudflare",
      ...(label ? { label } : {}),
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
      ...(parentSandboxId ? { parentSandboxId } : {}),
      ...(branch ? { branch } : {}),
      ...(readOnly ? { readOnly } : {}),
    };
    const { record, created } = await this.ctx.storage.transaction(async tx => {
      const priorRaw = await tx.get(key(id));
      if (priorRaw !== undefined) return { record: readStoredRecord(priorRaw), created: false };
      let count = 0;
      for (const raw of (await tx.list({ prefix })).values()) {
        if (readStoredRecord(raw)) count++;
      }
      if (count >= SANDBOX_RESOURCE_LIMIT) throw new Error("sandbox_limit");
      const ready: ResourceRecord = { kind: "ready", resource, fingerprint };
      await tx.put(key(id), ready);
      return { record: ready, created: true };
    });
    if (!record || record.resource.owner !== owner || (record.fingerprint && normalizeStoredFingerprint(record.fingerprint) !== fingerprint)) throw new Error("operation_conflict");
    if (record.kind === "preparing") await this.ctx.storage.put(key(id), { kind: "ready", resource: record.resource, fingerprint } satisfies ResourceRecord);
    return { resource: record.resource, created };
  }
  async delete(owner: string, id: string): Promise<{ deleted: boolean; resource?: SandboxResource }> {
    if (!Check(NameSchema, owner) || !Check(ResourceIdSchema, id)) throw new Error("invalid_request");
    if (id === defaultSandboxId(owner)) throw new Error("cannot_delete_default_sandbox");
    const record = readStoredRecord(await this.ctx.storage.get(key(id)));
    if (!record || record.resource.owner !== owner) return { deleted: false };
    await this.ctx.storage.delete(key(id));
    return { deleted: true, resource: record.resource };
  }
}
