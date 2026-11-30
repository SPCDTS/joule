// 两边均由 Harbor 独立启动题目环境并评分。订阅登录留在 Node 宿主中。
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { localSubscription, codexCatalogModel } from "../local-codex.mjs";
import { nativeExecutorUnavailable, renderComparison } from "./report.mjs";
import { modelGateway } from "../gateway.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  out: { type: "string", default: ".scratch/harbor-jobs" },
  agent: { type: "string", default: "both" },
  model: { type: "string", default: "gpt-6.2-astra" },
  "container-host": { type: "string", default: "host.docker.internal" },
} });
if (!["both", "joule", "codex"].includes(values.agent)) throw Error("--agent 必须是 both、joule 或 codex");
if (!positionals.length) throw Error("请传入至少一个 Harbor 题目目录");
const tasks = positionals.map(p => resolve(p)), root = dirname(fileURLToPath(import.meta.url));
await Promise.all(tasks.map(p => readFile(join(p, "task.toml"))));
if (!await localSubscription()) throw Error("需要本地 Codex 订阅登录");
await codexCatalogModel(values.model);
await mkdir(resolve(values.out), { recursive: true });
const batch = await mkdtemp(join(resolve(values.out), "comparison-"));
console.log(batch);

async function relay() {
  const key = randomBytes(32).toString("hex");
  const gateway = modelGateway({ live: true, model: values.model, maxCalls: 64, reasoningEffort: "medium", subscription: localSubscription });
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/responses" || req.headers.authorization !== "Bearer " + key) {
        res.writeHead(403).end();
        return;
      }
      const parts = [];
      let length = 0;
      for await (const part of req) {
        length += part.length;
        if (length > 1_000_000) { res.writeHead(413).end(); return; }
        parts.push(part);
      }
      const upstream = await gateway.fetch(new Request("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST", headers: req.headers, body: Buffer.concat(parts),
      }));
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((ok, reject) => server.once("error", reject).listen(0, "127.0.0.1", ok));
  return { key, gateway, url: "http://" + values["container-host"] + ":" + server.address().port + "/v1",
    close() { server.closeAllConnections(); server.close(); } };
}

async function trial(task, agent, index) {
  const job = String(index + 1) + "-" + basename(task) + "-" + agent;
  const native = agent === "codex";
  const proxy = native ? await relay() : undefined;
  try {
    const args = ["run", "-p", task, "--jobs-dir", batch, "--job-name", job,
      "-a", native ? "harbor_adapter.codex:NativeCodex" : "harbor_adapter.joule:Joule",
      "-m", "openai/" + values.model, "-n", "1", "--max-retries", "0"];
    if (native) {
      const config = { model_provider: "subscription", model_providers: { subscription: {
        name: "Local subscription", base_url: proxy.url, env_key: "OPENAI_API_KEY",
        wire_api: "responses", supports_websockets: false,
      } } };
      args.push("--base-url", proxy.url, "--ak", "reasoning_effort=medium", "--ak", "config=" + JSON.stringify(config));
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      ["HOME", "PATH", "TMPDIR", "CODEX_HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_DEFAULT_PLATFORM",
        "HARBOR_CODEX_LINUX_PACKAGE", "HARBOR_CACHE_DIR"].includes(k)));
    // 在不含项目 .env 的目录启动 Harbor，避免自动装载真实服务配置。
    Object.assign(env, { PYTHONPATH: dirname(root), PYTHONDONTWRITEBYTECODE: "1", LITELLM_LOCAL_MODEL_COST_MAP: "True",
      HARBOR_TELEMETRY: "0", ...(native ? { OPENAI_API_KEY: proxy.key } : {}) });
    const proc = spawn("harbor", args, { env, cwd: batch, stdio: "inherit" });
    const code = await new Promise((ok, reject) => proc.once("error", reject).once("close", ok));
    const jobDir = join(batch, job);
    for (const item of await readdir(jobDir, { withFileTypes: true }).catch(() => [])) {
      if (!item.isDirectory()) continue;
      const resultPath = join(jobDir, item.name, "result.json");
      const result = await readFile(resultPath, "utf8").then(JSON.parse).catch(() => null);
      if (!result) continue;
      const officialReward = result.verifier_result?.rewards?.reward ?? null;
      const trajectory = native && officialReward === 0
        ? await readFile(join(dirname(resultPath), "agent", "trajectory.json"), "utf8").then(JSON.parse).catch(() => null)
        : null;
      const issue = result.exception_info?.exception_type ?? (native && (!proxy.gateway.calls() || proxy.gateway.problem() || proxy.gateway.exhausted()) ? "ModelGatewayError" : nativeExecutorUnavailable(trajectory) ? "NativeExecutorUnavailable" : null);
      return { task: basename(task), agent, officialReward, reward: issue ? null : officialReward, issue,
        resultPath, started: result.agent_execution?.started_at, ended: result.agent_execution?.finished_at,
        usage: result.agent_result ?? null };
    }
    return { task: basename(task), agent, reward: null, issue: "HarborExit(" + code + ")" };
  } finally { proxy?.close(); }
}

const results = [];
for (const [i, task] of tasks.entries()) {
  const order = i % 2 ? ["codex", "joule"] : ["joule", "codex"];
  for (const agent of values.agent === "both" ? order : [values.agent]) {
    results.push(await trial(task, agent, i));
    await writeFile(join(batch, "comparison.json"), JSON.stringify({ model: values.model, reasoning: "medium", results }, null, 2));
    await writeFile(join(batch, "report.md"), renderComparison(batch, values.model, results));
  }
}
console.table(results.map(({task, agent, reward, issue}) => ({task, agent, reward, issue})));
if (results.some(r => r.reward == null)) process.exitCode = 1;
