import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("Workshop 启动后 Tunnel 使用实际监听端口，并保留其他路由及原模板", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workshop-bridge-"));
  const runtime = path.join(root, "data/workshop-bridge"), secrets = path.join(root, "secrets/workshop");
  const ingress = [{ hostname: "workshop.test", path: "^/mcp$", service: "http://127.0.0.1:3721", originRequest: { connectTimeout: 5 } }, { service: "http_status:404" }];
  let supervisor, closed;
  try {
    await fs.mkdir(runtime, { recursive: true });
    await fs.mkdir(secrets, { recursive: true });
    await fs.writeFile(path.join(secrets, "mcp-token.txt"), randomUUID());
    await fs.writeFile(path.join(runtime, "local.json"), JSON.stringify({ cli: process.execPath, cloudflared: process.execPath, roots: [root] }));
    await fs.writeFile(path.join(runtime, "tunnel.json"), JSON.stringify({ ingress }));
    // 用两个独立进程验证真实监听、Host 头与关闭行为；测试只访问回环接口。
    await fs.writeFile(path.join(root, "mcp.serve"), `
      const assert = require("node:assert/strict");
      assert.equal(process.argv[process.argv.indexOf("--bind")+1], "127.0.0.1:0");
      const server = require("node:http").createServer((req,res) => res.end(req.headers.host));
      server.listen(0, "127.0.0.1", () => {
        process.stderr.write("MCP 已监听 http://127.0.0.1:");
        setImmediate(() => console.error(server.address().port + "/mcp"));
      });
    `);
    await fs.writeFile(path.join(root, "tunnel"), `
      const fs = require("node:fs");
      const cfg = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--config")+1]));
      const route = cfg.ingress[0];
      require("node:http").get(route.service + "/mcp", {headers: {host: route.originRequest.httpHostHeader}}, res => {
        res.setEncoding("utf8"); let body = ""; res.on("data", s => body += s);
        res.on("end", () => fs.writeFileSync("connected", body));
      });
      setInterval(() => {}, 60000);
    `);
    supervisor = spawn(process.execPath, [fileURLToPath(new URL("./workshop-local.mjs", import.meta.url)), root], { stdio: "ignore", windowsHide: true });
    closed = once(supervisor, "close");
    const deadline = Date.now() + 5000;
    let host;
    while (!host) {
      try { host = await fs.readFile(path.join(root, "connected"), "utf8"); }
      catch (error) { if (error.code !== "ENOENT" || Date.now() >= deadline) throw error; await delay(25); }
    }
    const active = JSON.parse(await fs.readFile(path.join(runtime, "tunnel.active.json"), "utf8"));
    assert.match(host, /^127\.0\.0\.1:[1-9]\d*$/);
    assert.deepEqual(active.ingress, [{ ...ingress[0], service: "http://" + host, originRequest: { connectTimeout: 5, httpHostHeader: host } }, ingress[1]]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtime, "tunnel.json"), "utf8")), { ingress });
  } finally {
    if (supervisor) {
      await fs.writeFile(path.join(secrets, "stop.request"), String(supervisor.pid));
      const timeout = setTimeout(() => supervisor.kill(), 3000);
      try { assert.deepEqual(await closed, [0, null]); }
      finally { clearTimeout(timeout); }
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
