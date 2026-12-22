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
  const encodedGateway = modelGateway(cfg, async () => new Response("data: ok\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream", "content-encoding": "br", "content-length": "999", "transfer-encoding": "chunked" },
  }));
  const decoded = await encodedGateway.fetch(request(url));
  assert.equal(decoded.headers.get("content-type"), "text/event-stream");
  assert.equal(decoded.headers.get("content-encoding"), null);
  assert.equal(decoded.headers.get("content-length"), null);
  assert.equal(decoded.headers.get("transfer-encoding"), null);
  assert.equal(await decoded.text(), "data: ok\n\n");
});
