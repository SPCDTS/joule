import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { modelGateway } from "./gateway.mjs";
import { localSubscription } from "./local-codex.mjs";
import { recoveryContract, recoveryPrompt, recoveryWorkspace } from "./recovery.ts";

const exec = promisify(execFile);
const tools = [
  { name: "read", description: "读取 /work 虚拟工作区的一个文本文件", key: "path" },
  { name: "bash", description: "运行只读工作区命令 cat <文件路径>", key: "command" },
];
async function workspaceMcp(req, res, fs) {
  const server = new Server({ name: "workspace", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ name, description, key }) => ({
      name,
      description,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      inputSchema: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const tool = tools.find((t) => t.name === params.name), value = params.arguments?.[tool?.key];
    if (!tool || typeof value !== "string") throw Error("参数无效");
    try {
      return { content: [{ type: "text", text: tool.name === "read" ? fs.read(value) : fs.shell(value) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => {
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export async function nativeTrial(
  { task, model, maxCalls, env },
  { subscription = localSubscription, transport = fetch } = {},
) {
  const fs = recoveryWorkspace(task), started = Date.now();
  const gateway = modelGateway({ live: true, model, maxCalls, subscription }, transport);
  const modelPath = "/" + randomUUID(), toolPath = "/" + randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "joule-codex-eval-"));
  const home = join(dir, "home"), work = join(dir, "work"), last = join(dir, "answer");
  const listener = createServer(async (req, res) => {
    try {
      if (req.url === toolPath && req.method === "POST") return await workspaceMcp(req, res, fs);
      if (req.method !== "POST" || req.url !== modelPath + "/responses") {
        res.writeHead(404).end();
        return;
      }
      // 客户端只有临时环境。凭据由与 Joule 共用的网关添加到固定的官方推理地址。
      const parts = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1_000_000) {
          res.writeHead(413).end();
          return;
        }
        parts.push(chunk);
      }
      const upstream = await gateway.fetch(
        new Request("https://chatgpt.com/backend-api/codex/responses", {
          method: "POST",
          headers: req.headers,
          body: Buffer.concat(parts),
        }),
      );
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  let execution = "environment", diagnostic = "", answer = null, turnUsage = null;
  try {
    await mkdir(work);
    await mkdir(home);
    await new Promise((ok, reject) => listener.once("error", reject).listen(0, "127.0.0.1", ok));
    const origin = "http://127.0.0.1:" + listener.address().port;
    const args = [
      "exec",
      "--ignore-user-config",
      "--ephemeral",
      "--skip-git-repo-check",
      "--json",
      "--sandbox",
      "read-only",
      "--cd",
      work,
      "--model",
      model,
      "--output-last-message",
      last,
      "--disable",
      "shell_tool",
      "--disable",
      "unified_exec",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "multi_agent",
      "-c",
      'web_search="disabled"',
      "-c",
      'model_provider="eval"',
      "-c",
      'model_providers.eval.name="Eval"',
      "-c",
      'model_providers.eval.wire_api="responses"',
      "-c",
      "model_providers.eval.base_url=" + JSON.stringify(origin + modelPath),
      "-c",
      "model_providers.eval.request_max_retries=0",
      "-c",
      "model_providers.eval.stream_max_retries=0",
      "-c",
      "mcp_servers.workspace.url=" + JSON.stringify(origin + toolPath),
      "-c",
      "mcp_servers.workspace.required=true",
      "-c",
      'mcp_servers.workspace.tools.read.approval_mode="approve"',
      "-c",
      'mcp_servers.workspace.tools.bash.approval_mode="approve"',
      recoveryPrompt(task),
    ];
    const running = exec("codex", args, {
      cwd: work,
      env: { ...env, HOME: home, CODEX_HOME: home },
      timeout: 180_000,
      killSignal: "SIGKILL",
      maxBuffer: 2 << 20,
    });
    running.child.stdin.end();
    const { stdout } = await running;
    for (const line of stdout.trim().split("\n")) {
      const event = JSON.parse(line);
      if (event.type === "turn.completed") {
        execution = "complete";
        const u = event.usage;
        if (u) turnUsage = { input: u.input_tokens, cached: u.cached_input_tokens, output: u.output_tokens };
      }
    }
    if (execution === "complete" && gateway.calls() > 0) answer = (await readFile(last, "utf8")).trim().slice(0, 4000);
    else {
      execution = "environment";
      diagnostic = "缺少 CLI 回合完成事件或模型请求";
    }
  } catch (e) {
    execution = e.killed ? "timeout" : "environment";
    diagnostic = e.code === "ENOENT"
      ? "找不到 CLI 或最终回复"
      : "Codex CLI 未正常结算（" + (e.code ?? execution) + "）";
    // 只保留可识别的故障类别，避免把 CLI 环境及上游原文带进报告。
    if (/required MCP servers failed|MCP startup failed/i.test(e.stderr ?? "")) {
      diagnostic = "CLI 未连接到评测工作区工具";
    }
  } finally {
    const closed = new Promise((ok) => listener.close(ok));
    listener.closeAllConnections();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
  if (gateway.exhausted()) execution = "budget";
  else if (gateway.problem()) {
    execution = "environment";
    diagnostic = gateway.problem();
  }
  return {
    schema: 1,
    caseId: task.id,
    caseVersion: task.version,
    harness: "codex-cli",
    profile: "codex",
    contract: recoveryContract,
    execution,
    diagnostic,
    started,
    answer,
    operations: fs.operations,
    gatewayCalls: gateway.calls(),
    turnUsage,
    traces: [],
  };
}
