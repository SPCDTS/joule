import type { SandboxDO, SandboxStatus } from "../sandbox/do";
import { persistentFileKey } from "./object-files";
import type { ScratchStatus } from "./workspace";

export type WorkspaceAdminSandbox = Pick<SandboxDO, "status" | "scratchStatus" | "listObjects" | "readObject" | "deleteObject" | "resetRuntime">;

export type WorkspaceSummary = {
  container: SandboxStatus;
  scratch: ScratchStatus;
  objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean };
};

export type WorkspaceAdminDeps = {
  authorize(operation: "read" | "write" | "reset"): Promise<void>;
  sandbox(): WorkspaceAdminSandbox | Promise<WorkspaceAdminSandbox>;
};

export function createWorkspaceAdminApi(deps: WorkspaceAdminDeps) {
  return {
    async summary(): Promise<WorkspaceSummary> {
      await deps.authorize("read");
      const sandbox = await deps.sandbox();
      return {
        container: await sandbox.status(),
        scratch: await sandbox.scratchStatus(),
        objects: await sandbox.listObjects("", 500),
      };
    },
    async download(input: { key: string }): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
      await deps.authorize("read");
      const key = persistentFileKey(input.key);
      const bytes = await (await deps.sandbox()).readObject(key);
      return { bytes, mime: "application/octet-stream", name: key.split("/").at(-1) ?? "file" };
    },
    async remove(input: { key: string }): Promise<{ deleted: true; key: string }> {
      await deps.authorize("write");
      const key = persistentFileKey(input.key);
      await (await deps.sandbox()).deleteObject(key);
      return { deleted: true, key };
    },
    async resetRuntime(): Promise<{ reset: boolean }> {
      await deps.authorize("reset");
      return (await deps.sandbox()).resetRuntime();
    },
  };
}

export type WorkspaceAdminApi = ReturnType<typeof createWorkspaceAdminApi>;
