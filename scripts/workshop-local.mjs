// 仅管理连接进程；Workshop 任务、回执和恢复均由官方 CLI / Dispatcher 管理。
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const runtime = path.join(root, "data", "workshop-bridge");
const privateDir = path.join(root, "secrets", "workshop");
const config = JSON.parse(fs.readFileSync(path.join(runtime, "local.json"), "utf8"));
const token = fs.readFileSync(path.join(privateDir, "mcp-token.txt"), "utf8").trim();
if (!token) throw new Error("Workshop MCP token is empty");
for (const file of [config.cli, config.cloudflared, path.join(runtime, "tunnel.json")]) fs.accessSync(file);
if (!Array.isArray(config.roots) || !config.roots.length) throw new Error("Workshop roots are required");
const lock = path.join(runtime, "supervisor.pid");
if (fs.existsSync(lock)) {
  const pid = Number(fs.readFileSync(lock, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid supervisor PID");
  try { process.kill(pid, 0); throw new Error("Workshop supervisor is already running"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  fs.unlinkSync(lock);
}
fs.writeFileSync(lock, String(process.pid), { flag: "wx", encoding: "utf8" });
const shutdown = new AbortController();
const children = new Set();
const activeConfig = path.join(runtime, "tunnel.active.json");
const stopFile = path.join(privateDir, "stop.request");
const stopWatcher = fs.watch(privateDir, (_event, filename) => {
  if (filename !== "stop.request") return;
  try { if (fs.readFileSync(stopFile, "utf8").trim() === String(process.pid)) stop(); } catch {}
});

function stop() {
  shutdown.abort();
  stopWatcher.close();
  for (const child of children) child.kill();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", () => {
  stop();
  if (fs.readFileSync(lock, "utf8") === String(process.pid)) fs.unlinkSync(lock);
});

function start(name, executable, args, env, onLine) {
  const log = path.join(runtime, name + ".log");
  if (fs.existsSync(log)) fs.renameSync(log, log + ".previous");
  const fd = fs.openSync(log, "a");
  const child = spawn(executable, args, { env, cwd: root, windowsHide: true, stdio: ["ignore", fd, onLine ? "pipe" : fd] });
  children.add(child);
  if (onLine) {
    createInterface({ input: child.stderr }).on("line", line => {
      fs.writeSync(fd, line + "\n");
      onLine(line);
    });
  }
  child.once("error", error => console.error(name + " start failed: " + error.code));
  const closed = new Promise(resolve => child.once("close", (code, signal) => {
    fs.closeSync(fd);
    children.delete(child);
    if (!shutdown.signal.aborted) console.error(name + " exited: " + (code ?? signal));
    resolve();
  }));
  return { child, closed };
}

function configureTunnel(port) {
  const template = JSON.parse(fs.readFileSync(path.join(runtime, "tunnel.json"), "utf8"));
  const routes = template.ingress.filter(rule => rule.path === "^/mcp$");
  if (routes.length !== 1 || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(routes[0].service)) throw Error("Expected one loopback /mcp ingress");
  const route = routes[0], host = "127.0.0.1:" + port;
  route.service = "http://" + host;
  route.originRequest = { ...route.originRequest, httpHostHeader: host };
  fs.writeFileSync(activeConfig + ".tmp", JSON.stringify(template, null, 2) + "\n", "utf8");
  fs.renameSync(activeConfig + ".tmp", activeConfig);
}

async function runConnection() {
  const ready = Promise.withResolvers();
  const mcp = start("mcp", config.cli, ["mcp.serve", "--json", "--bind", "127.0.0.1:0", "--roots-json", JSON.stringify(config.roots)],
    { ...process.env, CS2_WORKSHOP_MCP_TOKEN: token }, line => {
      const match = /http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp\b/.exec(line);
      if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) ready.resolve(Number(match[1]));
    });
  const timeout = setTimeout(() => ready.reject(Error("Workshop MCP did not announce its listening port")), 15000);
  let tunnel;
  try {
    const port = await Promise.race([ready.promise, mcp.closed]);
    if (!port || shutdown.signal.aborted || mcp.child.exitCode !== null) return;
    configureTunnel(port);
    tunnel = start("tunnel", config.cloudflared, ["tunnel", "--config", activeConfig, "--no-autoupdate", "run"], process.env);
    await Promise.race([mcp.closed, tunnel.closed]);
  } finally {
    clearTimeout(timeout);
    tunnel?.child.kill();
    mcp.child.kill();
    await Promise.all([mcp.closed, tunnel?.closed]);
    fs.rmSync(activeConfig, { force: true });
  }
}

while (!shutdown.signal.aborted) {
  try { await runConnection(); }
  catch (error) { console.error(error.message); }
  if (!shutdown.signal.aborted) await delay(5000, undefined, { signal: shutdown.signal }).catch(() => {});
}
