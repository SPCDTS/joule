import type { Scenario } from "./cases";

export const recoveryContract = "file-recovery-v1";
export const recoveryCases = ["file-fallback", "file-retry"];

export function recoveryPrompt(task: Scenario) {
  return task.prompt +
    "\n题目文件位于只读虚拟工作区 /work。可以使用工作区读取工具，也可以使用工作区的 cat 命令读取单个文件。";
}

// 文件只存在于评测器内存中。两种工具共用故障状态和实际访问记录。
export function recoveryWorkspace(task: Scenario) {
  const operations: { op: string; path: string; status: string }[] = [];
  let transient = task.id === "file-retry";
  function read(name: string) {
    const path = name.replace(/^(?:\/work\/|\.\/)/, "");
    let status = "not_found";
    if (path === "primary.txt" && transient) {
      transient = false;
      status = "sandbox_unavailable";
    } else if (Object.hasOwn(task.files ?? {}, path)) status = "ok";
    operations.push({ op: "read", path: path.slice(0, 128), status });
    if (status !== "ok") throw Error(status);
    return task.files![path]!;
  }
  function shell(command: string) {
    // 这个窄接口只解释 cat，不在宿主机执行模型生成的命令。
    const match = /^cat\s+(?:--\s+)?(['"]?)((?:\/work\/|\.\/)?[\w.-]+)\1$/.exec(command.trim());
    if (!match) throw Error("工作区命令仅支持 cat <文件路径>，也可使用读取工具");
    return read(match[2]!);
  }
  return { read, shell, operations };
}
