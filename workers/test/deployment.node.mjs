import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerfsDigest, stagingBuild, verifyLayerfs } from "../scripts/staging-layerfs.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "jsonc-parser";
import { delegate, inSandbox, verifyLayerfs as verifyLayerfsSmoke } from "../../e2e/staging-smoke.mjs";
import { assertAllowedE2ERequest, isAllowedReadOnlyRequest, resolveE2ETarget } from "../../e2e/env.mjs";
import { ensureCloudflareClient } from "../scripts/cloudflare-client.mjs";
import { deploymentConfig, stagingLayerfsSecrets } from "../scripts/deploy.mjs";
import { bundleModule } from "./browser-harness.mjs";

const {
  CHATGPT_HELPER,
  MCP_CONFIG,
  ADMIN_PAGE_HTML,
  ADMIN_ENTRY_PATH,
  ADMIN_PRELOAD_PATHS,
  ADMIN_AUTH_PRELOAD_PATHS,
  ADMIN_ASSET_PATHS,
} = await bundleModule(
  {
    contents: [
      'export { CHATGPT_HELPER } from "./src/admin/routes.ts";',
      'export { MCP_CONFIG } from "./src/mcp/config.ts";',
      'export { ADMIN_PAGE_HTML, ADMIN_ENTRY_PATH, ADMIN_PRELOAD_PATHS, ADMIN_AUTH_PRELOAD_PATHS, ADMIN_ASSET_PATHS } from "./src/admin/app.generated.ts";',
    ].join(" "),
  },
  { "cloudflare:workers": "export class DurableObject {}; export class WorkerEntrypoint {};", "cloudflare:email": "export class EmailMessage {};" },
);

const read = async path => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

test("正式部署首次登记私有客户端并保留现有资源和全部迁移 (v1–v14)", async () => {
  const vars = { PUBLIC_ORIGIN: "https://agent.example.test" }, env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "synthetic" };
  let client, created = 0;
  const request = async (_, opts) => {
    if (opts.method === "POST") {
      created++; client = { ...JSON.parse(opts.body), client_id: "synthetic-client", visibility: "private" };
      return Response.json({ success: true, result: client });
    }
    return Response.json({ success: true, result: client ? [client] : [] });
  };
  assert.equal(await ensureCloudflareClient(vars, env, request), "synthetic-client");
  assert.equal(await ensureCloudflareClient(vars, env, request), "synthetic-client");
  assert.equal(created, 1);
  assert.deepEqual(client.redirect_uris, ["https://agent.example.test/admin/devices/cloudflare/callback"]);
  assert.equal(await ensureCloudflareClient({ ...vars, DEVICE_CLOUDFLARE_OAUTH_CLIENT_ID: client.client_id }, {}, () => assert.fail()), client.client_id);
  client.visibility = "public";
  await assert.rejects(ensureCloudflareClient(vars, env, request), /不匹配/);

  const source = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const errors = [], base = parse(source, errors, { allowTrailingComma: true });
  assert.deepEqual(errors, []);
  assert.equal(base.routes, undefined);
  assert.equal(base.tail_consumers, undefined);
  assert.deepEqual(MCP_CONFIG.servers, []);
  assert.deepEqual(base.assets, { directory: "./public", binding: "STATIC_ASSETS" });

  const profile = await read("../deployments/production.json");
  const config = deploymentConfig(base, profile);
  assert.equal(config.name, "cs-agent");
  assert.equal(config.vars.SANDBOX_SCRATCH_INSTANCE, undefined);
  assert.equal(config.vars.SANDBOX_COLD_TIMING, undefined);
  assert.equal(config.r2_buckets[0].bucket_name, "joule-bucket");
  assert.equal(config.vars.PUBLIC_ORIGIN, "https://agent.spcdts.dev");
  assert.deepEqual(config.tail_consumers, [{ service: "cs-agent-tail" }]);
  assert.deepEqual(config.services, [{ binding: "LAYERFS_STORE", service: "layerfs-store-worker" }]);
  assert.deepEqual(config.durable_objects, base.durable_objects);
  assert.deepEqual(config.migrations, base.migrations);
  assert.equal(config.migrations.at(-1).tag, "v14");

  const mail = deploymentConfig(base, profile, { MAIL_DOMAIN: "mail.example.test", MAIL_ZONE_ID: "a".repeat(32) });
  assert.deepEqual(mail.send_email, [{ name: "MAILER" }]);
  assert.throws(() => deploymentConfig(base, profile, { MAIL_DOMAIN: "mail.example.test" }), /MAIL_ZONE_ID/);
  assert.throws(() => deploymentConfig(base, { ...profile, migrations: [] }));
  assert.throws(() => deploymentConfig(base, { ...profile, tail_consumers: [{ service: "BAD_SERVICE" }] }), /tail_consumers/);
  assert.throws(() => deploymentConfig(base, { ...profile, services: [{ binding: "bad", service: "x" }] }), /services/);

  const tailConfig = parse(await readFile(new URL("../tail-consumer/wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(tailConfig.workers_dev, false);
  assert.equal(tailConfig.preview_urls, false);
});


test("线上测试档案独占域名、Worker 和 R2，沿用基础迁移与沙箱", async () => {
  const base = parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const staging = await read("../deployments/staging.json");
  const config = deploymentConfig(base, staging);
  assert.equal(config.name, "joule-staging");
  assert.equal(config.vars.SANDBOX_SCRATCH_INSTANCE, undefined);
  assert.equal(config.vars.SANDBOX_COLD_TIMING, "1");
  assert.equal(config.vars.PUBLIC_ORIGIN, "https://joule-staging.spcdts.dev");
  assert.deepEqual(config.routes, [{ pattern: "joule-staging.spcdts.dev", custom_domain: true }]);
  assert.deepEqual(config.r2_buckets, [{ binding: "ASSETS", bucket_name: "joule-staging-assets" }]);
  const secrets = { STAGING_LAYERFS_STORE_TOKEN: "test-store", STAGING_LAYERFS_SIGNING_KEY: "test-sign" };
  assert.deepEqual(stagingLayerfsSecrets(config, secrets), { LAYERFS_STORE_TOKEN: "test-store", LAYERFS_SIGNING_KEY: "test-sign" });
  for (const services of [undefined, [{ binding: "LAYERFS_STORE", service: "layerfs-store-worker" }],
    [...config.services, { binding: "EXTRA", service: "other" }]]) {
    assert.throws(() => stagingLayerfsSecrets({ ...config, services }, secrets), /独立/);
  }
  for (const value of ["", "  ", secrets.STAGING_LAYERFS_STORE_TOKEN]) {
    assert.throws(() => stagingLayerfsSecrets(config, { ...secrets, STAGING_LAYERFS_SIGNING_KEY: value }), /密钥/);
  }
  assert.throws(() => stagingLayerfsSecrets(config, { ...secrets, STAGING_LAYERFS_STORE_TOKEN: "" }), /密钥/);
  assert.equal(config.tail_consumers, undefined);
  assert.equal(config.send_email, undefined);
  assert.deepEqual(config.migrations, base.migrations);
  assert.deepEqual(config.durable_objects, base.durable_objects);
  const layerfs = config.containers.find(c => c.class_name === "SandboxDO").images.sandbox_layerfs;
  const env = { STAGING_LAYERFS_DIGEST: "a".repeat(64) };
  const cached = deploymentConfig(base, staging, env).containers.find(c => c.class_name === "SandboxDO").images.sandbox_layerfs;
  assert.deepEqual(cached.build_vars, { ...layerfs.build_vars, LAYERFS_BINARIES: "prebuilt" });
  assert.equal(layerfs.build_vars.LAYERFS_BINARIES, undefined);
  assert.deepEqual(deploymentConfig(base, await read("../deployments/production.json"), env).containers, base.containers);
  for (const digest of ["", "a".repeat(63), "z".repeat(64)]) {
    assert.throws(() => deploymentConfig(base, staging, { STAGING_LAYERFS_DIGEST: digest }), /摘要/);
  }
  assert.equal(layerfs.build_vars.LAYERFS_BUILDER, "rust:1.85.1-bookworm");
  assert.match(layerfs.build_vars.LAYERFS_BUILD_COMMIT, /^[0-9a-f]{40}$/);
  assert.equal(layerfs.build_vars.LAYERFS_BUILD_DIRTY, "false");
  const expected = structuredClone(base.containers);
  expected.find(c => c.class_name === "SandboxDO").images.sandbox_layerfs.build_vars = layerfs.build_vars;
  assert.deepEqual(config.containers, expected);
  assert.equal(base.containers.find(c => c.class_name === "SandboxDO").images.sandbox_layerfs.build_vars, undefined);
  assert.deepEqual(deploymentConfig(base, await read("../deployments/production.json")).containers, base.containers);
  assert.throws(() => deploymentConfig({ ...base, containers: [] }, staging), /LayerFS/);

  const dockerfile = await readFile(new URL("../sandbox/Dockerfile.layerfs", import.meta.url), "utf8");
  const entrypoint = await readFile(new URL("../sandbox/layerfs-entrypoint.sh", import.meta.url), "utf8");
  assert.ok(dockerfile.replace(/\\\r?\n\s*/g, "").includes("chmod u+s /usr/bin/fusermount3 && ln -snf /proc/mounts /etc/mtab"));
  assert.ok(entrypoint.replace(/\s+/g, " ").includes("if [ -r /proc/mounts ]; then if [ ! -L /etc/mtab ] || [ ! -r /etc/mtab ]; then ln -snf /proc/mounts /etc/mtab || true"));
  const declaredArgs = new Set([...dockerfile.matchAll(/^ARG\s+([A-Z0-9_]+)/gm)].map(m => m[1]));
  for (const key of Object.keys(cached.build_vars)) {
    assert.ok(declaredArgs.has(key), `Dockerfile.layerfs 缺少 ARG ${key}`);
  }
  assert.match(dockerfile, /^ARG\s+LAYERFS_BUILD_DIRTY=false\b/m);
  const commitBuild = dockerfile.match(/if \[ -n "\$\{LAYERFS_BUILD_COMMIT:-\}" \]; then([\s\S]*?)\n\s*else\b/)?.[1] ?? "";
  const cargoStatement = commitBuild.replace(/\\\r?\n/g, " ").split(";").find(stmt => /\bcargo\s+build\b/.test(stmt)) ?? "";
  assert.match(cargoStatement, /\bLAYERFS_BUILD_DIRTY=false\b/);
});

test("预构建校验绑定提交、两份 amd64 二进制和跨任务摘要", async t => {
  const dir = await mkdtemp(join(tmpdir(), "staging-layerfs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "layerfs"), daemon = join(dir, "layerfs-daemon"), commit = join(dir, "layerfs.commit");
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  elf.writeUInt16LE(62, 18);
  await writeFile(commit, stagingBuild.LAYERFS_BUILD_COMMIT + "\n");
  await writeFile(cli, elf);
  await assert.rejects(layerfsDigest(dir), { code: "ENOENT" });
  await writeFile(daemon, elf);
  const digest = await layerfsDigest(dir);
  await verifyLayerfs(dir, digest);
  for (const path of [cli, daemon]) {
    await writeFile(path, Buffer.concat([elf, Buffer.of(1)]));
    await assert.rejects(verifyLayerfs(dir, digest), /摘要/);
    await writeFile(path, elf);
  }
  await writeFile(commit, "0".repeat(40) + "\n");
  await assert.rejects(layerfsDigest(dir), /提交号/);
  elf.writeUInt16LE(183, 18);
  await writeFile(daemon, elf);
  await assert.rejects(layerfsDigest(dir), /amd64/);
  await rm(daemon);
  await symlink(cli, daemon);
  await assert.rejects(layerfsDigest(dir), /普通文件/);
});

test("staging 沙箱保留验收和清理错误", async () => {
  const primary = new Error("POST reset-runtime 500"), cleanup = new Error("DELETE 500");
  const exercise = (failRun, failCleanup) => inSandbox(async (_, method, body) => {
    if (method === "POST") return { ...body, id: "sbx:" + "a".repeat(36), isDefault: false };
    assert.equal(method, "DELETE");
    if (failCleanup) throw cleanup;
    return { deleted: true };
  }, "layerfs", async () => { if (failRun) throw primary; });
  await assert.rejects(exercise(true, true), error => {
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, cleanup]);
    assert.match(error.message, /POST reset-runtime 500.*DELETE 500/);
    return true;
  });
  await assert.rejects(exercise(true, false), error => error === primary);
  await assert.rejects(exercise(false, true), error => error === cleanup);
});

test("staging 沙箱清理遇 409 时仅取消绑定本沙箱的运行中子任务并重试删除", async () => {
  const sbxId = "sbx:" + "b".repeat(36), otherSbx = "sbx:" + "c".repeat(36);
  const targetChild = randomUUID(), doneChild = randomUUID(), otherChild = randomUUID();
  const primary = new Error("未收到本次子任务的网页回报");
  const conflict = new Error(`DELETE /admin/threads/owner/workspace/resources/${sbxId} HTTP 409`);
  const cancelled = [];
  let deletes = 0;
  const runCase = (activeMatches, clearAfterCancel) => inSandbox(async (path, method, body) => {
    if (method === "POST" && path === "/admin/threads/owner/workspace/resources") {
      return { ...body, id: sbxId, isDefault: false };
    }
    if (method === "DELETE") {
      deletes++;
      if (deletes === 1 || !clearAfterCancel) throw conflict;
      return { deleted: true };
    }
    if (path === "/admin/threads/owner/subagents") {
      return [
        { id: targetChild, sandboxId: sbxId, status: activeMatches ? "running" : "done" },
        { id: doneChild, sandboxId: sbxId, status: "done" },
        { id: otherChild, sandboxId: otherSbx, status: "running" },
      ];
    }
    if (method === "POST" && path.startsWith("/admin/subagents/")) {
      cancelled.push(path);
      return { id: targetChild, status: "cancelled" };
    }
    assert.fail(`${method} ${path}`);
  }, "layerfs", async () => { throw primary; }, async () => {});

  await assert.rejects(runCase(true, true), error => error === primary);
  assert.deepEqual(cancelled, [`/admin/subagents/${targetChild}/cancel?thread=owner`]);
  assert.equal(deletes, 2);

  cancelled.length = 0;
  deletes = 0;
  await assert.rejects(runCase(false, false), error => {
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, conflict]);
    return true;
  });
  assert.deepEqual(cancelled, []);
  assert.equal(deletes, 1);

  cancelled.length = 0;
  deletes = 0;
  await assert.rejects(runCase(true, false), error => {
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, conflict]);
    return true;
  });
  assert.deepEqual(cancelled, [`/admin/subagents/${targetChild}/cancel?thread=owner`]);
  assert.equal(deletes, 4);

  const wsChild = randomUUID(), parentWsChild = randomUUID();
  const firstCancelFailure = new Error("POST /admin/subagents/cancel HTTP 500");
  const wsCancelled = [];
  let wsDeletes = 0;
  const runWorkspaceCase = (failFirstCancel) => inSandbox(async (path, method, body) => {
    if (method === "POST" && path === "/admin/threads/owner/workspace/resources") {
      return { ...body, id: sbxId, isDefault: false };
    }
    if (method === "DELETE") {
      wsDeletes++;
      if (wsDeletes === 1) throw conflict;
      return { deleted: true };
    }
    if (path === "/admin/threads/owner/subagents") {
      return [
        { id: "", sandboxId: sbxId, status: "running" },
        { id: wsChild, workspace: { sandboxId: sbxId }, status: "running" },
        { id: parentWsChild, workspace: { parentSandboxId: sbxId }, status: "running" },
        { id: otherChild, workspace: { sandboxId: otherSbx }, status: "running" },
      ];
    }
    if (method === "POST" && path.startsWith("/admin/subagents/")) {
      wsCancelled.push(path);
      if (failFirstCancel && wsCancelled.length === 1) throw firstCancelFailure;
      return { status: "cancelled" };
    }
    assert.fail(`${method} ${path}`);
  }, "layerfs", async () => { throw primary; }, async () => {});

  await assert.rejects(runWorkspaceCase(false), error => error === primary);
  assert.deepEqual(wsCancelled, [
    `/admin/subagents/${wsChild}/cancel?thread=owner`,
    `/admin/subagents/${parentWsChild}/cancel?thread=owner`,
  ]);
  assert.equal(wsDeletes, 2);

  wsCancelled.length = 0;
  wsDeletes = 0;
  await assert.rejects(runWorkspaceCase(true), error => {
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, firstCancelFailure]);
    return true;
  });
  assert.deepEqual(wsCancelled, [
    `/admin/subagents/${wsChild}/cancel?thread=owner`,
    `/admin/subagents/${parentWsChild}/cancel?thread=owner`,
  ]);
  assert.equal(wsDeletes, 1);
});

const thread = "/admin/threads/owner", sandboxId = "sbx:" + "a".repeat(36);
const wait = async () => {}, options = { timeoutMs: 50 };
const reply = (turnId, text) => ({ role: "assistant", source: "web", turnId, text, at: 101 });

function stagingApi(poll, other = path => assert.fail(path)) {
  let request, state, polls;
  return async (path, method = "GET", body) => {
    if (method === "POST" && path === thread + "/chat") {
      assert.match(body.requestId, /^[0-9a-f-]{36}$/);
      const child = { id: randomUUID(), sandboxId, status: "done", lastReportAt: 100 };
      const spawn = { kind: "tool", actor: "thread", turn: "turn:" + body.requestId, status: "done", dispatchActor: child.id };
      const wake = { kind: "turn", actor: "thread", turn: "turn:" + child.id, status: "done", dispatch: "subagent-report:" + child.id + ":complete" };
      request = { ...body, child, spawn, wake };
      polls = 0;
      return {};
    }
    if (method === "GET" && path.startsWith(thread + "/chat?after=")) {
      state = { children: [request.child], observations: [request.spawn, request.wake], replies: [], ...poll(++polls, request) };
      const row = { id: "web:" + request.requestId, turnId: request.spawn.turn, status: state.status ?? "done" };
      return { messages: [row, ...state.replies], active: state.active, queued: state.queued };
    }
    if (method === "GET" && path === thread + "/subagents") return state?.children ?? [];
    if (method === "GET" && path === thread + "/trace?turn=" + encodeURIComponent(request.spawn.turn)) return { observations: state.observations };
    return other(path, method, body);
  };
}

test("staging 子任务成功回报但缺少标记时立即诊断底层工具错误并脱敏", async () => {
  const id = randomUUID(), secret = "synthetic-secret", raw = "网页回复原文 " + secret;
  const api = stagingApi((n, { child, spawn, wake }) => {
    assert.equal(n, 1);
    const tool = { kind: "tool", actor: child.id, status: "error" };
    return { observations: [spawn, { ...tool, label: "codemode", callId: "outer" },
      { ...tool, label: "bash", callId: "inner", parentCall: "outer", id }, wake], replies: [reply(wake.turn, raw)] };
  }, (path, method) => {
    assert.equal(method, "GET");
    assert.equal(path, "/admin/tools/" + id);
    return { result: { text: "sandbox_unavailable: " + secret } };
  });
  await assert.rejects(delegate(api, sandboxId, "test", wait, options), error => {
    assert.match(error.message, /阶段=child_tool，工具=bash，错误=sandbox_unavailable/);
    assert.doesNotMatch(error.message, /synthetic-secret|网页回复原文/);
    return true;
  });
  const noFailure = stagingApi((n, { wake }) => {
    assert.equal(n, 1);
    return { replies: [reply(wake.turn, raw)] };
  });
  await assert.rejects(delegate(noFailure, sandboxId, "test", wait, options), /阶段=reply_format/);
});

test("staging 忽略回报之后其他回合的有效标记，仅等待本次回报回合", async () => {
  const foreign = reply("turn:other", "Jaaaaaaaaaaaaaaaa");
  const api = stagingApi((n, { wake }) => ({ replies: n === 1 ? [foreign] : [foreign, reply(wake.turn, "J0123456789abcdef")] }));
  assert.equal(await delegate(api, sandboxId, "test", wait, options), "0123456789abcdef");
  const missing = stagingApi(() => ({ replies: [foreign] }));
  await assert.rejects(delegate(missing, sandboxId, "test", wait, options), { message: "未收到本次子任务的网页回报" });
});

test("staging 等待延迟派发、回报和网页回复，跳过进度通知和运行中的回合", async () => {
  let polls = 0;
  const api = stagingApi((n, { child, spawn, wake }) => {
    polls++;
    const turn = { kind: "turn", actor: "thread", turn: spawn.turn, status: "done" };
    if (n === 1) return { status: "running", observations: [{ ...turn, kind: "model", status: "running" }], children: [] };
    if (n === 2) return { observations: [turn], children: [] };
    if (n === 3) return { observations: [turn, spawn], children: [{ ...child, status: "running", lastReportAt: null }] };
    if (n === 4) return { observations: [turn, spawn], children: [{ ...child, lastReportAt: null }] };
    const watch = { ...wake, turn: "turn:watch", dispatch: "subagent-report:" + child.id + ":watch-progress@1" };
    const observations = [turn, spawn, watch], replies = [reply(watch.turn, "Jaaaaaaaaaaaaaaaa")];
    if (n === 6) observations.push({ ...wake, kind: "model", status: "running" });
    if (n === 7) observations.push(wake);
    if (n >= 6) replies.push(reply(wake.turn, n === 6 ? "Jbbbbbbbbbbbbbbbb" : "Jfedcba9876543210"));
    return { observations, replies, children: [{ ...child, id: "other", status: "failed" }, child] };
  });
  assert.equal(await delegate(api, sandboxId, "test", wait, options), "fedcba9876543210");
  assert.equal(polls, 7);
});

test("staging LayerFS 重启后由新子任务读回并校验 SHA-256，验收结束清理沙箱", async () => {
  const workspace = thread + "/workspace", query = "?sandboxId=" + encodeURIComponent(sandboxId);
  const value = "0123456789abcdef", digest = createHash("sha256").update(Buffer.from(value, "hex")).digest("hex").slice(0, 16);
  for (const readBack of [value, "0000000000000000"]) {
    const steps = [];
    let stopped = false;
    const api = stagingApi((n, { text, wake }) => {
      assert.equal(n, 1);
      assert.ok(text.includes(`sandboxId="${sandboxId}"`));
      assert.match(text, stopped ? /check\.bin.*read_bytes/ : /check\.bin.*write_bytes.*sha256/);
      steps.push(stopped ? "read" : "write");
      return { replies: [reply(wake.turn, "J" + (stopped ? readBack : digest))] };
    }, (path, method, body) => {
      if (method === "POST" && path === workspace + "/resources") {
        steps.push("create");
        return { ...body, id: sandboxId, isDefault: false };
      }
      if (method === "GET" && path === workspace + query) {
        steps.push("state");
        return { storage: "layerfs", layerfs: { configured: true, bytes: 8 }, container: stopped ? "stopped" : "running" };
      }
      if (method === "POST" && path === workspace + "/reset-runtime" + query) {
        steps.push("reset");
        stopped = true;
        return {};
      }
      assert.equal(method, "DELETE");
      assert.equal(path, workspace + "/resources/" + sandboxId);
      steps.push("delete");
      return { deleted: true };
    });
    const run = verifyLayerfsSmoke(api, wait, options);
    if (readBack === value) await run;
    else await assert.rejects(run, { code: "ERR_ASSERTION", expected: digest });
    assert.deepEqual(steps, ["create", "write", "state", "reset", "state", "read", "delete"]);
  }
});

const { runLogin } = await import("data:text/javascript;base64," + Buffer.from(CHATGPT_HELPER).toString("base64"));
for (const status of ["ready", "catalog_pending"]) {
  test("ChatGPT 本机助手收回调并保存授权：" + status, async () => {
    const ticket = "a".repeat(43), calls = [];
    let redirectUri, callbackTask;
    const result = await runLogin({
      origin: "https://agent.example", ticket,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith("/bridge/begin")) {
          redirectUri = "http://localhost:" + JSON.parse(options.body).port + "/auth/callback";
          return Response.json({ url: "https://auth.openai.com/oauth/authorize?state=test-state", redirectUri, state: "test-state", verifier: "test-verifier", clientId: "app_EMoamEEZ73f0CkXaXp7hrann" });
        }
        if (url.endsWith("/oauth/token")) return Response.json({ access_token: "secret-access", refresh_token: "secret-refresh" });
        if (url.endsWith("/bridge/complete")) return Response.json({ email: "owner@example.test", accountId: "account", status });
        throw new Error("unexpected endpoint");
      },
      launch: async () => {
        assert.equal((await fetch(redirectUri + "?state=wrong&code=x")).status, 400);
        callbackTask = fetch(redirectUri + "?state=test-state&code=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann").then(r => r.text());
      },
    });
    assert.equal(result.status, status);
    assert.match(await callbackTask, status === "ready" ? /授权完成/ : /授权已保存.*无需重新登录/);
    const tokenCall = calls.find(c => c.url.endsWith("/oauth/token"));
    assert.equal(tokenCall.options.body.get("code_verifier"), "test-verifier");
    assert.equal(calls.at(-1).options.headers.Authorization, "Bearer " + ticket);
    await assert.rejects(fetch(redirectUri));
  });
}

test("E2E 三环境配置解析隔离 local/staging/prod 并对 prod 启用强制只读守卫", () => {
  const sha = "a".repeat(40);
  const local = resolveE2ETarget({
    JOULE_E2E_LOCAL_ORIGIN: "http://127.0.0.1:8787",
    STAGING_ADMIN_TOKEN: "local-secret-token",
    JOULE_E2E_COMMIT: sha,
  });
  assert.equal(local.tier, "local");
  assert.equal(local.readOnly, false);
  assert.equal(local.workers, 1);
  assert.deepEqual(local.tests, ["tests/joule.e2e.ts", "tests/admin-console.e2e.ts"]);

  assert.throws(() => resolveE2ETarget({
    JOULE_E2E_ENV: "local",
    JOULE_E2E_LOCAL_ORIGIN: "https://joule-staging.spcdts.dev",
    STAGING_ADMIN_TOKEN: "local-secret-token",
    JOULE_E2E_COMMIT: sha,
  }), /127\.0\.0\.1/);

  const staging = resolveE2ETarget({
    STAGING_ADMIN_TOKEN: "staging-secret-token",
    JOULE_E2E_COMMIT: sha,
  });
  assert.equal(staging.tier, "staging");
  assert.equal(staging.origin, "https://joule-staging.spcdts.dev");
  assert.equal(staging.readOnly, false);
  assert.deepEqual(staging.tests, ["tests/joule.e2e.ts", "tests/staging.e2e.ts"]);

  assert.throws(() => resolveE2ETarget({
    JOULE_E2E_ENV: "staging",
    JOULE_E2E_LOCAL_ORIGIN: "http://127.0.0.1:8787",
    STAGING_ADMIN_TOKEN: "staging-secret-token",
    JOULE_E2E_COMMIT: sha,
  }), /禁止传入本地回环地址/);

  const prodPublicOnly = resolveE2ETarget({
    JOULE_E2E_ENV: "prod",
    JOULE_E2E_COMMIT: sha,
  });
  assert.equal(prodPublicOnly.tier, "prod");
  assert.equal(prodPublicOnly.origin, "https://agent.spcdts.dev");
  assert.equal(prodPublicOnly.readOnly, true);
  assert.equal(prodPublicOnly.hasAdminToken, false);
  assert.deepEqual(prodPublicOnly.tests, ["tests/prod-verify.e2e.ts"]);

  assert.throws(() => resolveE2ETarget({
    JOULE_E2E_ENV: "prod",
    JOULE_E2E_REQUIRE_AUTH: "1",
    JOULE_E2E_COMMIT: sha,
  }), /PROD_ADMIN_TOKEN/);

  const prodAuthed = resolveE2ETarget({
    JOULE_E2E_ENV: "prod",
    PROD_ADMIN_TOKEN: "prod-readonly-token",
    JOULE_E2E_COMMIT: sha,
  });
  assert.equal(prodAuthed.hasAdminToken, true);
  assert.equal(prodAuthed.readOnly, true);

  assert.equal(isAllowedReadOnlyRequest("GET", "/admin/health"), true);
  assert.equal(isAllowedReadOnlyRequest("HEAD", "/healthz"), true);
  assert.equal(isAllowedReadOnlyRequest("POST", "/admin/session"), true);
  assert.equal(isAllowedReadOnlyRequest("DELETE", "/admin/session"), true);
  assert.equal(isAllowedReadOnlyRequest("POST", "/admin/live/ticket"), true);
  assert.equal(isAllowedReadOnlyRequest("POST", "/admin/threads/owner/chat"), false);
  assert.equal(isAllowedReadOnlyRequest("PUT", "/admin/tool-policy"), false);
  assert.equal(isAllowedReadOnlyRequest("DELETE", "/admin/mind/memories/11111111-1111-4111-8111-111111111111"), false);
  assert.equal(isAllowedReadOnlyRequest("GET", "https://evil.example/admin/health", "https://agent.spcdts.dev"), false);
  assert.equal(isAllowedReadOnlyRequest("POST", "https://evil.example/admin/session", "https://agent.spcdts.dev"), false);

  assert.doesNotThrow(() => assertAllowedE2ERequest("POST", "/admin/threads/owner/chat", { readOnly: false }));
  assert.doesNotThrow(() => assertAllowedE2ERequest("POST", "/admin/live/ticket", { readOnly: true }));
  assert.throws(() => assertAllowedE2ERequest("GET", "https://evil.example/admin/health", { readOnly: true, origin: "https://agent.spcdts.dev" }), /生产只读验收禁止写请求/);
  assert.throws(() => assertAllowedE2ERequest("POST", "/admin/threads/owner/chat", { readOnly: true }), /生产只读验收禁止写请求/);
  assert.throws(() => assertAllowedE2ERequest("PUT", "/admin/settings", { readOnly: true }), /生产只读验收禁止写请求/);
});

test("管理台预加载清单覆盖首屏与已认证启动静态闭包且排除按需加载模块分块", async () => {
  assert.equal(ADMIN_PRELOAD_PATHS[0], ADMIN_ENTRY_PATH);
  assert.ok(ADMIN_PRELOAD_PATHS.some(p => /^\/admin\/chunks\/d7-pixel-[A-Z0-9]+\.js$/.test(p)));
  assert.ok(ADMIN_AUTH_PRELOAD_PATHS.some(p => /^\/admin\/chunks\/d7-app-[A-Z0-9]+\.js$/.test(p)));
  for (const p of ADMIN_AUTH_PRELOAD_PATHS) {
    assert.equal(ADMIN_PRELOAD_PATHS.includes(p), false);
  }

  const htmlPreloads = [...ADMIN_PAGE_HTML.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map(m => m[1]);
  assert.deepEqual(htmlPreloads, ADMIN_PRELOAD_PATHS);

  let unauthBytes = 0;
  for (const p of ADMIN_PRELOAD_PATHS) {
    const code = await readFile(new URL(`../public${p}`, import.meta.url));
    unauthBytes += code.byteLength;
  }
  assert.ok(unauthBytes < 80 * 1024);

  const combined = new Set([...ADMIN_PRELOAD_PATHS, ...ADMIN_AUTH_PRELOAD_PATHS]);
  const lazyPrefixes = ["chat-", "model-", "usage-", "qq-", "memory-", "events-", "cron-", "sandbox-", "mcp-", "proposals-", "diag-"];
  for (const prefix of lazyPrefixes) {
    assert.ok(ADMIN_ASSET_PATHS.some(p => p.startsWith(`/admin/chunks/${prefix}`)));
    assert.equal([...combined].some(p => p.startsWith(`/admin/chunks/${prefix}`)), false);
  }

  const resolvePublicImport = (fromPath, relSpec) => new URL(relSpec, `https://joule.local${fromPath}`).pathname;
  for (const preloadPath of combined) {
    const js = await readFile(new URL(`../public${preloadPath}`, import.meta.url), "utf8");
    const staticImports = [
      ...[...js.matchAll(/\bfrom\s*["'](\.[^"']+)["']/g)].map(m => m[1]),
      ...[...js.matchAll(/(?:^|[;{}])\s*import\s*["'](\.[^"']+)["']/g)].map(m => m[1]),
    ];
    for (const spec of staticImports) {
      const target = resolvePublicImport(preloadPath, spec);
      assert.ok(combined.has(target), `${preloadPath} 的静态依赖 ${target} 未纳入预加载闭包`);
    }
  }
});
