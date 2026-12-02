import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

async function executable() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const names = ["google-chrome", "chromium", "chromium-browser", "chrome.exe"];
  const paths = (process.env.PATH ?? "").split(delimiter).flatMap(dir => names.map(name => join(dir, name)));
  paths.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  for (const path of paths) {
    try { await access(path); return path; } catch {}
  }
  throw Error("请安装 Chrome / Chromium，或通过 CHROME_BIN 指向其可执行文件");
}

export async function openChrome(run) {
  const binary = await executable(), profile = await mkdtemp(join(tmpdir(), "joule-ui-"));
  const browser = spawn(binary, ["--headless", "--disable-background-networking", "--disable-extensions",
    "--remote-debugging-pipe", "--user-data-dir=" + profile], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const pending = new Map(), errors = [];
  let sequence = 0, rest = "", sessionId;
  const stopped = new Promise(resolve => {
    browser.once("error", resolve);
    browser.once("exit", (code, signal) => resolve(Error("Chrome 已退出：" + (signal ?? code))));
  });
  stopped.then(error => { for (const reply of pending.values()) reply.reject(error); pending.clear(); });
  browser.stdio[4].setEncoding("utf8").on("data", chunk => {
    const parts = (rest + chunk).split("\0");
    rest = parts.pop();
    for (const text of parts) {
      const message = JSON.parse(text);
      if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      const reply = pending.get(message.id);
      if (!reply) continue;
      pending.delete(message.id);
      if (message.error) reply.reject(Error(message.error.message));
      else reply.resolve(message.result);
    }
  });
  function call(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
  async function evaluate(fn, ...args) {
    const result = await call("Runtime.evaluate", { expression: "(" + fn.toString() + ")(..." + JSON.stringify(args) + ")",
      returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  const timeout = setTimeout(() => browser.kill(), 45_000);
  try {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await call("Target.attachToTarget", { targetId, flatten: true }));
    await call("Page.enable");
    await call("Runtime.enable");
    return await run({ call, evaluate, errors });
  } finally {
    clearTimeout(timeout);
    browser.kill();
    await stopped;
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}
