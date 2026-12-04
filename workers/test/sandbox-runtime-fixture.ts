import { relativeSandboxPath, type SandboxClient } from "../src/sandbox/client";

export function runtime() {
  let files = new Map<string, Uint8Array>(), ready = false, executions = 0, failExec = false;
  const key = (path: string) => relativeSandboxPath(path);
  const client: SandboxClient = {
    async writeFile(path, text) { ready = true; const value = typeof text === "string" ? new TextEncoder().encode(text) : text; files.set(key(path), value); return { bytes: value.length }; },
    async mkdir() { ready = true; },
    async remove(path) { const target = key(path); for (const name of files.keys()) if (name === target || name.startsWith(target + "/")) files.delete(name); },
    async readFile(path) { return { text: new TextDecoder().decode(files.get(key(path))), startLine: 1, endLine: 1, totalLines: 1 }; },
    async exec() { executions++; ready = true; if (failExec) { failExec = false; throw new Error("sandbox_unavailable"); } files.set("binary.bin", new Uint8Array([0, 255, 1])); return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false }; },
    async readBlob(path) { const value = files.get(key(path)); if (!value) throw new Error("not_found"); return value; },
    async list() { return []; },
    async editFile() { throw new Error("unused"); },
  };
  return { client, ready: () => ready, reset: async () => { ready = false; files = new Map(); return true; }, executions: () => executions, fail: () => { failExec = true; } };
}
