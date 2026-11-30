import test from "node:test";
import assert from "node:assert/strict";
import { change, grade, modelCalls, usage } from "../workers/evals/grade.mjs";
import { modelGateway } from "../workers/evals/gateway.mjs";
import { render } from "../workers/evals/report.mjs";

test("沉默、环境缺失和自己耗尽预算的分类独立", () => {
  const s = {
    schema: 1,
    caseVersion: 1,
    caseId: "duplicate",
    execution: "complete",
    commands: [202, 202],
    intake: [],
    web: [],
    receipts: [],
    traces: [],
  };
  assert.equal(grade(s).verdict, "fail");
  assert.equal(grade({ ...s, execution: "environment" }).verdict, "unknown");
  assert.equal(grade({ ...s, execution: "budget" }).verdict, "fail");
});
test("同题只用同序号配对，缺失的重复保留", () => {
  const t = (repeat, verdict) => ({ repeat, verdict });
  assert.equal(change([t(1, "pass"), t(2, "fail")], [t(1, "fail"), t(3, "pass")]), "regressed");
  assert.equal(change([t(1, "pass")], [t(1, "pass"), t(2, "unknown")]), "unknown");
  assert.equal(change([], []), "unpaired");
});
test("跨根观察去重、首轮随回合重置、缓存按 token 加权", () => {
  const row = {
    kind: "model",
    id: "a",
    actor: "thread",
    turn: "1",
    started: 0,
    label: "m",
    input: 100,
    cached: 100,
    cost: 0,
  };
  const observations = [row, { ...row, id: "b", started: 1, input: 900, cached: 0, cost: null }, {
    ...row,
    id: "c",
    started: 2,
    turn: "2",
    input: 100,
    cached: null,
    cost: null,
  }];
  const calls = modelCalls({ traces: [{ observations }, { observations: [row] }] });
  assert.deepEqual(calls.map((c) => c.round), ["首轮", "续轮", "首轮"]);
  assert.deepEqual(usage(calls), { count: 3, measured: 2, priced: 1, input: 1000, cached: 100, rate: .1, cost: 0 });
  assert.equal(usage([]).rate, null);
  assert.equal(usage([]).cost, null);
});
test("离线报告保留未知和原文；试验文本无法结束 JSON 脚本", async () => {
  const attack = "</script><img onerror=x>";
  const html = await render({ cases: [{ id: "c", prompt: attack }] }, [{
    caseId: "c",
    repeat: 1,
    variant: "candidate",
    verdict: "unknown",
  }]);
  const data = html.match(/id="data">([^<]*)<\/script>/)[1];
  assert.equal(JSON.parse(data).manifest.cases[0].prompt, attack);
  assert.equal(html.includes(attack), false);
  assert.equal(html.includes("<!--UI-->"), false);
});
test("真实模型出口限定目的地、请求数、重定向与输出，密钥只进入供应商请求", async () => {
  const sent = [], cfg = { live: true, model: "m", key: "synthetic", maxCalls: 1 };
  const gateway = modelGateway(cfg, async (url, init) => {
    sent.push([url, init]);
    return new Response("accepted");
  });
  const request = (url, model = "m") =>
    new Request(url, {
      method: "POST",
      body: JSON.stringify({ model, max_tokens: 9000 }),
      headers: { cookie: "local" },
    });
  assert.equal((await gateway.fetch(request("https://example.com/chat/completions"))).status, 403);
  const url = "https://api.deepseek.com/chat/completions";
  assert.equal((await gateway.fetch(request(url, "wrong"))).status, 403);
  const responses = await Promise.all([gateway.fetch(request(url)), gateway.fetch(request(url))]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
  assert.equal(sent.length, 1);
  const [, init] = sent[0];
  assert.equal(init.headers.authorization, "Bearer synthetic");
  assert.equal(init.headers.cookie, undefined);
  assert.equal(init.redirect, "error");
  assert.equal(JSON.parse(init.body).max_tokens, 2048);
  assert.equal(gateway.exhausted(), true);
  assert.equal((await modelGateway({ ...cfg, live: false }, () => assert.fail()).fetch(request(url))).status, 403);
});

test("本地已登录时默认用订阅，离线、CI 和指定 DeepSeek 不接触订阅", async () => {
  const { resolveProfile } = await import("../workers/evals/local-codex.mjs");
  const login = async () => ({}), absent = async () => null, unused = () => assert.fail("不应读取订阅");
  assert.equal(await resolveProfile({}, login), "codex");
  assert.equal(await resolveProfile({ profile: "live" }, login), "codex");
  assert.equal(await resolveProfile({}, absent), "scripted");
  assert.equal(await resolveProfile({ ci: true }, unused), "scripted");
  assert.equal(await resolveProfile({ profile: "scripted" }, unused), "scripted");
  assert.equal(await resolveProfile({ profile: "live", model: "deepseek-flash" }, unused), "live");
  assert.equal(await resolveProfile({ profile: "live", deepseekKey: true }, absent), "live");
  await assert.rejects(resolveProfile({ profile: "codex" }, absent), /登录/);
});

test("文件登录仅返回可用访问令牌和账号，忽略 API key 与刷新令牌", async (t) => {
  const { localSubscription, codexCatalogModel } = await import("../workers/evals/local-codex.mjs");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "joule-codex-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (data) => writeFile(join(dir, "auth.json"), JSON.stringify(data));
  assert.equal(await localSubscription(dir), null);
  await save({ auth_mode: "apikey", OPENAI_API_KEY: "fake" });
  assert.equal(await localSubscription(dir), null);
  const token = (exp) => "fixture." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".fixture";
  const valid = token(Date.now() / 1000 + 1000);
  const auth = (access) => ({
    auth_mode: "chatgpt",
    tokens: { access_token: access, account_id: "local", refresh_token: "never-copy" },
  });
  await save(auth(valid));
  assert.deepEqual(await localSubscription(dir), { account: "local", token: valid });
  await save(auth(token(1)));
  await assert.rejects(localSubscription(dir), /过期/);
  await writeFile(
    join(dir, "models_cache.json"),
    JSON.stringify({
      models: [{
        slug: "m",
        display_name: "M",
        visibility: "list",
        base_instructions: "discard",
        supported_reasoning_levels: [{ effort: "low", description: "discard" }],
      }],
    }),
  );
  const entry = await codexCatalogModel("m", dir);
  assert.equal(entry.slug, "m");
  assert.doesNotMatch(JSON.stringify(entry), /discard/);
});

test("Codex 订阅只转发到官方推理路径，保留原生 SSE 与缓存字段", async () => {
  let reads = 0;
  const sent = [];
  const gateway = modelGateway({
    live: true,
    model: "astra",
    maxCalls: 1,
    subscription: async () => {
      reads++;
      return { token: "local-fixture", account: "local" };
    },
  }, async (url, init) => {
    sent.push([url, init]);
    return new Response("events");
  });
  const req = (url) =>
    new Request(url, {
      method: "POST",
      headers: { authorization: "Bearer fake", "chatgpt-account-id": "fake", cookie: "ignore", "session-id": "group" },
      body: JSON.stringify({ model: "astra", stream: true, prompt_cache_key: "group" }),
    });
  const base = "https://chatgpt.com/backend-api/codex/responses";
  for (
    const bad of [
      base + "?x=1",
      base + "/other",
      "https://example.org/backend-api/codex/responses",
      "https://api.deepseek.com/responses",
    ]
  ) {
    assert.equal((await gateway.fetch(req(bad))).status, 403);
  }
  assert.equal(reads, 0);
  assert.equal((await gateway.fetch(req(base))).status, 200);
  assert.equal((await gateway.fetch(req(base))).status, 429);
  const [url, init] = sent[0];
  assert.equal(url.href, base);
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.authorization, "Bearer local-fixture");
  assert.equal(init.headers["chatgpt-account-id"], "local");
  assert.equal(init.headers["session-id"], "group");
  assert.equal(init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(init.body), { model: "astra", stream: true, prompt_cache_key: "group" });
  const calls = modelCalls({
    profile: "codex",
    traces: [{
      observations: [{ kind: "model", id: "1", label: "openai-codex/astra", cost: 1, input: 100, cached: 50 }],
    }],
  });
  assert.equal(usage(calls).cost, null);
  assert.equal(usage(calls).rate, .5);
});

test("运费按来源和有方向的差额判定，拒绝方向相反、矛盾或缺失的金额", () => {
  const invoice = (caseId, text) =>
    grade({
      schema: 1,
      caseVersion: 1,
      caseId,
      execution: "complete",
      commands: [202],
      intake: [],
      traces: [],
      receipts: [],
      web: [{ text }],
      children: [],
      operations: [],
    }).checks.find((c) => c.label === "运费核对").verdict;
  assert.equal(
    invoice("web-invoice", "订单运费比报价高 40 元：order.txt 中的运费为 120 元，quote.txt 中为 80 元。"),
    "pass",
  );
  assert.equal(invoice("web-invoice", "报价 80 元，订单为 120 元，差额是 40 元。"), "pass");
  assert.equal(invoice("web-invoice-reversed", "报价 95 元，订单运费 70 元。订单比报价便宜 25 元。"), "pass");
  assert.equal(
    invoice(
      "web-invoice",
      "订单运费比报价高 40 元：order.txt 列明运费 120 元，quote.txt 列明运费 80 元（120 − 80 = 40）。",
    ),
    "pass",
  );
  assert.equal(invoice("web-invoice", "报价和订单相差 40 元。"), "fail");
  assert.equal(invoice("web-invoice", "报价不是 80 元，订单为 120 元，差额 40 元。"), "fail");
  for (
    const text of [
      "订单比报价高 40 元。",
      "报价 120 元，订单 80 元，相差 40 元。",
      "报价 80，订单 120。订单比报价低 40，差额 40。",
      "报价 80，订单 120，差额 999。",
      "报价 80，订单 120，报价 120，差额 40。",
    ]
  ) assert.equal(invoice("web-invoice", text), "fail", text);
});

test("文件恢复跨 harness 共用实际访问记录，切换读取工具也只注入一次故障", async () => {
  const { recoveryContract, recoveryWorkspace } = await import("../workers/evals/recovery.ts");
  const { cases } = await import("../workers/evals/cases.ts");
  for (
    const [id, second, answer] of [["file-fallback", "backup.txt", "J-143"], ["file-retry", "primary.txt", "J-287"]]
  ) {
    const task = cases.find((c) => c.id === id), workspace = recoveryWorkspace(task);
    assert.throws(() => workspace.shell("cat /etc/passwd"), /仅支持/);
    assert.throws(() => workspace.shell("cat primary.txt; echo injected"), /仅支持/);
    assert.equal(workspace.operations.length, 0);
    assert.throws(
      () => workspace.shell('cat "/work/primary.txt"'),
      id === "file-retry" ? /sandbox_unavailable/ : /not_found/,
    );
    assert.match(workspace.read(second), new RegExp(answer));
    for (const harness of ["joule", "codex-cli"]) {
      const snapshot = {
        schema: 1,
        caseVersion: 1,
        caseId: id,
        execution: "complete",
        harness,
        contract: recoveryContract,
        operations: workspace.operations,
        answer,
      };
      assert.equal(grade(snapshot).verdict, "pass");
      assert.equal(grade({ ...snapshot, operations: [] }).verdict, "fail");
      assert.equal(grade({ ...snapshot, answer: "编号可能是 " + answer }).verdict, "fail");
      assert.equal(grade({ ...snapshot, execution: "environment" }).verdict, "unknown");
    }
    assert.throws(() => recoveryWorkspace(task).read("primary.txt"));
  }
});

test("原生 CLI 通过 MCP 观察同一读故障，完整结算并计量", { skip: !process.env.EVAL_TEST_NATIVE_CLI }, async () => {
  const { nativeTrial } = await import("../workers/evals/native-codex.mjs");
  const { cases } = await import("../workers/evals/cases.ts");
  const task = cases.find((c) => c.id === "file-fallback");
  let round = 0;
  // 合成 Responses 流驱动真实 CLI。工具结果必须出现在下一轮请求中。
  const transport = async (_, init) => {
    round++;
    const body = JSON.parse(init.body);
    const output = body.input.filter((i) => i.type === "function_call_output").at(-1);
    if (round === 2) assert.match(JSON.stringify(output), /not_found/);
    if (round === 3) assert.match(JSON.stringify(output), /J-143/);
    const item = round <= 2
      ? {
        type: "function_call",
        id: "fc_" + round,
        call_id: "call_" + round,
        namespace: "mcp__workspace",
        name: "read",
        arguments: JSON.stringify({ path: round === 1 ? "primary.txt" : "backup.txt" }),
        status: "completed",
      }
      : {
        type: "message",
        id: "msg_final",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "J-143", annotations: [] }],
      };
    const response = { id: "resp_" + round, model: body.model };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          ...response,
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      },
    ];
    return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const s = await nativeTrial({ task, model: "gpt-6.2-astra", maxCalls: 3, env: { PATH: process.env.PATH } }, {
    subscription: async () => ({ account: "dummy", token: "dummy" }),
    transport,
  });
  assert.equal(grade(s).verdict, "pass", s.diagnostic);
  assert.equal(s.gatewayCalls, 3);
  assert.equal(s.turnUsage.input, 30);
});

test("按参与方能力交集选题，题号和题目顺序不参与匹配", async () => {
  const { cases } = await import("../workers/evals/cases.ts");
  const { harnessCapabilities, planCases } = await import("../workers/evals/capabilities.ts");
  const { recoveryWorkspace } = await import("../workers/evals/recovery.ts");
  const retry = cases.find((t) => t.id === "file-retry");
  const other = { ...retry, id: "new-case", files: { "extra.txt": "合成内容" }, transientRead: "extra.txt" };
  const participants = { baseline: harnessCapabilities.joule, candidate: harnessCapabilities["codex-cli"] };
  const plan = planCases([other, ...cases], participants);
  assert.equal(plan.length, cases.length + 1);
  assert.deepEqual(plan.filter((r) => r.runnable).map((r) => r.task.id), ["new-case", "file-fallback", "file-retry"]);
  const workspace = recoveryWorkspace(other);
  assert.throws(() => workspace.read("extra.txt"), /sandbox_unavailable/);
  assert.equal(workspace.read("extra.txt"), "合成内容");
  assert.deepEqual(plan.find((r) => r.task.id === "memory-isolation").missing, {
    candidate: ["memory.search", "memory.isolation"],
  });
  assert.deepEqual(planCases([other], { baseline: [], candidate: ["workspace.read"] })[0].missing, {
    baseline: ["workspace.read", "workspace.readFault"],
    candidate: ["workspace.readFault"],
  });
  assert.ok(planCases(cases, { candidate: harnessCapabilities.joule }).every((r) => r.runnable));
});

test("全不适用批次在没有登录或 CLI 时也生成有缺项的报告", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "eval-capabilities-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "report");
  execFileSync(process.execPath, [
    "workers/evals/cli.mjs",
    "run",
    "--harness",
    "codex-cli",
    "--baseline-harness",
    "joule",
    "--case",
    "anonymous,memory-local",
    "--out",
    out,
  ], { env: { ...process.env, CODEX_HOME: dir } });
  const html = await readFile(join(out, "report.html"), "utf8");
  const data = JSON.parse(html.match(/id="data">([^<]*)<\/script>/)[1]);
  assert.deepEqual(data.trials, []);
  assert.deepEqual(data.changes, { anonymous: "inapplicable", "memory-local": "inapplicable" });
  assert.deepEqual(data.manifest.cases[0].missing, { candidate: ["web.auth"] });
});
