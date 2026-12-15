import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "jsonc-parser";
import { inSandbox } from "../../e2e/staging-smoke.mjs";
import { ensureCloudflareClient } from "../scripts/cloudflare-client.mjs";
import { deploymentConfig, stagingLayerfsSecrets } from "../scripts/deploy.mjs";
import { bundleModule } from "./browser-harness.mjs";

const { CHATGPT_HELPER, MCP_CONFIG } = await bundleModule(
  { contents: 'export { CHATGPT_HELPER } from "./src/admin/routes.ts"; export { MCP_CONFIG } from "./src/mcp/config.ts";' },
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
  assert.equal(config.vars.SANDBOX_COLD_TIMING, undefined);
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
  for (const key of Object.keys(layerfs.build_vars)) {
    assert.ok(declaredArgs.has(key), `Dockerfile.layerfs 缺少 ARG ${key}`);
  }
  assert.match(dockerfile, /^ARG\s+LAYERFS_BUILD_DIRTY=false\b/m);
  const commitBuild = dockerfile.match(/if \[ -n "\$\{LAYERFS_BUILD_COMMIT:-\}" \]; then([\s\S]*?)\n\s*else\b/)?.[1] ?? "";
  const cargoStatement = commitBuild.replace(/\\\r?\n/g, " ").split(";").find(stmt => /\bcargo\s+build\b/.test(stmt)) ?? "";
  assert.match(cargoStatement, /\bLAYERFS_BUILD_DIRTY=false\b/);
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
