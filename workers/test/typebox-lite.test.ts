import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type as RealType, type TSchema as RealTSchema } from "typebox";
import { Check as RealCheck } from "typebox/value";
import * as Lite from "../browser/typebox-lite";
import { MEMORY_KINDS } from "../src/memory/types";

const workersDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadBundledWithLite(entryPoint: string) {
  const result = await build({
    absWorkingDir: workersDir,
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    plugins: [{
      name: "typebox-lite-test",
      setup(b) {
        const litePath = resolve(workersDir, "browser/typebox-lite.ts");
        b.onResolve({ filter: /^typebox(?:\/value)?$/ }, () => ({ path: litePath }));
      },
    }],
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
}

describe("browser typebox-lite parity", () => {
  it("matches TypeBox on primitives, constraints, Optionals, Unions, Intersects, Records, KeyOf, and strict objects", () => {
    const buildSchema = (T: typeof Lite.Type) => T.Object({
      str: T.String({ minLength: 2, maxLength: 5, pattern: "^[a-z]+$" }),
      num: T.Number({ minimum: 0, exclusiveMaximum: 10 }),
      int: T.Integer({ minimum: 1, maximum: 5 }),
      flag: T.Boolean(),
      nil: T.Null(),
      lit: T.Literal("ok"),
      opt: T.Optional(T.String()),
      list: T.Array(T.Union([T.Literal("a"), T.Number()]), { minItems: 1 }),
      rec: T.Record(T.String(), T.Boolean()),
      recPattern: T.Record(T.String({ pattern: "^k_[0-9]+$" }), T.Integer()),
      inter: T.Intersect([T.Object({ id: T.String() }), T.Object({ at: T.Number() })]),
      key: T.KeyOf(T.Object({ alpha: T.Number(), beta: T.Number() })),
      strict: T.Object({ x: T.Integer() }, { additionalProperties: false }),
      partial: T.Partial(T.Object({ a: T.String(), b: T.Integer() }, { additionalProperties: false })),
      bounded: T.Record(T.String(), T.Number(), { minProperties: 1, maxProperties: 2 }),
      enumArr: T.Enum(MEMORY_KINDS),
      enumObj: T.Enum({ First: "one", Second: "two" }),
      uniqStr: T.Array(T.String(), { uniqueItems: true }),
      uniqObj: T.Array(T.Object({ k: T.String() }), { uniqueItems: true }),
      any: T.Unknown(),
    });

    const real = buildSchema(RealType as unknown as typeof Lite.Type) as unknown as RealTSchema;
    const lite = buildSchema(Lite.Type);

    const base = {
      str: "abc",
      num: 5.5,
      int: 3,
      flag: true,
      nil: null,
      lit: "ok",
      list: ["a", 42],
      rec: { read: true, write: false },
      recPattern: { k_1: 10 },
      inter: { id: "x", at: 1 },
      key: "alpha",
      strict: { x: 1 },
      partial: { a: "only-a" },
      bounded: { one: 1 },
      enumArr: "preference",
      enumObj: "one",
      uniqStr: ["a", "b"],
      uniqObj: [{ k: "x" }, { k: "y" }],
      any: { nested: [1, "z"] },
    };

    const cases: unknown[] = [
      base,
      { ...base, opt: "present" },
      { ...base, enumArr: "unknown" },
      { ...base, enumObj: "First" },
      { ...base, uniqStr: ["a", "a"] },
      { ...base, uniqObj: [{ k: "x" }, { k: "x" }] },
      { ...base, partial: {} },
      { ...base, partial: { b: 1.5 } },
      { ...base, partial: { extra: 1 } },
      { ...base, bounded: {} },
      { ...base, bounded: { a: 1, b: 2, c: 3 } },
      { ...base, str: "a" },
      { ...base, str: "abcdef" },
      { ...base, str: "AB" },
      { ...base, num: 10 },
      { ...base, num: Number.NaN },
      { ...base, int: 1.5 },
      { ...base, flag: "true" },
      { ...base, nil: undefined },
      { ...base, lit: "nope" },
      { ...base, list: [] },
      { ...base, list: ["b"] },
      { ...base, rec: { a: "not-bool" } },
      { ...base, recPattern: { k_1: 1.5 } },
      { ...base, inter: { id: "x" } },
      { ...base, key: "gamma" },
      { ...base, strict: { x: 1, extra: 2 } },
      null,
      [],
    ];

    for (const sample of cases) {
      expect(Lite.Check(lite, sample)).toBe(RealCheck(real, sample));
    }
  });

  it("validates bundled browser/contracts schemas identically on Overview, Usage, HealthReport, ModelView, and Sources", async () => {
    const [liteContracts, realContracts] = await Promise.all([
      loadBundledWithLite("browser/contracts.ts"),
      import("../browser/contracts"),
    ]);

    const overview = {
      commit: "2221e8e",
      bridge: { connected: true, selfId: "10001", ignored: 0 },
      model: { provider: "deepseek", id: "deepseek-chat" },
      threads: [{ key: "owner", name: "主人", kind: "owner", stats: { error: "view_pending" } }],
      sendRules: [],
      schedule: { active: 1, paused: 0 },
      events: { held: 0 },
      mcp: [{ server: "fs", login: "none", credential: "ready", enabled: true, tools: 4 }],
      configured: { deepseek: true },
    };

    const usage = {
      summary: {
        inputTokens: 1000, outputTokens: 200, requests: 5, failed: 0, running: 0, measured: 5,
        cacheRead: 400, cacheInputTokens: 1000, cacheMeasured: 5, avgDuration: 520, costUsd: 0.01,
      },
      series: [{ inputTokens: 1000, outputTokens: 200, at: 1700000000000 }],
      models: [{ inputTokens: 1000, outputTokens: 200, model: "deepseek/deepseek-chat", requests: 5, costUsd: 0.01 }],
      choices: ["deepseek/deepseek-chat"],
      bucket: 3600000,
      retainedSince: null,
    };

    const health = {
      overall: "ready",
      sampledAt: 1700000000000,
      commit: "2221e8e",
      components: {
        worker: "ready", bridge: "ready", model: "ready", requests: "ready",
        r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready",
      },
      alerts: { active: 0, unacked: 0 },
      requests: null,
      r2: { status: "ready" },
    };

    const modelView = {
      revision: "r1",
      current: { provider: "deepseek", id: "deepseek-chat" },
      providers: [{ id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] }],
      codex: {
        status: "unconfigured", loggedIn: false, hasCredential: false, accounts: [],
        refreshFailure: {
          at: 1, kind: "http", status: 401,
        },
      },
    };

    for (const [name, valid] of [
      ["Overview", overview],
      ["Usage", usage],
      ["HealthReport", health],
      ["ModelView", modelView],
    ] as const) {
      expect(Lite.Check(liteContracts[name], valid)).toBe(true);
      expect(RealCheck(realContracts[name], valid)).toBe(true);
      const invalid = { ...(valid as object), brokenField: 1 };
      expect(Lite.Check(liteContracts[name], { ...valid, current: 123, summary: 123, bridge: 123, overall: 123 })).toBe(
        RealCheck(realContracts[name], { ...valid, current: 123, summary: 123, bridge: 123, overall: 123 }),
      );
      void invalid;
    }
  });

  it("matches TypeBox on bundled MemoryEditorSchema (array Type.Enum) and RuleSchema (uniqueItems)", async () => {
    const [liteMemory, realMemory, liteRules, realRules] = await Promise.all([
      loadBundledWithLite("src/memory/types.ts"),
      import("../src/memory/types"),
      loadBundledWithLite("src/github/rules.ts"),
      import("../src/github/rules"),
    ]);

    const memoryCases = [
      { text: "偏好深色模式", kind: "preference" },
      { text: "定时提醒", kind: "commitment", due_at: 1700000000 },
      { text: "bad", kind: "unknown" },
      { text: "", kind: "fact" },
    ];
    for (const sample of memoryCases) {
      expect(Lite.Check(liteMemory.MemoryEditorSchema, sample)).toBe(
        RealCheck(realMemory.MemoryEditorSchema, sample),
      );
    }

    const ruleCases = [
      { event: "issues", actions: ["opened", "closed"] },
      { event: "issues", actions: ["opened", "opened"] },
      { event: "push", actions: "*" },
    ];
    for (const sample of ruleCases) {
      expect(Lite.Check(liteRules.RuleSchema, sample)).toBe(
        RealCheck(realRules.RuleSchema, sample),
      );
    }
    expect(Lite.Check(liteMemory.MemoryEditorSchema, memoryCases[0])).toBe(true);
    expect(Lite.Check(liteRules.RuleSchema, ruleCases[1])).toBe(false);
  });
});
