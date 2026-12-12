import { execFileSync, spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const rootUrl = new URL("../", import.meta.url);
const root = fileURLToPath(rootUrl);
process.chdir(root);

const port = Number(process.env.JOULE_DEV_PORT || 8788);
const token = process.env.JOULE_DEV_TOKEN || "joule-dev";
const keepState = process.argv.includes("--keep-state");

execFileSync("npm", ["run", "build:admin"], { stdio: "inherit" });

const commit = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "dev";
  }
})();

const config = parse(await readFile("wrangler.test.jsonc", "utf8"));
const configPath = ".wrangler-e2e-mock-dev.json";
const persistDir = ".wrangler/mock-dev-state";

config.main = "scripts/dev-mock-entry.ts";
config.alias = { "./providers/faux": "./scripts/dev-mock-faux.ts" };
config.triggers = { crons: [] };
delete config.send_email;
config.vars = {
  ...config.vars,
  PUBLIC_ORIGIN: "https://agent.spcdts.dev",
  ADMIN_TOKEN: token,
  OAUTH_STORE_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  NAPCAT_TOKEN: "mock-napcat-token",
  QQ_OWNER: "2840917761",
  QQ_ALLOW_GROUPS: "904182730,618442910",
  QQ_ALLOW_USERS: "2840917761,1938472610",
  MODEL_PROVIDER: "faux",
  MODEL_ID: "gpt-5.3-codex",
  JOULE_COMMIT: commit,
};

if (!keepState) {
  await rm(persistDir, { recursive: true, force: true });
}
await writeFile(configPath, JSON.stringify(config, null, 2));

const wranglerBin = "./node_modules/.bin/wrangler";
const child = spawn(
  wranglerBin,
  [
    "dev",
    "--config",
    configPath,
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--env-file",
    "/dev/null",
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--log-level",
    "info",
  ],
  { stdio: "inherit" },
);

let exiting = false;
async function cleanup(sig) {
  if (exiting) return;
  exiting = true;
  if (child.exitCode === null) {
    child.kill(sig || "SIGTERM");
    await new Promise((r) => setTimeout(r, 400));
  }
  await rm(configPath, { force: true }).catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void cleanup("SIGINT"));
process.on("SIGTERM", () => void cleanup("SIGTERM"));
child.once("exit", async (code) => {
  await rm(configPath, { force: true }).catch(() => {});
  if (!exiting) process.exit(code ?? 1);
});

const origin = `http://127.0.0.1:${port}`;
const deadline = Date.now() + 30_000;
while (Date.now() < deadline) {
  if (child.exitCode !== null) {
    throw new Error(`wrangler dev exited early with code ${child.exitCode}`);
  }
  try {
    const res = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) break;
  } catch {
    // Still booting
  }
  await new Promise((r) => setTimeout(r, 350));
}

const healthCheck = await fetch(`${origin}/healthz`).catch(() => null);
if (!healthCheck?.ok) {
  await cleanup("SIGTERM");
  throw new Error("Timed out waiting for wrangler dev /healthz");
}

const joulePng = await readFile("../site/joule.png").catch(() => null);
const seedRes = await fetch(`${origin}/__dev/seed`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify(joulePng ? { joulePngBase64: joulePng.toString("base64") } : {}),
});
if (!seedRes.ok) {
  const errText = await seedRes.text().catch(() => "");
  await cleanup("SIGTERM");
  throw new Error(`/__dev/seed failed: ${seedRes.status} ${errText}`);
}

console.log(`READY ${origin}/admin/ (token: ${token})`);
