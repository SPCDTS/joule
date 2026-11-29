import { env, runInDurableObject } from "cloudflare:test";
import { CODEX_CLIENT_ID, CODEX_PROVIDER, type CodexCatalogEntry } from "../src/models/providers/codex";

// 让 Joule 的生产 provider、模型目录和 SSE 处理照常运行。真实订阅只由 Node 网关持有。
export async function seedCodexModel(entry: CodexCatalogEntry) {
  const registry = env.REGISTRY.getByName("main"), account = "eval-local";
  await runInDurableObject(registry, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO chatgpt_accounts (id,client_id,subject,created_at) VALUES (?,?,?,?)",
      account,
      CODEX_CLIENT_ID,
      account,
      Date.now(),
    );
    state.storage.sql.exec("INSERT INTO chatgpt_state (key,value) VALUES ('active',?)", account);
  });
  const payload = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }));
  const cred = {
    type: "oauth" as const,
    flow: "codex-native",
    accountId: account,
    access: "eval." + payload + ".eval",
    refresh: "eval",
    expires: Date.now() + 3600000,
    clientId: CODEX_CLIENT_ID,
    subject: account,
    idToken: "eval",
    hostId: "eval",
    scope: "openid",
    catalog: [entry],
  };
  const lease = await registry.credentialAcquire(CODEX_PROVIDER);
  await registry.credentialSettle(CODEX_PROVIDER, lease.lease, lease.updatedAt, cred);
}
