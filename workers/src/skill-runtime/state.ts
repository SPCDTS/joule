import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { scopePrefix } from "../media/repository";
import { relativeSandboxPath, SKILL_STATE_ROOT, type RuntimeSnapshot, type SandboxClient } from "../sandbox/client";
import { TokenVault } from "../shared/crypto";
import { sha256Hex } from "../shared/hash";
import { SKILL_MAX_OUTPUT_BYTES, SKILL_MAX_OUTPUT_FILES, SKILL_STATE_FILE_MAX_BYTES, SKILL_STATE_MAX_BYTES, SkillNameSchema } from "../skills";

const SKILL_STATE_HEAD = "skill-state:head", SKILL_STATE_RECENT = "skill-state:recent";
const strict = { additionalProperties: false } as const;
const StateFileSchema = Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }), bytes: Type.Integer({ minimum: 0, maximum: SKILL_STATE_FILE_MAX_BYTES }), mime: Type.Optional(Type.String({ maxLength: 200 })), mode: Type.Integer({ minimum: 0, maximum: 511 }) }, strict);
const StateManifestSchema = Type.Object({ schemaVersion: Type.Literal(1), skill: SkillNameSchema, revision: Type.String({ pattern: "^[a-f0-9-]{1,64}$" }), updatedAt: Type.Integer({ minimum: 0 }), files: Type.Array(StateFileSchema, { maxItems: 20000 }), directories: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 20000 }), totalBytes: Type.Integer({ minimum: 0, maximum: SKILL_STATE_MAX_BYTES }) }, strict);
type SkillStateManifest = Static<typeof StateManifestSchema>;

export type SkillStateSummary = { skill: string; revision: string; updatedAt: number; totalBytes: number; fileCount: number; files: Array<{ path: string; bytes: number; mode: number }> };
export type SkillRunOutcome = { stdout: string; stderr: string; code: number | null; timedOut: boolean; truncated: boolean; rolledBack: boolean; stateRevision: string; outputs: Array<{ path: string; bytes: number; data: Uint8Array }> };
export type SkillBashInput = { skill: string; revision: string; files: Record<string, string>; installNpmDeps: boolean; depsHash: string; command: string; timeoutMs: number };

type Deps = {
  workspaceId: string; bucket: R2Bucket; storage: DurableObjectStorage; vault: TokenVault; runtime: SandboxClient;
  runtimeReady(): boolean; resetRuntime(): Promise<unknown>;
  onDiag?(input: { level?: "warn" | "error"; event: string; error?: unknown; code?: string; detail?: Record<string, string | number | boolean | null> }): void;
};

const manifestAad = (skill: string, rev: string) => JSON.stringify(["skill-state-manifest", skill, rev]);
const blobAad = (skill: string, hash: string) => JSON.stringify(["skill-state-blob", skill, hash]);

function parseStateManifest(value: unknown, skill: string, revision: string): SkillStateManifest {
  if (!Check(StateManifestSchema, value) || value.skill !== skill || value.revision !== revision) throw new Error("skill_state_corrupt");
  const paths = new Set<string>();
  let total = 0;
  for (const f of value.files) { relativeSandboxPath(f.path); if (paths.has(f.path)) throw new Error("skill_state_corrupt"); paths.add(f.path); total += f.bytes; }
  for (const d of value.directories) { relativeSandboxPath(d); if (paths.has(d)) throw new Error("skill_state_corrupt"); paths.add(d); }
  const filePaths = new Set(value.files.map(f => f.path));
  for (const item of paths) {
    const parts = item.split("/");
    for (let end = 1; end < parts.length; end++) if (filePaths.has(parts.slice(0, end).join("/"))) throw new Error("skill_state_corrupt");
  }
  if (total !== value.totalBytes) throw new Error("skill_state_corrupt");
  return value;
}

const toSummary = (m: SkillStateManifest): SkillStateSummary => ({
  skill: m.skill, revision: m.revision, updatedAt: m.updatedAt, totalBytes: m.totalBytes, fileCount: m.files.length,
  files: m.files.map(f => ({ path: f.path, bytes: f.bytes, mode: f.mode })),
});

export class SkillStateManager {
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private hydrated = false;
  private materializedDepsHash = "";
  constructor(private readonly deps: Deps) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    if (this.pending >= 4) return Promise.reject(new Error("skill_busy"));
    this.pending++;
    const run = this.queue.then(work, work).finally(() => { this.pending--; });
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async prefix(): Promise<string> { return `${await scopePrefix("skill-state:" + this.deps.workspaceId)}/skill-state`; }
  private async invalidateRuntime() { this.hydrated = false; this.materializedDepsHash = ""; if (this.deps.runtimeReady()) await this.deps.resetRuntime().catch(() => {}); }

  private async loadManifest(skill: string, revision?: string): Promise<SkillStateManifest> {
    if (!Check(SkillNameSchema, skill)) throw new Error("invalid_skill");
    const head = revision ?? (await this.deps.storage.get<string>(SKILL_STATE_HEAD)) ?? "0";
    if (head === "0") return { schemaVersion: 1, skill, revision: "0", updatedAt: 0, files: [], directories: [], totalBytes: 0 };
    if (!/^[a-f0-9-]{1,64}$/.test(head)) throw new Error("skill_state_corrupt");
    const obj = await this.deps.bucket.get(`${await this.prefix()}/manifests/${head}`);
    if (!obj) throw new Error("skill_state_corrupt");
    return parseStateManifest(JSON.parse(await this.deps.vault.decrypt(await obj.text(), manifestAad(skill, head))), skill, head);
  }

  private async readDecryptedBlob(skill: string, file: SkillStateManifest["files"][number]): Promise<Uint8Array> {
    const obj = await this.deps.bucket.get(`${await this.prefix()}/blobs/${file.sha256}`);
    if (!obj) throw new Error("skill_state_corrupt");
    const plain = await this.deps.vault.decryptBytes(new Uint8Array(await obj.arrayBuffer()), blobAad(skill, file.sha256));
    if (plain.byteLength !== file.bytes || sha256Hex(plain) !== file.sha256) throw new Error("skill_state_corrupt");
    return plain;
  }

  private async persistManifest(skill: string, next: SkillStateManifest): Promise<void> {
    const prefix = await this.prefix();
    await this.deps.bucket.put(`${prefix}/manifests/${next.revision}`, await this.deps.vault.encrypt(JSON.stringify(next), manifestAad(skill, next.revision)));
    const recent = (await this.deps.storage.get<string[]>(SKILL_STATE_RECENT)) ?? [];
    recent.push(next.revision);
    const evicted = recent.length > 3 ? recent.splice(0, recent.length - 3) : [];
    await this.deps.storage.put({ [SKILL_STATE_HEAD]: next.revision, [SKILL_STATE_RECENT]: recent });
    if (!evicted.length) return;
    const evictedHashes = new Set<string>();
    for (const old of evicted) { try { for (const f of (await this.loadManifest(skill, old)).files) evictedHashes.add(f.sha256); } catch {} }
    if (evictedHashes.size) {
      const liveHashes = new Set(next.files.map(f => f.sha256));
      let liveLoaded = true;
      for (const rev of recent) if (rev !== next.revision) {
        try { for (const f of (await this.loadManifest(skill, rev)).files) liveHashes.add(f.sha256); } catch { liveLoaded = false; break; }
      }
      if (liveLoaded) for (const hash of evictedHashes) if (!liveHashes.has(hash)) await this.deps.bucket.delete(`${prefix}/blobs/${hash}`).catch(() => {});
    }
    for (const old of evicted) await this.deps.bucket.delete(`${prefix}/manifests/${old}`).catch(() => {});
  }

  private async commitSnapshot(skill: string, previous: SkillStateManifest, snapshot: RuntimeSnapshot): Promise<SkillStateManifest> {
    if (snapshot.totalBytes > SKILL_STATE_MAX_BYTES) throw new Error("workspace_quota");
    if (JSON.stringify(snapshot.files) === JSON.stringify(previous.files) && JSON.stringify(snapshot.directories) === JSON.stringify(previous.directories)) return previous;
    const prefix = await this.prefix(), prevHashes = new Set(previous.files.map(f => f.sha256));
    for (const file of snapshot.files) {
      if (file.bytes > SKILL_STATE_FILE_MAX_BYTES) throw new Error("workspace_quota");
      if (prevHashes.has(file.sha256)) continue;
      const bytes = this.deps.runtime.readSkillStateBlob ? await this.deps.runtime.readSkillStateBlob(file.path) : await this.deps.runtime.readBlob(`${SKILL_STATE_ROOT}/${file.path}`);
      if (bytes.byteLength !== file.bytes || sha256Hex(bytes) !== file.sha256) throw new Error("blob_corrupt");
      await this.deps.bucket.put(`${prefix}/blobs/${file.sha256}`, await this.deps.vault.encryptBytes(bytes, blobAad(skill, file.sha256)));
      prevHashes.add(file.sha256);
    }
    const revision = crypto.randomUUID();
    const next = parseStateManifest({ schemaVersion: 1, skill, revision, updatedAt: Date.now(), files: snapshot.files, directories: snapshot.directories, totalBytes: snapshot.totalBytes }, skill, revision);
    await this.persistManifest(skill, next);
    return next;
  }

  runBash(input: SkillBashInput): Promise<SkillRunOutcome> {
    return this.serial(async () => {
      if (!this.deps.runtime.execSkillBash || !this.deps.runtime.materializeSkill || !this.deps.runtime.skillStateSnapshot
        || !this.deps.runtime.readSkillOutBlob || !this.deps.runtime.clearSkillOut || !this.deps.runtime.skillStateRestore) throw new Error("sandbox_unavailable");
      const previous = await this.loadManifest(input.skill);
      if (!this.hydrated || !this.deps.runtimeReady()) {
        this.hydrated = false; this.materializedDepsHash = "";
        await this.deps.resetRuntime();
        await this.deps.runtime.skillStateRestore({ files: previous.files, directories: previous.directories, totalBytes: previous.totalBytes }, f => this.readDecryptedBlob(input.skill, f));
        this.hydrated = true;
      }
      try {
        if (input.installNpmDeps && input.depsHash && this.materializedDepsHash !== input.depsHash) {
          const cacheKey = "node24-npm-" + input.depsHash;
          const restored = this.deps.runtime.restoreCachedDir ? await this.deps.runtime.restoreCachedDir(cacheKey, "/opt/skill-deps").catch(error => { this.deps.onDiag?.({ level: "warn", event: "skill_dir_cache_restore_failed", error, detail: { skill: input.skill, cacheKey } }); return false; }) : false;
          await this.deps.runtime.materializeSkill(input);
          this.materializedDepsHash = input.depsHash;
          if (!restored && this.deps.runtime.saveCachedDir) await this.deps.runtime.saveCachedDir(cacheKey, "/opt/skill-deps").catch(error => { this.deps.onDiag?.({ level: "warn", event: "skill_dir_cache_save_failed", error, detail: { skill: input.skill, cacheKey } }); });
        } else await this.deps.runtime.materializeSkill(input);
        const res = await this.deps.runtime.execSkillBash({ command: input.command, timeoutMs: input.timeoutMs });
        if (res.timedOut || res.code === null) {
          this.hydrated = false; this.materializedDepsHash = ""; await this.deps.resetRuntime().catch(() => {});
          return { stdout: res.stdout, stderr: res.stderr, code: res.code, timedOut: res.timedOut, truncated: res.truncated, rolledBack: true, stateRevision: previous.revision, outputs: [] };
        }
        if (res.outputs.length > SKILL_MAX_OUTPUT_FILES) throw new Error("output_limit");
        const outputs: SkillRunOutcome["outputs"] = [];
        let totalOutputBytes = 0;
        for (const out of res.outputs) {
          const rel = relativeSandboxPath(out.path); totalOutputBytes += out.bytes;
          if (out.bytes > SKILL_MAX_OUTPUT_BYTES || totalOutputBytes > SKILL_MAX_OUTPUT_BYTES) throw new Error("output_limit");
          const data = await this.deps.runtime.readSkillOutBlob(rel);
          if (data.byteLength !== out.bytes || sha256Hex(data) !== out.sha256) throw new Error("blob_corrupt");
          outputs.push({ path: rel, bytes: data.byteLength, data });
        }
        await this.deps.runtime.clearSkillOut();
        const next = await this.commitSnapshot(input.skill, previous, await this.deps.runtime.skillStateSnapshot());
        return { stdout: res.stdout, stderr: res.stderr, code: res.code, timedOut: res.timedOut, truncated: res.truncated, rolledBack: false, stateRevision: next.revision, outputs };
      } catch (error) {
        this.hydrated = false; this.materializedDepsHash = ""; await this.deps.resetRuntime().catch(() => {}); throw error;
      }
    });
  }

  list(skill: string): Promise<SkillStateSummary> { return this.serial(async () => toSummary(await this.loadManifest(skill))); }

  importFiles(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> {
    return this.serial(async () => {
      if (!input.files.length || input.files.length > 64) throw new Error("invalid_request");
      const current = await this.loadManifest(input.skill), prefix = await this.prefix();
      const fileMap = new Map(current.files.map(f => [f.path, f])), dirSet = new Set(current.directories), seen = new Set<string>();
      const prepared: Array<{ rel: string; bytes: Uint8Array }> = [];
      let candidateTotal = current.totalBytes;
      for (const entry of input.files) {
        const rel = relativeSandboxPath(entry.path);
        if (seen.has(rel)) throw new Error("invalid_request");
        if (dirSet.has(rel) || current.files.some(f => rel.startsWith(f.path + "/"))) throw new Error("workspace_conflict");
        seen.add(rel);
        if (!(entry.bytes instanceof Uint8Array) || entry.bytes.byteLength > SKILL_STATE_FILE_MAX_BYTES) throw new Error("too_large");
        const parts = rel.split("/");
        for (let i = 1; i < parts.length; i++) { const anc = parts.slice(0, i).join("/"); if (fileMap.has(anc) || seen.has(anc)) throw new Error("workspace_conflict"); dirSet.add(anc); }
        for (const prior of seen) if (prior !== rel && (prior.startsWith(rel + "/") || rel.startsWith(prior + "/"))) throw new Error("workspace_conflict");
        candidateTotal += entry.bytes.byteLength - (fileMap.get(rel)?.bytes ?? 0);
        prepared.push({ rel, bytes: entry.bytes });
      }
      if (candidateTotal > SKILL_STATE_MAX_BYTES) throw new Error("workspace_quota");
      for (const { rel, bytes } of prepared) {
        const hash = sha256Hex(bytes);
        await this.deps.bucket.put(`${prefix}/blobs/${hash}`, await this.deps.vault.encryptBytes(bytes, blobAad(input.skill, hash)));
        fileMap.set(rel, { path: rel, sha256: hash, bytes: bytes.byteLength, mode: 0o600 });
      }
      const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path)), totalBytes = files.reduce((s, f) => s + f.bytes, 0);
      if (totalBytes > SKILL_STATE_MAX_BYTES) throw new Error("workspace_quota");
      const revision = crypto.randomUUID(), next = parseStateManifest({ schemaVersion: 1, skill: input.skill, revision, updatedAt: Date.now(), files, directories: [...dirSet].sort(), totalBytes }, input.skill, revision);
      await this.persistManifest(input.skill, next);
      await this.invalidateRuntime();
      return toSummary(next);
    });
  }

  clear(skill: string): Promise<{ cleared: true }> {
    return this.serial(async () => {
      if (!Check(SkillNameSchema, skill)) throw new Error("invalid_skill");
      const prefix = `${await this.prefix()}/`;
      let cursor: string | undefined;
      do {
        const page = await this.deps.bucket.list({ prefix, cursor, limit: 500 });
        if (page.objects.length) await this.deps.bucket.delete(page.objects.map(o => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      await this.deps.storage.delete([SKILL_STATE_HEAD, SKILL_STATE_RECENT]);
      await this.invalidateRuntime();
      return { cleared: true };
    });
  }
}
