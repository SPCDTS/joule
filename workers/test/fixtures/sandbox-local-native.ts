import { Buffer } from "node:buffer";
import { decodeFileRead, SandboxError, sandboxFailure, type ExecResult, type FileEdit, type SandboxClient } from "../../src/sandbox/client";
import type { NativeContainer, NativeFiles } from "../../src/sandbox/native";
import { LOCAL_SANDBOX_ENDPOINT } from "./sandbox-local-endpoint";

type LocalDependencies = {
  container(): Promise<NativeContainer>;
  workspaceRoot?(): string;
  mountName?(): string | undefined;
  readOnly?(): boolean;
  dirCache?(): Promise<unknown>;
  files?(container: NativeContainer): NativeFiles;
};

const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

async function rpc<T>(instanceId: string, action: string, payload: Record<string, unknown> = {}): Promise<T> {
  if (!LOCAL_SANDBOX_ENDPOINT) throw new SandboxError("sandbox_unavailable");
  let response: Response;
  try {
    response = await fetch(LOCAL_SANDBOX_ENDPOINT + "/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId, action, ...payload }),
    });
  } catch {
    throw new SandboxError("sandbox_unavailable");
  }
  const body = await response.json() as { ok?: boolean; result?: T; error?: string };
  if (!response.ok || !body.ok) {
    throw new SandboxError(sandboxFailure(new Error(body.error ?? "sandbox_unavailable")));
  }
  return body.result as T;
}

export function nativeSandboxClient(deps: LocalDependencies): SandboxClient {
  const instanceId = crypto.randomUUID();
  const isReadOnly = () => Boolean(deps.readOnly?.());
  const readBytes = async (path: string, scope: "workspace" | "out" = "workspace"): Promise<Uint8Array> => {
    const res = await rpc<{ base64: string }>(instanceId, "readBytes", { path, scope });
    return new Uint8Array(Buffer.from(res.base64, "base64"));
  };
  return {
    readBlob: path => readBytes(path, "workspace"),
    readOutBlob: path => readBytes(path, "out"),
    clearOut: async () => {
      await rpc(instanceId, "clearOut");
    },
    layerfsMount: async () => ({ mounted: true, path: "/workspace" }),
    layerfsCommit: async () => ({ status: "committed", committed: true, commit: "a".repeat(66) }),
    layerfsUnmount: async () => ({ unmounted: true }),
    layerfsRefreshStoreCredentials: async () => {},
    exec: (command, options) => rpc<ExecResult>(instanceId, "exec", {
      command,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      timeoutMs: options.timeoutMs,
    }),
    readFile: async (path, options = {}) => decodeFileRead(await readBytes(path, "workspace"), options),
    writeFile: async (path, content) => {
      if (isReadOnly()) throw new SandboxError("readonly_workspace");
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      return rpc<{ bytes: number }>(instanceId, "writeBytes", { path, base64: bytes.toString("base64") });
    },
    editFile: async (path, edits: FileEdit[]) => {
      if (isReadOnly()) throw new SandboxError("readonly_workspace");
      if (!edits.length || edits.some(e => !e.oldText)) throw new SandboxError("invalid_request");
      const original = await readBytes(path, "workspace");
      if (original.includes(0)) throw new SandboxError("binary_file");
      const content = decoder.decode(original);
      const spans = edits.map(({ oldText, newText }) => {
        const at = content.indexOf(oldText);
        if (at < 0) throw new SandboxError("edit_not_found");
        if (content.indexOf(oldText, at + 1) >= 0) throw new SandboxError("edit_ambiguous");
        return { at, end: at + oldText.length, newText };
      }).sort((a, b) => a.at - b.at);
      if (spans.some((s, i) => i > 0 && s.at < spans[i - 1]!.end)) throw new SandboxError("edit_overlap");
      let next = "";
      let cursor = 0;
      for (const s of spans) {
        next += content.slice(cursor, s.at) + s.newText;
        cursor = s.end;
      }
      await rpc(instanceId, "writeBytes", { path, base64: Buffer.from(next + content.slice(cursor), "utf8").toString("base64") });
      return { replaced: spans.length };
    },
  };
}
