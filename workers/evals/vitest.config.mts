import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { localSubscription } from "./local-codex.mjs";
import { modelGateway } from "./gateway.mjs";

const { EVAL_CASE, EVAL_PROFILE, EVAL_RAW, EVAL_MODEL, EVAL_MAX_CALLS } = process.env;
if (!EVAL_RAW || !EVAL_CASE || !EVAL_PROFILE) throw Error("请通过 npm run eval 启动");
const codex = EVAL_PROFILE === "codex", live = codex || EVAL_PROFILE === "live", maxCalls = Number(EVAL_MAX_CALLS);
const gateway = modelGateway({
  live,
  model: EVAL_MODEL,
  key: process.env.EVAL_DEEPSEEK_KEY,
  maxCalls,
  subscription: codex ? localSubscription : undefined,
});
// 只取测试部署描述的本地绑定，不让 Wrangler 自动载入 checkout 中的 .dev.vars。
const local = parse(await readFile(new URL("../wrangler.test.jsonc", import.meta.url), "utf8"));
export default defineConfig({
  envDir: false,
  resolve: {
    alias: [{
      find: "./providers/faux",
      replacement: fileURLToPath(new URL("../test/fixtures/models-faux.ts", import.meta.url)),
    }],
  },
  plugins: [cloudflareTest({
    main: fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    miniflare: {
      modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm", "**/*.wasm?module"] }],
      compatibilityDate: local.compatibility_date,
      compatibilityFlags: local.compatibility_flags,
      r2Buckets: local.r2_buckets.map((r: { binding: string }) => r.binding),
      durableObjects: Object.fromEntries(
        local.durable_objects.bindings.map((
          d: { name: string; class_name: string },
        ) => [d.name, { className: d.class_name, useSQLite: true }]),
      ),
      bindings: {
        ...local.vars,
        PUBLIC_ORIGIN: "https://test",
        ADMIN_TOKEN: "eval-only",
        OAUTH_STORE_KEY: "01".repeat(32),
        NAPCAT_TOKEN: "t",
        QQ_OWNER: "10000001",
        MEMORY_EXTRACT_NAMESPACES: "",
        MODEL_PROVIDER: codex ? "openai-codex" : live ? "deepseek" : "faux",
        MODEL_ID: live ? EVAL_MODEL : "test",
        EVAL_CODEX_MODEL: codex ? process.env.EVAL_CODEX_MODEL : "",
        DEEPSEEK_API_KEY: EVAL_PROFILE === "live" ? "eval-placeholder" : "",
        EVAL_CASE,
        EVAL_CONTRACT: process.env.EVAL_CONTRACT ?? "",
        EVAL_PROFILE,
        EVAL_MAX_CALLS: maxCalls,
      },
      outboundService: gateway.fetch,
      serviceBindings: {
        EVAL_SINK: async (request) => {
          const snapshot = await request.json();
          const result = {
            ...snapshot,
            gatewayCalls: gateway.calls(),
            ...(gateway.exhausted()
              ? { execution: "budget" }
              : gateway.problem()
              ? { execution: "environment", diagnostic: gateway.problem() }
              : {}),
          };
          await writeFile(EVAL_RAW + ".tmp", JSON.stringify(result, null, 2), { flag: "wx" });
          await rename(EVAL_RAW + ".tmp", EVAL_RAW);
          return new Response("ok");
        },
      },
    },
  })],
  test: { include: ["evals/trial.eval.ts"], testTimeout: codex ? 195_000 : live ? 95_000 : 20_000, maxWorkers: 1 },
});
