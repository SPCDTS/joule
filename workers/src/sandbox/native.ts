import { type DirectoryBackup, type DirectoryBackupRecord, Files, SandboxFileError, SandboxProtocolError } from "@cloudflare/sandbox";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { FILE_MAX_BYTES } from "../media/model";
import { decodeFileRead, EXEC_MAX_TIMEOUT_MS, isLayerfsWorkspaceRoot, OUT_ROOT, parseCommitFailure, parseLayerfsCliFailure, parseWorkspaceSetupFailure, relativeSandboxPath, SandboxError, sandboxFailure, sandboxPath, SCRATCH_ROOT, SKILL_OUT_ROOT, type CommitFailure, type InlineLayerfsCommit, type LayerfsBranchDiffResult, type LayerfsBranchForkResult, type LayerfsBranchInspectResult, type LayerfsBranchMergeResult, type LayerfsBranchPublishResult, type LayerfsBranchRemoveResult, type LayerfsBranchStatus, type LayerfsCommitInBranchResult, type LayerfsMountConfig, type LayerfsRepairMountHoldersResult, type LayerfsSnapshotReadResult, type LayerfsUnmountResult, type SandboxClient, type SandboxOpTiming } from "./client";
import { ExecLayerfsCommitSchema, LayerfsCommitOutputSchema, MountProfile, OpHelperTimingSchema, SandboxDaemonStatsSchema, SandboxResourceSnapshotSchema } from "./mount-profile";

export type NativeContainer = Pick<Container, "exec">;
export type NativeFiles = Pick<Files, "readFile" | "writeFile" | "stat" | "mkdir" | "remove">;
const SCRATCH_EXCLUDES = [".git/", "node_modules/", ".wrangler/", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".cache/", ".npm/", ".uv-cache/", ".venv/"] as const;
type Dependencies = {
  container(): Promise<NativeContainer>;
  workspaceRoot?(): string;
  mountName?(): string | undefined;
  readOnly?(): boolean;
  scratchBackup?(): Promise<Pick<DirectoryBackup, "backup" | "restore">>;
  dirCache?(): Promise<{ bucket: R2Bucket; prefix: string; backup(): Promise<Pick<DirectoryBackup, "backup" | "restore">> }>;
  files?(container: NativeContainer): NativeFiles;
};
const user = "1000:1000", strict = { additionalProperties: false }, sha = Type.String({ pattern: "^[a-f0-9]{64}$" });
const LAYERFS_COMMIT_TIMEOUT_MS = 60_000;
const SkillOutput = Type.Object({ path: Type.String(), bytes: Type.Integer({ minimum: 0 }), sha256: sha }, strict);
const ScratchFingerprint = Type.Object({ empty: Type.Boolean(), signature: sha, totalBytes: Type.Integer({ minimum: 0 }), fileCount: Type.Integer({ minimum: 0 }), overLimit: Type.Boolean() }, strict);
const Exec = Type.Object({ stdout: Type.String(), stderr: Type.String(), code: Type.Union([Type.Integer(), Type.Null()]), timedOut: Type.Boolean(), aborted: Type.Optional(Type.Boolean()), truncated: Type.Boolean(), oomKilled: Type.Optional(Type.Boolean()), outFiles: Type.Optional(Type.Array(SkillOutput)), outError: Type.Optional(Type.String()), scratch: Type.Optional(ScratchFingerprint), timing: Type.Optional(OpHelperTimingSchema), layerfsCommit: Type.Optional(ExecLayerfsCommitSchema) }, strict);
const AbortExec = Type.Object({ status: Type.Union([Type.Literal("killed"), Type.Literal("exited"), Type.Literal("not_started"), Type.Literal("not_found"), Type.Literal("still_running")]), confirmed: Type.Boolean() }, strict);
const ResolvedPath = Type.String({ pattern: "^/(?:scratch|workspace|workspaces/m/[a-z0-9][a-z0-9._-]{0,63}|out)(?:/|$)" });
const NullableStr = Type.Union([Type.String(), Type.Null()]);
const BranchStatusSchema = Type.Object({
  project: Type.String(),
  branch: Type.String(),
  headCommit: NullableStr,
  baseLayer: Type.Optional(NullableStr),
  branchId: Type.Optional(NullableStr),
  forkedFrom: Type.Optional(NullableStr),
  root: Type.Optional(NullableStr),
  mounted: Type.Boolean(),
  dirty: Type.Boolean(),
  changesCount: Type.Integer({ minimum: 0 }),
  branchMoved: Type.Boolean(),
  mountName: Type.String(),
  state: Type.Optional(NullableStr),
  activity: Type.Optional(NullableStr),
  reason: Type.Optional(NullableStr),
  op: Type.Optional(Type.Union([Type.Object({ name: Type.String(), phase: Type.String(), started_at: NullableStr }, strict), Type.Null()])),
  pendingMerge: Type.Optional(Type.Boolean()),
  writeback: Type.Optional(Type.Boolean()),
  drain: Type.Optional(NullableStr),
  partial: Type.Optional(Type.Boolean()),
  unhealthy: Type.Optional(Type.Boolean()),
  workspaceStatusChecked: Type.Optional(Type.Boolean()),
}, strict);
const BranchUnmountSchema = Type.Object({
  unmounted: Type.Boolean(),
  stillMounted: Type.Optional(Type.Boolean()),
  alreadyMissing: Type.Optional(Type.Boolean()),
  cliCode: Type.Optional(Type.String()),
  cliDetailCode: Type.Optional(Type.String()),
  cliPhase: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  errorClass: Type.Optional(Type.String()),
  detail: Type.Optional(Type.String()),
}, strict);
const BranchInspectSchema = Type.Object({
  exists: Type.Boolean(),
  project: Type.String(),
  branch: Type.String(),
  branchId: Type.Optional(NullableStr),
  headCommit: Type.Optional(NullableStr),
  baseLayer: Type.Optional(NullableStr),
  forkedFrom: Type.Optional(NullableStr),
  root: Type.Optional(NullableStr),
}, strict);
const CommitInBranchSchema = Type.Object({
  project: Type.String(),
  commit: Type.String(),
  branch: Type.String(),
  found: Type.Boolean(),
  isAncestor: Type.Boolean(),
  matchedCommit: Type.Optional(NullableStr),
  cliDetailCode: Type.Optional(NullableStr),
  branchHeadCommit: Type.Optional(NullableStr),
}, strict);
const MountHolderRecordSchema = Type.Object({
  operation: Type.String(),
  kind: Type.Optional(NullableStr),
  scopeKind: Type.Optional(NullableStr),
  scopeId: Type.Optional(NullableStr),
  projectId: Type.Optional(NullableStr),
  project: Type.Optional(NullableStr),
  branch: Type.Optional(NullableStr),
  workspace: Type.Optional(NullableStr),
  sandbox: Type.Optional(NullableStr),
  machine: Type.Optional(NullableStr),
  ownerRuntime: Type.Optional(NullableStr),
  ownerBoot: Type.Optional(NullableStr),
  liveness: Type.Optional(NullableStr),
  status: Type.Optional(NullableStr),
  uncertain: Type.Optional(Type.Boolean()),
  safe: Type.Optional(Type.Boolean()),
  legacy: Type.Optional(Type.Boolean()),
  phase: Type.Optional(NullableStr),
  machineIncarnation: Type.Optional(NullableStr),
  sandboxGeneration: Type.Optional(NullableStr),
  reason: Type.Optional(NullableStr),
}, strict);
const RepairMountHoldersSchema = Type.Object({
  action: Type.Union([Type.Literal("preview"), Type.Literal("settle"), Type.Literal("release")]),
  project: Type.String(),
  branch: NullableStr,
  branchId: Type.Optional(NullableStr),
  total: Type.Optional(Type.Integer({ minimum: 0 })),
  liveCount: Type.Optional(Type.Integer({ minimum: 0 })),
  uncertainCount: Type.Optional(Type.Integer({ minimum: 0 })),
  holders: Type.Array(MountHolderRecordSchema),
  nextCursor: NullableStr,
  applied: Type.Optional(Type.Boolean()),
  operation: Type.Optional(NullableStr),
  status: Type.Optional(NullableStr),
}, strict);
const BranchForkSchema = Type.Object({
  branch: Type.String(),
  branchId: Type.Optional(NullableStr),
  commit: NullableStr,
  base: NullableStr,
  forkedFrom: Type.Optional(NullableStr),
  outcome: Type.Union([Type.Literal("forked"), Type.Literal("exists")]),
}, strict);
const BranchDiffSchema = Type.Object({
  from: NullableStr,
  to: NullableStr,
  fromRoot: Type.Optional(NullableStr),
  toRoot: Type.Optional(NullableStr),
  items: Type.Array(Type.Object({
    path: Type.String({ minLength: 1 }),
    change: Type.String(),
    type: Type.Optional(NullableStr),
    content: Type.Optional(Type.Boolean()),
    metadata: Type.Optional(Type.Boolean()),
    identity: Type.Optional(Type.Boolean()),
    metadata_fields: Type.Optional(Type.Array(Type.String())),
    hunks: Type.Optional(Type.Array(Type.Object({ op: Type.String(), text: Type.String() }))),
    hunks_omitted: Type.Optional(Type.Boolean()),
    no_text: Type.Optional(NullableStr),
  })),
  nextCursor: NullableStr,
}, strict);
const BranchMergeSchema = Type.Union([
  Type.Object({
    status: Type.Union([Type.Literal("merged"), Type.Literal("fast_forward"), Type.Literal("unchanged")]),
    branch: Type.String(),
    commit: NullableStr,
    parent: Type.Optional(NullableStr),
    secondParent: Type.Optional(NullableStr),
    mergeBase: Type.Optional(NullableStr),
    overwritten: Type.Array(Type.String()),
    overwrittenCount: Type.Integer({ minimum: 0 }),
  }, strict),
  Type.Object({
    status: Type.Literal("conflict"),
    branch: Type.String(),
    mergeBase: Type.Optional(NullableStr),
    paths: Type.Array(Type.String()),
    total: Type.Integer({ minimum: 0 }),
    conflicts: Type.Array(Type.Unknown()),
    truncated: Type.Optional(Type.Boolean()),
  }, strict),
]);
const BranchPublishSchema = Type.Object({
  branch: Type.String(),
  commit: NullableStr,
  previous: NullableStr,
  outcome: Type.Union([Type.Literal("published"), Type.Literal("unchanged")]),
}, strict);
const BranchRemoveSchema = Type.Object({
  removed: Type.Boolean(),
  branch: Type.String(),
  alreadyMissing: Type.Optional(Type.Boolean()),
}, strict);
const SnapshotEntrySchema = Type.Union([
  Type.String(),
  Type.Object({
    name: Type.Optional(Type.String()),
    path: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    type: Type.Optional(Type.String()),
    size: Type.Optional(Type.Integer({ minimum: 0 })),
    mode: Type.Optional(Type.Integer({ minimum: 0 })),
  }, { additionalProperties: true }),
]);
const SnapshotReadSchema = Type.Union([
  Type.Object({ kind: Type.Literal("file"), path: Type.String(), text: Type.Optional(Type.String()), binary: Type.Optional(Type.Boolean()), size: Type.Optional(Type.Integer({ minimum: 0 })), nextLine: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])) }, strict),
  Type.Object({ kind: Type.Literal("list"), path: Type.String(), entries: Type.Array(SnapshotEntrySchema), nextCursor: NullableStr }, strict),
  Type.Object({ kind: Type.Literal("stat"), path: Type.String(), type: Type.Optional(Type.String()), size: Type.Optional(Type.Integer({ minimum: 0 })), mode: Type.Optional(Type.Integer({ minimum: 0 })) }, strict),
]);
const ResolvedTimed = Type.Union([
  ResolvedPath,
  Type.Object({ path: ResolvedPath, timing: Type.Optional(OpHelperTimingSchema) }, strict),
]);
const SkillExec = Type.Object({ stdout: Type.String(), stderr: Type.String(), code: Type.Union([Type.Integer(), Type.Null()]), timedOut: Type.Boolean(), truncated: Type.Boolean(), oomKilled: Type.Optional(Type.Boolean()), outputs: Type.Array(SkillOutput) }, strict);
const SkillDirPackage = Type.Object({ files: Type.Array(Type.Object({ path: Type.String({ minLength: 1 }), bytes: Type.Integer({ minimum: 0 }), sha256: sha, text: Type.String() }, strict)), packageHash: sha }, strict);
const BackupRecordSchema = Type.Object({ id: Type.String({ minLength: 1 }), dir: Type.String({ minLength: 1 }), size: Type.Integer({ minimum: 0 }), name: Type.Optional(Type.String()), sha256: sha, format: Type.Literal("tar+zstd/1") }, { additionalProperties: true });
const Ready = Type.Object({ ready: Type.Literal(true) }, strict), Cleared = Type.Object({ cleared: Type.Literal(true) }, strict);
const Failure = Type.Object({ error: Type.String(), issues: Type.Optional(Type.Unknown()) }, strict), Restored = Type.Object({ restored: Type.Literal(true) }, strict);
const SandboxStatsOutputSchema = Type.Object({
  stats: Type.Optional(SandboxDaemonStatsSchema),
  resources: Type.Optional(SandboxResourceSnapshotSchema),
}, strict);
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }), encoder = new TextEncoder();
type HelperClocks = { containerMs: number; execRequestMs: number; roundTripMs: number };
const roundMs = (n: number) => Math.max(0, Math.round(n * 100) / 100);
const sumOpt = (a?: number, b?: number) => a === undefined && b === undefined ? undefined : roundMs((a ?? 0) + (b ?? 0));
function mergeOpTiming(a: SandboxOpTiming, b: SandboxOpTiming): SandboxOpTiming {
  const resources = b.resources ?? a.resources;
  return {
    ...(sumOpt(a.containerMs, b.containerMs) !== undefined ? { containerMs: sumOpt(a.containerMs, b.containerMs) } : {}),
    ...(sumOpt(a.execRequestMs, b.execRequestMs) !== undefined ? { execRequestMs: sumOpt(a.execRequestMs, b.execRequestMs) } : {}),
    ...(sumOpt(a.ipcMs, b.ipcMs) !== undefined ? { ipcMs: sumOpt(a.ipcMs, b.ipcMs) } : {}),
    ...(sumOpt(a.startupMs, b.startupMs) !== undefined ? { startupMs: sumOpt(a.startupMs, b.startupMs) } : {}),
    ...(sumOpt(a.helperMs, b.helperMs) !== undefined ? { helperMs: sumOpt(a.helperMs, b.helperMs) } : {}),
    ...(sumOpt(a.commandMs, b.commandMs) !== undefined ? { commandMs: sumOpt(a.commandMs, b.commandMs) } : {}),
    ...(sumOpt(a.resolveMs, b.resolveMs) !== undefined ? { resolveMs: sumOpt(a.resolveMs, b.resolveMs) } : {}),
    ...(sumOpt(a.ioMs, b.ioMs) !== undefined ? { ioMs: sumOpt(a.ioMs, b.ioMs) } : {}),
    ...(resources ? { resources } : {}),
  };
}
function computeIpcMs(clocks: HelperClocks, helperMs: number, startupMs?: number): number {
  return roundMs(clocks.roundTripMs - clocks.containerMs - helperMs - (startupMs ?? 0));
}

export function nativeSandboxClient(deps: Dependencies): SandboxClient {
  function failure(error: unknown): never {
    if (error instanceof SandboxError) throw error;
    const code = sandboxFailure(error);
    if (code !== "sandbox_error") throw new SandboxError(code);
    if (SandboxFileError.is(error)) {
      const codes: Record<string, string> = { ENOENT: "not_found", EISDIR: "is_directory", ENOTDIR: "not_a_directory", EACCES: "permission_denied", EPERM: "permission_denied", ELOOP: "path_denied" };
      throw new SandboxError(codes[error.code] ?? "sandbox_error");
    }
    if (SandboxProtocolError.is(error)) throw new SandboxError("sandbox_unavailable");
    throw new SandboxError("sandbox_unavailable");
  }
  const boundary = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (e) { return failure(e); } };
  const resolveRoot = () => deps.workspaceRoot ? deps.workspaceRoot() : SCRATCH_ROOT;
  const resolveMountName = () => deps.mountName?.() ?? "ws";
  const isReadOnly = () => Boolean(deps.readOnly?.());
  const targetPath = (path: string) => { const root = resolveRoot(); return sandboxPath(path, root, [root, OUT_ROOT]); };
  const files = async (): Promise<NativeFiles> => { const c = await deps.container(); return deps.files ? deps.files(c) : new Files(c); };
  const helper = <S extends TSchema>(action: string, input: object, schema: S, timeoutMs = EXEC_MAX_TIMEOUT_MS, helperUser = "0:0", clocks?: HelperClocks, abortSignal?: AbortSignal): Promise<Static<S>> => boundary(async () => {
    if (abortSignal?.aborted) throw new SandboxError("sandbox_unavailable");
    const startedAt = Date.now(), begin = clocks ? startedAt : 0;
    const container = await deps.container();
    if (abortSignal?.aborted) throw new SandboxError("sandbox_unavailable");
    const requested = clocks ? Date.now() : 0;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error("timeout")), timeoutMs + (action === "layerfsUnmount" || action === "layerfsRepairMountHolders" ? 0 : 3000));
    const onCallerAbort = () => timeoutController.abort(abortSignal?.reason);
    abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
    let execReturned = 0;
    let output;
    try {
      const env: Record<string, string> = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        SANDBOX_WORKSPACE_ROOT: resolveRoot(),
        LAYERFS_MOUNT_NAME: resolveMountName(),
        ...(isReadOnly() ? { LAYERFS_READ_ONLY: "1" } : {}),
      };
      const proc = await container.exec(["/usr/local/bin/node", "/opt/sandbox/runtime.mjs", action], {
        user: helperUser, cwd: "/", env, signal: timeoutController.signal,
        stdin: new Blob([JSON.stringify(input)]).stream(), stdout: "pipe", stderr: "pipe",
      });
      execReturned = clocks ? Date.now() : 0;
      output = abortSignal
        ? await new Promise<Awaited<ReturnType<typeof proc.output>>>((resolve, reject) => {
            if (abortSignal.aborted) { reject(new SandboxError("sandbox_unavailable")); return; }
            const onAbort = () => reject(new SandboxError("sandbox_unavailable"));
            abortSignal.addEventListener("abort", onAbort, { once: true });
            proc.output().then(
              v => { abortSignal.removeEventListener("abort", onAbort); resolve(v); },
              e => { abortSignal.removeEventListener("abort", onAbort); reject(e); },
            );
          })
        : await proc.output();
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onCallerAbort);
    }
    if (clocks) {
      clocks.containerMs = Math.max(0, requested - begin);
      clocks.execRequestMs = Math.max(0, execReturned - requested);
      clocks.roundTripMs = Math.max(0, Date.now() - begin);
    }
    const safeExitCode = Number.isInteger(output.exitCode) && output.exitCode >= 0 && output.exitCode <= 255 ? output.exitCode : undefined;
    const helperMs = () => Math.min(3_600_000, Math.max(0, Date.now() - startedAt));
    let value: unknown;
    try { value = JSON.parse(decoder.decode(output.stdout)); } catch {
      if (action === "layerfsCommit") {
        throw new SandboxError("operation_unknown", {
          stage: "commit_parse",
          errorClass: output.stdout.byteLength > 0 ? "invalid_json" : (safeExitCode !== undefined && safeExitCode > 0 ? "nonzero_exit" : "container_unavailable"),
          ...(safeExitCode !== undefined ? { exitCode: safeExitCode } : {}),
          ms: helperMs(),
        } satisfies CommitFailure);
      }
      throw new SandboxError("sandbox_unavailable");
    }
    if (Check(Failure, value)) {
      const code = sandboxFailure(new Error(value.error));
      const issues = code === "workspace_setup_failed"
        ? parseWorkspaceSetupFailure(value.issues)
        : (code === "persistence_failed" || code === "operation_unknown" || code === "workspace_quota")
          ? (parseCommitFailure(value.issues) ?? parseLayerfsCliFailure(value.issues))
          : (code === "workspace_conflict" || code === "not_found" || code === "permission_denied")
            ? parseLayerfsCliFailure(value.issues)
            : undefined;
      throw new SandboxError(code, issues);
    }
    if (output.exitCode !== 0 || !Check(schema, value)) {
      if (action === "layerfsCommit") {
        throw new SandboxError("operation_unknown", {
          stage: "commit_parse",
          errorClass: output.exitCode !== 0 ? "nonzero_exit" : "invalid_json",
          ...(safeExitCode !== undefined ? { exitCode: safeExitCode } : {}),
          ms: helperMs(),
        } satisfies CommitFailure);
      }
      throw new SandboxError("sandbox_unavailable");
    }
    return value;
  });
  const workspaceHelperUser = () => isLayerfsWorkspaceRoot(resolveRoot()) ? user : "0:0";
  const resolve = async (path: string, timing?: boolean): Promise<{ path: string; timing?: SandboxOpTiming }> => {
    if (!timing) {
      return { path: await helper("resolve", { path: targetPath(path) }, ResolvedPath, EXEC_MAX_TIMEOUT_MS, workspaceHelperUser()) };
    }
    const clocks: HelperClocks = { containerMs: 0, execRequestMs: 0, roundTripMs: 0 };
    const out = await helper("resolve", { path: targetPath(path), timing: true }, ResolvedTimed, EXEC_MAX_TIMEOUT_MS, workspaceHelperUser(), clocks);
    if (typeof out === "string") return { path: out };
    const helperMs = out.timing?.helperMs ?? 0;
    return {
      path: out.path,
      timing: {
        containerMs: clocks.containerMs,
        execRequestMs: clocks.execRequestMs,
        ...(out.timing ? { ipcMs: computeIpcMs(clocks, helperMs, out.timing.startupMs) } : {}),
        ...(out.timing?.startupMs !== undefined ? { startupMs: out.timing.startupMs } : {}),
        ...(out.timing ? { helperMs } : {}),
        resolveMs: clocks.roundTripMs,
      },
    };
  };
  async function bytesAt(absolute: string): Promise<Uint8Array> {
    const fs = await files(), stat = await fs.stat(absolute, { user });
    if (stat.type === "directory") throw new SandboxError("is_directory");
    if (stat.type !== "file") throw new SandboxError("binary_file");
    if (stat.size > BigInt(FILE_MAX_BYTES)) throw new SandboxError("too_large");
    const result = new Uint8Array(await (await fs.readFile(absolute, { user })).arrayBuffer());
    if (result.byteLength > FILE_MAX_BYTES) throw new SandboxError("too_large");
    return result;
  }
  const readResolvedBytes = async (path: string, onTiming?: (t: SandboxOpTiming) => void) => {
    const resolved = await resolve(path, Boolean(onTiming));
    const ioStart = onTiming ? Date.now() : 0;
    const data = await bytesAt(resolved.path);
    if (onTiming) {
      onTiming({ ...(resolved.timing ?? {}), ioMs: Math.max(0, Date.now() - ioStart) });
    }
    return { path: resolved.path, data };
  };
  const bytes = async (path: string, onTiming?: (t: SandboxOpTiming) => void) => (await readResolvedBytes(path, onTiming)).data;
  async function writeAt(absolute: string, content: string | Uint8Array, resolveTiming?: SandboxOpTiming, onTiming?: (t: SandboxOpTiming) => void) {
    const size = typeof content === "string" ? encoder.encode(content).byteLength : content.byteLength;
    if (size > FILE_MAX_BYTES) throw new SandboxError("too_large");
    const ioStart = onTiming ? Date.now() : 0;
    const fs = await files();
    await fs.mkdir(absolute.slice(0, absolute.lastIndexOf("/")), { recursive: true, user });
    await fs.writeFile(absolute, content, { user });
    if (onTiming) {
      onTiming({ ...(resolveTiming ?? {}), ioMs: Math.max(0, Date.now() - ioStart) });
    }
    return { bytes: size };
  }
  async function write(path: string, content: string | Uint8Array, onTiming?: (t: SandboxOpTiming) => void) {
    const size = typeof content === "string" ? encoder.encode(content).byteLength : content.byteLength;
    if (size > FILE_MAX_BYTES) throw new SandboxError("too_large");
    const resolved = await resolve(path, Boolean(onTiming));
    return writeAt(resolved.path, content, resolved.timing, onTiming);
  }
  return {
    readBlob: path => boundary(() => bytes(path)),
    readSkillDir: dirPath => helper("readSkillDir", { path: targetPath(dirPath) }, SkillDirPackage, EXEC_MAX_TIMEOUT_MS, workspaceHelperUser()),
    readSkillStateBlob: relPath => boundary(async () => bytesAt(await helper("resolve", { path: relativeSandboxPath(relPath), scope: "skill-state" }, Type.String({ pattern: "^/opt/skill-state/.+" })))),
    ...(deps.scratchBackup ? { backupScratch: async () => (await deps.scratchBackup!()).backup({ dir: SCRATCH_ROOT, exclude: SCRATCH_EXCLUDES, gitignore: true }), restoreScratch: async (r: DirectoryBackupRecord) => (await deps.scratchBackup!()).restore(r, { dir: SCRATCH_ROOT }) } : {}),
    scratchFingerprint: () => helper("scratchFingerprint", {}, ScratchFingerprint),
    readOutBlob: path => boundary(() => { const n = sandboxPath(path.startsWith("/") ? path : `${OUT_ROOT}/${path}`, OUT_ROOT, [OUT_ROOT]); return bytes(n); }),
    clearOut: async () => { await helper("clearOut", {}, Cleared); },
    layerfsRefreshStoreCredentials: async config => {
      try {
        await helper("layerfsRefreshStoreCredentials", config, Type.Object({ refreshed: Type.Literal(true) }, strict), 35_000);
        return;
      } catch (error) {
        if (sandboxFailure(error) !== "invalid_request") throw new SandboxError(sandboxFailure(error));
      }
      try {
        const container = await deps.container();
        const signal = AbortSignal.timeout(35_000);
        const run = async (args: string[], stdin?: string) => {
          const proc = await container.exec(["/usr/local/bin/layerfs", ...args, "--json"], {
            user, cwd: "/var/lib/layerfs", signal,
            env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/sandbox", USER: "sandbox", LAYERFS_ROOT: "/var/lib/layerfs", LAYERFS_CALLER: "agent", LAYERFS_AUTHOR: "agent" },
            ...(stdin ? { stdin: new Blob([stdin]).stream() } : {}), stdout: "pipe", stderr: "pipe",
          });
          const { exitCode, stdout, stderr } = await proc.output();
          if (exitCode !== 0) {
            if (args[0] === "home" && JSON.parse(decoder.decode(stderr) || decoder.decode(stdout)).code === "Exists") return;
            throw new SandboxError("persistence_failed");
          }
          if (args[1] === "connect") return JSON.parse(decoder.decode(stdout));
        };
        const { storeBaseUrl, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey } = config;
        const url = `cloudflare+${storeBaseUrl}/stores/${storeKey}?r2=${encodeURIComponent(r2Endpoint)}&bucket=${encodeURIComponent(r2Bucket)}&prefix=${encodeURIComponent(r2Prefix)}`;
        await run(["home", "init"]);
        const connected = await run(["store", "connect", "ws", url, "--user", r2AccessKey, "--password-stdin"], `${storeToken}\n${r2SecretKey}\n`);
        if (connected?.ok !== true) throw new SandboxError("persistence_failed");
        if (connected.outcome !== "updated") await run(["store", "attach", "ws", "--machine", "linux-host"]);
      } catch {
        throw new SandboxError("persistence_failed");
      }
    },
    layerfsMount: async (config: LayerfsMountConfig, options?: { signal?: AbortSignal }) => {
      const mountConfig: LayerfsMountConfig = {
        mountName: config.mountName ?? resolveMountName(),
        mountPath: config.mountPath ?? resolveRoot(),
        ...(config.readOnly !== undefined ? { readOnly: config.readOnly } : isReadOnly() ? { readOnly: true } : {}),
        ...config,
      };
      const clocks = mountConfig.timing ? { containerMs: 0, execRequestMs: 0, roundTripMs: 0 } : undefined;
      const result = await helper("layerfsMount", mountConfig, MountProfile, 65_000, "0:0", clocks, options?.signal);
      return clocks && result.timing
        ? {
            ...result,
            timing: {
              ...result.timing,
              containerMs: clocks.containerMs,
              execRequestMs: clocks.execRequestMs,
              ipcMs: computeIpcMs(clocks, result.timing.ms, result.timing.startupMs),
            },
          }
        : result;
    },
    layerfsCommit: async (message: string, options?: { timing?: boolean; mountName?: string; readOnly?: boolean }) => {
      if (isReadOnly() || options?.readOnly) {
        return { status: "skipped", committed: false, commit: null };
      }
      const commitStarted = Date.now();
      const clocks = options?.timing ? { containerMs: 0, execRequestMs: 0, roundTripMs: 0 } : undefined;
      const mountName = options?.mountName ?? resolveMountName();
      let raw: Static<typeof LayerfsCommitOutputSchema>;
      try {
        raw = await helper("layerfsCommit", { message, mountName, ...(options?.timing ? { timing: true } : {}) }, LayerfsCommitOutputSchema, LAYERFS_COMMIT_TIMEOUT_MS, "0:0", clocks);
      } catch (error) {
        if (error instanceof SandboxError && error.issues === undefined && error.message === "sandbox_unavailable") {
          throw new SandboxError("operation_unknown", {
            stage: "persist_unknown",
            errorClass: "container_unavailable",
            ms: Math.min(3_600_000, Math.max(0, Date.now() - commitStarted)),
          } satisfies CommitFailure);
        }
        throw error;
      }
      const status = raw.status ?? (raw.committed === false ? "unchanged" : "unknown");
      const timing = clocks && raw.timing
        ? {
            ...raw.timing,
            containerMs: clocks.containerMs,
            execRequestMs: clocks.execRequestMs,
            ipcMs: computeIpcMs(clocks, raw.timing.helperMs, raw.timing.startupMs),
          }
        : undefined;
      return {
        status,
        committed: status === "committed",
        commit: raw.commit,
        ...(timing ? { timing } : {}),
      };
    },
    layerfsUnmount: async (options): Promise<LayerfsUnmountResult> =>
      await helper(
        "layerfsUnmount",
        {
          mountName: options?.mountName ?? resolveMountName(),
          mountPath: options?.mountPath ?? resolveRoot(),
          discard: options?.discard ?? isReadOnly(),
          timeoutMs: Math.max(1, (options?.timeoutMs ?? 23_000) - 1_000),
        },
        BranchUnmountSchema,
        options?.timeoutMs ?? 24_000, "0:0", undefined, options?.signal,
      ) as LayerfsUnmountResult,
    layerfsBranchStatus: (options): Promise<LayerfsBranchStatus> =>
      helper(
        "layerfsBranchStatus",
        {
          ...(options.project ? { project: options.project } : {}),
          branch: options.branch,
          mountName: options.mountName ?? resolveMountName(),
          mountPath: options.mountPath ?? resolveRoot(),
          ...(options.skipWorkspaceStatus ? { skipWorkspaceStatus: true } : {}),
        },
        BranchStatusSchema,
        35_000,
      ),
    layerfsBranchInspect: (options): Promise<LayerfsBranchInspectResult> =>
      helper("layerfsBranchInspect", options, BranchInspectSchema, 35_000) as Promise<LayerfsBranchInspectResult>,
    layerfsCommitInBranch: (options): Promise<LayerfsCommitInBranchResult> =>
      helper("layerfsCommitInBranch", options, CommitInBranchSchema, 35_000) as Promise<LayerfsCommitInBranchResult>,
    layerfsBranchFork: (options): Promise<LayerfsBranchForkResult> =>
      helper("layerfsBranchFork", options, BranchForkSchema, 35_000),
    layerfsBranchDiff: (options): Promise<LayerfsBranchDiffResult> =>
      helper("layerfsBranchDiff", options, BranchDiffSchema, 35_000) as Promise<LayerfsBranchDiffResult>,
    layerfsBranchMerge: (options): Promise<LayerfsBranchMergeResult> =>
      helper("layerfsBranchMerge", options, BranchMergeSchema, LAYERFS_COMMIT_TIMEOUT_MS + 5_000) as Promise<LayerfsBranchMergeResult>,
    layerfsBranchPublish: (options): Promise<LayerfsBranchPublishResult> =>
      helper("layerfsBranchPublish", options, BranchPublishSchema, LAYERFS_COMMIT_TIMEOUT_MS + 5_000),
    layerfsBranchRemove: (options): Promise<LayerfsBranchRemoveResult> =>
      helper("layerfsBranchRemove", options, BranchRemoveSchema, 35_000),
    layerfsRepairMountHolders: ({ signal, timeoutMs = 25_000, ...options }): Promise<LayerfsRepairMountHoldersResult> =>
      helper("layerfsRepairMountHolders", { ...options, timeoutMs: Math.max(1, timeoutMs - 500) }, RepairMountHoldersSchema, timeoutMs, "0:0", undefined, signal) as Promise<LayerfsRepairMountHoldersResult>,
    layerfsRemount: (config: LayerfsMountConfig) =>
      helper("layerfsRemount", { mountName: config.mountName ?? resolveMountName(), mountPath: config.mountPath ?? resolveRoot(), ...config }, MountProfile, 65_000),
    layerfsSnapshotRead: (options): Promise<LayerfsSnapshotReadResult> =>
      helper("layerfsSnapshotRead", options, SnapshotReadSchema, 35_000),
    ...(deps.dirCache ? {
      restoreCachedDir: async (cacheKey: string, targetDir: string) => {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cacheKey) || !targetDir.startsWith("/opt/") || targetDir.includes("..") || targetDir.includes("\0")) return false;
        try {
          const cache = await deps.dirCache!(), object = await cache.bucket.get(`${cache.prefix}${cacheKey}.json`);
          if (!object) return false;
          const record: unknown = await object.json();
          if (!Check(BackupRecordSchema, record)) return false;
          await (await cache.backup()).restore(record, { dir: targetDir });
          return true;
        } catch { return false; }
      },
      saveCachedDir: async (cacheKey: string, sourceDir: string) => {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cacheKey) || !sourceDir.startsWith("/opt/") || sourceDir.includes("..") || sourceDir.includes("\0")) return;
        const cache = await deps.dirCache!(), record = await (await cache.backup()).backup({ dir: sourceDir });
        await cache.bucket.put(`${cache.prefix}${cacheKey}.json`, JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
      },
    } : {}),
    exec: async (command, options) => {
      if (!Number.isFinite(options.timeoutMs)) return Promise.reject(new SandboxError("invalid_request"));
      if (options.operationId !== undefined && (!options.operationId || options.operationId.length > 240)) return Promise.reject(new SandboxError("invalid_request"));
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(options.timeoutMs)));
      const commitMessage = isLayerfsWorkspaceRoot(resolveRoot()) && !isReadOnly() && typeof options.layerfsCommitMessage === "string" && options.layerfsCommitMessage.trim()
        ? options.layerfsCommitMessage
        : undefined;
      const wantTiming = Boolean(options.timing || options.onTiming);
      const clocks = wantTiming ? { containerMs: 0, execRequestMs: 0, roundTripMs: 0 } : undefined;
      const raw = await helper(
        "exec",
        {
          command,
          cwd: targetPath(options.cwd ?? resolveRoot()),
          timeoutMs,
          ...(options.operationId ? { operationId: options.operationId } : {}),
          ...(wantTiming ? { timing: true } : {}),
          ...(commitMessage ? { commitMessage } : {}),
        },
        Exec,
        timeoutMs + (commitMessage ? LAYERFS_COMMIT_TIMEOUT_MS : 0),
        workspaceHelperUser(),
        clocks,
        options.signal,
      );
      const { timing: helperTiming, layerfsCommit: inlineCommit, ...clean } = raw;
      const execHelperMs = helperTiming?.helperMs ?? 0;
      const commitHelperMs = inlineCommit?.timing?.helperMs ?? 0;
      if (clocks && options.onTiming) {
        options.onTiming({
          containerMs: clocks.containerMs,
          execRequestMs: clocks.execRequestMs,
          ...(helperTiming ? {
            ipcMs: computeIpcMs(clocks, execHelperMs + commitHelperMs, helperTiming.startupMs),
            ...(helperTiming.startupMs !== undefined ? { startupMs: helperTiming.startupMs } : {}),
            helperMs: helperTiming.helperMs,
            ...(helperTiming.commandMs !== undefined ? { commandMs: helperTiming.commandMs } : {}),
            ...(helperTiming.resources ? { resources: helperTiming.resources } : {}),
          } : {}),
        });
      }
      if (inlineCommit && options.onLayerfsCommit) {
        let reportedCommit: InlineLayerfsCommit;
        if ("error" in inlineCommit) {
          const issues = parseCommitFailure(inlineCommit.issues);
          reportedCommit = {
            kind: "error",
            status: inlineCommit.status,
            error: inlineCommit.error,
            ...(issues ? { issues } : {}),
            ...(inlineCommit.timing ? { timing: inlineCommit.timing } : {}),
          };
        } else {
          reportedCommit = {
            kind: "ok",
            status: inlineCommit.status,
            committed: inlineCommit.committed,
            commit: inlineCommit.commit,
            ...(inlineCommit.timing ? { timing: inlineCommit.timing } : {}),
          };
        }
        options.onLayerfsCommit(reportedCommit);
      }
      return clean;
    },
    abortExec: ({ operationId, graceMs, killWaitMs }) => {
      if (!operationId || operationId.length > 240) return Promise.reject(new SandboxError("invalid_request"));
      const totalTimeout = Math.min(EXEC_MAX_TIMEOUT_MS, (graceMs ?? 250) + (killWaitMs ?? 500) + 5_000);
      return helper(
        "abortExec",
        { operationId, ...(graceMs !== undefined ? { graceMs } : {}), ...(killWaitMs !== undefined ? { killWaitMs } : {}) },
        AbortExec,
        totalTimeout,
        "0:0",
      );
    },
    readFile: (path, options = {}) => boundary(async () => {
      const content = await bytes(path, options.timing || options.onTiming ? options.onTiming : undefined);
      return decodeFileRead(content, options);
    }),
    writeFile: (path, text, options) => boundary(async () => {
      if (isReadOnly()) throw new SandboxError("readonly_workspace");
      return write(path, text, options?.timing || options?.onTiming ? options?.onTiming : undefined);
    }),
    editFile: (path, edits, options) => boundary(async () => {
      if (isReadOnly()) throw new SandboxError("readonly_workspace");
      if (!edits.length || edits.some(e => !e.oldText)) throw new SandboxError("invalid_request");
      let readTiming: SandboxOpTiming = {};
      const original = await readResolvedBytes(path, options?.timing || options?.onTiming ? t => { readTiming = t; } : undefined);
      if (original.data.includes(0)) throw new SandboxError("binary_file");
      const content = decoder.decode(original.data);
      const spans = edits.map(({ oldText, newText }) => {
        const at = content.indexOf(oldText);
        if (at < 0) throw new SandboxError("edit_not_found");
        if (content.indexOf(oldText, at + 1) >= 0) throw new SandboxError("edit_ambiguous");
        return { at, end: at + oldText.length, newText };
      }).sort((a, b) => a.at - b.at);
      if (spans.some((s, i) => i > 0 && s.at < spans[i - 1]!.end)) throw new SandboxError("edit_overlap");
      let result = "", cursor = 0;
      for (const s of spans) { result += content.slice(cursor, s.at) + s.newText; cursor = s.end; }
      let writeTiming: SandboxOpTiming = {};
      await writeAt(original.path, result + content.slice(cursor), undefined, options?.timing || options?.onTiming ? t => { writeTiming = t; } : undefined);
      if (options?.onTiming) options.onTiming(mergeOpTiming(readTiming, writeTiming));
      return { replaced: spans.length };
    }),
    materializeSkill: async input => { await helper("materializeSkill", input, Ready, 95_000); },
    execSkillBash: input => {
      if (!Number.isFinite(input.timeoutMs)) return Promise.reject(new SandboxError("invalid_request"));
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(input.timeoutMs)));
      return helper("execSkillBash", { ...input, timeoutMs }, SkillExec, timeoutMs);
    },
    skillStateSnapshot: () => helper("skillStateSnapshot", {}, Type.Object({ files: Type.Array(Type.Object({ path: Type.String(), sha256: sha, bytes: Type.Integer({ minimum: 0, maximum: FILE_MAX_BYTES }), mode: Type.Integer({ minimum: 0, maximum: 511 }), mime: Type.Optional(Type.String()) }, strict)), directories: Type.Array(Type.String()), totalBytes: Type.Integer({ minimum: 0 }) }, strict)),
    skillStateRestore: (snapshot, readBlob) => boundary(async () => {
      const stage = "/tmp/sandbox-import-" + crypto.randomUUID(), fs = await files();
      await fs.mkdir(stage, { user });
      try {
        for (const file of snapshot.files) {
          const target = `${stage}/${relativeSandboxPath(file.path)}`;
          await fs.mkdir(target.slice(0, target.lastIndexOf("/")), { recursive: true, user });
          await fs.writeFile(target, await readBlob(file), { user });
        }
        await helper("skillStateRestore", { stage, snapshot }, Restored);
      } finally { await fs.remove(stage, { recursive: true, force: true, user }); }
    }),
    readSkillOutBlob: path => boundary(async () => bytesAt(await helper("resolve", { path: relativeSandboxPath(path.startsWith(`${SKILL_OUT_ROOT}/`) ? path.slice(SKILL_OUT_ROOT.length + 1) : path), scope: "skill-out" }, Type.String({ pattern: "^/opt/skill-out/.+" })))),
    clearSkillOut: async () => { await helper("clearSkillOut", {}, Cleared); },
    sandboxStats: async options => {
      try {
        return await helper("sandboxStats", {}, SandboxStatsOutputSchema, options?.timeoutMs ?? 5_000);
      } catch {
        return null;
      }
    },
  };
}
