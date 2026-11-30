import { Buffer } from "node:buffer";
import { decodeFileRead } from "../src/sandbox/read";
import type { WorkspaceOperation, WorkspaceRunResult } from "../src/sandbox/workspace";

/** 生产工具照常检查会话授权，读写和执行落在该次 Harbor trial 的文件系统。 */
export async function harborOperation(bridge: Fetcher, operation: WorkspaceOperation): Promise<WorkspaceRunResult> {
  const response = await bridge.fetch("https://harbor/operation", {
    method: "POST",
    body: JSON.stringify(operation.kind === "writeBytes" ? { ...operation, data: Buffer.from(operation.data).toString("base64") } : operation),
  });
  if (!response.ok) throw Error("sandbox_unavailable");
  const data = await response.json<{ result?: unknown; error?: string }>();
  if (data.error) throw Error(data.error);
  const result = operation.kind === "read" ? decodeFileRead(Buffer.from(String(data.result), "base64"), operation) : data.result;
  return { status: "committed", persistence: "committed", revision: "harbor", result } as WorkspaceRunResult;
}
