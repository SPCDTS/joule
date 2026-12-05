import type { SandboxDO, SandboxStatus } from "../sandbox/do";
import { persistentFileKey } from "./object-files";
import type { ScratchStatus } from "./workspace";

type WorkspaceAdminSandbox = Pick<SandboxDO, "status" | "scratchStatus" | "listObjects" | "readObject" | "deleteObject" | "resetRuntime">;

export type WorkspaceSummary = {
  container: SandboxStatus;
  scratch: ScratchStatus;
  objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean };
};

type WorkspaceAdminDeps = {
  sandbox(): WorkspaceAdminSandbox | Promise<WorkspaceAdminSandbox>;
};

export function createWorkspaceAdminApi(deps: WorkspaceAdminDeps) {
  return {
    async summary(): Promise<WorkspaceSummary> {
      const sandbox = await deps.sandbox();
      return {
        container: await sandbox.status(),
        scratch: await sandbox.scratchStatus(),
        objects: await sandbox.listObjects("", 500),
      };
    },
    async download(input: { key: string }): Promise<{ bytes: Uint8Array; name: string }> {
      const key = persistentFileKey(input.key);
      const bytes = await (await deps.sandbox()).readObject(key);
      return { bytes, name: key.split("/").at(-1) ?? "file" };
    },
    async remove(input: { key: string }): Promise<{ deleted: true; key: string }> {
      const key = persistentFileKey(input.key);
      await (await deps.sandbox()).deleteObject(key);
      return { deleted: true, key };
    },
    async resetRuntime(): Promise<{ reset: boolean }> {
      return (await deps.sandbox()).resetRuntime();
    },
  };
}

export type WorkspaceAdminApi = ReturnType<typeof createWorkspaceAdminApi>;
