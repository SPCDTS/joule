import { Buffer } from "node:buffer";
import { FILE_MAX_BYTES, imageMime } from "../src/media/model";
import { decodeFileRead } from "../src/sandbox/read";
import type { WorkspaceOperation, WorkspaceOperationResult, WorkspaceRunResult } from "../src/sandbox/workspace";

async function execute(bridge: Fetcher, operation: WorkspaceOperation) {
  const response = await bridge.fetch("https://harbor/operation", {
    method: "POST",
    body: JSON.stringify(operation.kind === "writeBytes"
      ? { ...operation, data: Buffer.from(operation.data).toString("base64") }
      : operation),
  });
  if (!response.ok) throw Error("sandbox_unavailable");
  const data = await response.json<{ result?: WorkspaceOperationResult | string; error?: string }>();
  if (data.error) throw Error(data.error);
  if (data.result == null) throw Error("sandbox_unavailable");
  return data.result;
}

/** 默认工作区的工具读取、Code Mode 文件环境和附件导出使用同一份容器文件。 */
export async function harborBlob(bridge: Fetcher, path: string, maxBytes = FILE_MAX_BYTES) {
  const result = await execute(bridge, { kind: "read", path });
  if (typeof result !== "string") throw Error("sandbox_unavailable");
  const bytes = Buffer.from(result, "base64");
  if (bytes.byteLength > maxBytes) throw Error("file_too_large");
  return { bytes: new Uint8Array(bytes), mime: imageMime(bytes) ?? "application/octet-stream", name: path.split("/").at(-1)! };
}

export async function harborOperation(bridge: Fetcher, operation: WorkspaceOperation): Promise<WorkspaceRunResult> {
  const result = operation.kind === "read" ? decodeFileRead((await harborBlob(bridge, operation.path)).bytes, operation)
    : await execute(bridge, operation);
  if (typeof result === "string") throw Error("sandbox_unavailable");
  return { status: "committed", persistence: "committed", revision: "harbor", result };
}
