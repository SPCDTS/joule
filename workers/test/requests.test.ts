import { env, reset, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream, type AssistantMessage, type StreamOptions } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, GenerationTask, Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Type } from "typebox";
import { installCodemode } from "../src/codemode";
import { captureModels } from "../src/requests/capture";
import { requestTrace } from "../src/requests/trace";
import { TelemetrySink } from "../src/requests/telemetry-sink";
import { PiStore } from "../src/requests/pi-store";
import { snapshot, errorSummary } from "../src/requests/snapshot";
import { compareContext } from "../src/requests/context-store";
import { contextSource } from "../src/requests/context-source";
import { ExecutionStore, type TraceQuery } from "../src/requests/executions";
import { initialPruneCursor, pruneLedgerBatch } from "../src/requests/prune";
import { totalChars } from "../src/requests/context-types";
import { argumentPreview, toolResultSnapshot } from "../src/requests/tool-snapshot";
import type { RequestDetail, RequestQuery, ToolTrace } from "../src/requests/types";
import { readAgentTopology, type AgentTopology } from "../src/requests/topology";
import type { SubagentActivity } from "../src/subagent/activity";
import worker from "../src/index";

const recordTool = (store: { recordBatch(items: Array<{ kind: "tool"; trace: ToolTrace }>): Promise<void> }, trace: ToolTrace) =>
  store.recordBatch([{ kind: "tool", trace }]);

describe("requests core", () => {
  afterEach(() => reset());
  const query = (): RequestQuery => ({ since: Date.now() - 86400_000, until: Date.now() + 1000, limit: 40 });
  function detail(id: string, at = Date.now()): RequestDetail {
    return { request: { id, startedAt: at, endedAt: at + 10, thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test",
      status: "done", inputTokens: 14, outputTokens: 3, cacheRead: 5, cacheWrite: 2, reasoningTokens: 2, durationMs: 10, contextWindow: 1000 },
      context: snapshot({ messages: [{ role: "user", content: "你好", timestamp: at }] }) };
  }
  describe("request observability", () => {
    it("普通写入不清扫历史，alarm清理过期正文及元数据且增量计数与更新一致", async () => {
      const store = env.REQUESTS.getByName("main"), now = Date.now(), item = detail("updated");
      await store.record({ ...item, request: { ...item.request, status: "running" } });
      item.context.messages[0]!.text = "更新后的较长正文";
      await store.record(item);
      const tool: ToolTrace = { id: "tool-updated", thread: "owner", binding: { turnId: "turn:updated", inputId: "web:updated", generation: 0 },
        callId: "call", name: "read", startedAt: now, endedAt: null, status: "running", arguments: { text: "{}", chars: 2, truncated: false } };
      await recordTool(store, tool);
      await recordTool(store, { ...tool, status: "done", result: { text: "完成", chars: 2, truncated: false } });
      await store.record(detail("expired"));
      const stale = detail("stale", now - 2 * 3600_000);
      await store.record({ ...stale, request: { ...stale.request, status: "running", endedAt: null } });
      await runInDurableObject(store, (_instance, state) => {
        state.storage.sql.exec("UPDATE requests SET started=? WHERE id='expired'", now - 31 * 86400_000);
        state.storage.sql.exec("UPDATE request_details SET started=? WHERE id='updated'", now - 8 * 86400_000);
      });
      await store.record(detail("new"));
      expect((await store.detail("expired"))?.detailAvailable).toBe(true);
      expect((await store.detail("updated"))?.detailAvailable).toBe(true);
      const consistent = () => runInDurableObject(store, (_instance, state) => {
        const expected = state.storage.sql.exec(`SELECT (SELECT COUNT(*) FROM requests) AS request_count,
          (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM tool_traces)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS detail_bytes`).one();
        expect(state.storage.sql.exec("SELECT request_count,detail_bytes FROM request_retention WHERE id=1").one()).toEqual(expected);
      });
      await consistent();
      // 即使 Pi 写入曾误送到主账本，主账本的过期清理也必须照常运行。
      await store.recordPiSpans([]);
      expect(await runDurableObjectAlarm(store)).toBe(true);
      await consistent();
      await runInDurableObject(store, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect(await store.detail("expired")).toBeUndefined();
      expect((await store.detail("stale"))?.request.status).toBe("interrupted");
      expect((await store.detail("updated"))?.detailAvailable).toBe(false);
      expect((await store.toolDetail(tool.id))?.result?.text).toBe("完成");
    });
  
    it("跨过20000条及128MiB时逐出最旧正文，保留最新请求与准确容量计数", async () => {
      const store = env.REQUESTS.getByName("main"), now = Date.now(), seed = detail("seed", now - 1000);
      await store.record(seed); // 初始化旧表的增量计数迁移。
      seed.context.messages[0]!.text = "";
      const overhead = new TextEncoder().encode(JSON.stringify({ context: seed.context })).byteLength;
      seed.context.messages[0]!.text = "x".repeat(262_000 - overhead);
      const payload = JSON.stringify({ context: seed.context }), bytes = new TextEncoder().encode(payload).byteLength;
      await runInDurableObject(store, (_instance, state) => {
        const sql = state.storage.sql;
        sql.exec("DELETE FROM requests");
        sql.exec("DELETE FROM snapshot_blobs");
        sql.exec(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<20000)
          INSERT INTO requests(id,started,thread,model,purpose,status,record)
          SELECT 'seed:'||value,?,'owner','faux/test','conversation','done',json_set(?,'$.id','seed:'||value) FROM n`, now - 1000, JSON.stringify(seed.request));
        sql.exec(`INSERT INTO request_details(id,started,bytes,payload) SELECT id,started,?,? FROM requests ORDER BY seq LIMIT 512`, bytes, payload);
        expect(sql.exec<{ detail_bytes: number }>("SELECT detail_bytes FROM request_retention WHERE id=1").one().detail_bytes).toBeLessThan(134_217_728);
      });
      const newest = detail("newest", now); newest.context.messages[0]!.text = "y".repeat(600_000);
      await store.record(newest);
      await runInDurableObject(store, (_instance, state) => {
        const counters = state.storage.sql.exec<{ request_count: number; detail_bytes: number }>("SELECT request_count,detail_bytes FROM request_retention WHERE id=1").one();
        expect(counters.request_count).toBe(20000);
        expect(counters.detail_bytes).toBeLessThanOrEqual(134_217_728);
        const actual = state.storage.sql.exec<{ bytes: number }>("SELECT (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS bytes").one().bytes;
        expect(counters.detail_bytes).toBe(actual);
      });
      expect(await store.detail("seed:1")).toBeUndefined();
      expect((await store.detail("seed:10"))?.detailAvailable).toBe(false);
      expect((await store.detail("newest"))?.detailAvailable).toBe(true);

      // 满载回退丢弃 incoming 时，立即经 request_blob_refs 清理 incoming 独占块并保留共享块
      const sharedSys = "共享系统提示词 ".repeat(40);
      const sharedHolder = detail("shared-holder", now + 1);
      sharedHolder.context = snapshot({ systemPrompt: sharedSys, messages: [{ role: "user", content: "ok", timestamp: 1 }] });
      await store.record(sharedHolder);
      await runInDurableObject(store, (_instance, state) => {
        state.storage.sql.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<=65)
          INSERT INTO request_details(id,started,bytes,payload)
          SELECT 'tiny:'||v, ?, 1000, '{"context":{"system":{"text":"","chars":0,"truncated":false},"messages":[],"tools":[],"messageCount":0,"toolCount":0,"omittedMessages":0,"chars":{"system":0,"messages":0,"tools":0},"truncated":false}}' FROM n`, now - 5000);
      });
      const overflowMsg = "z".repeat(1_200_000);
      const overflow = detail("overflow", now + 2);
      overflow.context = snapshot({ systemPrompt: sharedSys, messages: [{ role: "user", content: overflowMsg, timestamp: 2 }] });
      overflow.context.messages[0]!.text = overflowMsg;
      await store.record(overflow);
      expect((await store.detail("overflow"))?.detailAvailable).toBe(false);
      await runInDurableObject(store, (_instance, state) => {
        const blobs = state.storage.sql.exec<{ kind: string; body: string }>("SELECT kind, body FROM snapshot_blobs").toArray();
        expect(blobs.some(b => b.kind === "system" && b.body === sharedSys)).toBe(true);
        expect(blobs.some(b => b.kind === "message" && b.body === overflowMsg)).toBe(false);
        const actual = state.storage.sql.exec<{ bytes: number }>("SELECT (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS bytes").one().bytes;
        expect(state.storage.sql.exec<{ detail_bytes: number }>("SELECT detail_bytes FROM request_retention WHERE id=1").one().detail_bytes).toBe(actual);
      });
    });
    it("uses child lifecycle metadata across tool waits and ignores late progress after completion", async () => {
      const store = env.REQUESTS.getByName("main"), now = Date.now(), actor = crypto.randomUUID();
      const activity: SubagentActivity = { thread: "owner", actor, summary: "检查图片读取", description: { kind: "task", text: "检查图片读取", updatedAt: now }, status: "running", version: 1, updatedAt: now };
      await store.recordAgent(activity);
      expect((await store.agentTopology()).nodes.find(n => n.kind === "subagent")).toMatchObject({ activity: "active", status: "running", summary: "检查图片读取", description: { kind: "task" } });
      const done: SubagentActivity = { ...activity, version: 3, status: "done", description: { kind: "result", text: "已确认图片读取正常", updatedAt: now + 2 }, updatedAt: now + 2 };
      await store.recordAgent(done);
      await store.recordAgent({ ...activity, version: 2, description: { kind: "progress", text: "正在检查", updatedAt: now + 1 } });
      await runInDurableObject(store, (_instance, state) => {
        const row = state.storage.sql.exec<{ record: string }>("SELECT record FROM agent_activity WHERE actor=?", actor).one();
        expect(JSON.parse(row.record)).toEqual(done);
      });
      // 清掉详情仍能在下次采样读取简介，不把已完成子任务标为执行中。
      await runInDurableObject(store, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM request_details");
        expect(readAgentTopology(state.storage.sql, now + 10_001).nodes.find(n => n.kind === "subagent")).toMatchObject({ activity: "recent", status: "done", description: { kind: "result", text: "已确认图片读取正常" } });
      });
    });
  
    it("counts every stream/complete once, keeps stream events and usage semantics, and redacts secrets", async () => {
      const faux = fauxProvider({ models: [{ id: "test" }] }), base = createModels();
      const message = { ...fauxAssistantMessage("ok"), usage: { input: 7, output: 3, cacheRead: 5, cacheWrite: 2, reasoning: 2, totalTokens: 17,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const searchFlags: boolean[] = [];
      const make = (_model: unknown, _context: unknown, options?: StreamOptions & { agentWebSearch?: boolean }) => {
        searchFlags.push(!!options?.agentWebSearch);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "stop", message });
        return stream;
      };
      base.setProvider({ ...faux.provider, stream: make, streamSimple: make });
      const pending: Promise<unknown>[] = [];
      const models = captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" });
      const input = { messages: [{ role: "user" as const, content: "Authorization: Bearer never-store-this", timestamp: Date.now() }] };
      const stream = models.streamSimple(faux.models[0], input);
      const events = []; for await (const event of stream) events.push(event.type);
      expect(events).toEqual(["start", "done"]); expect((await stream.result()).content).toEqual(message.content);
      await models.complete(faux.models[0], input);
      await models.completeSimple(faux.models[0], input);
      await models.stream(faux.models[0], input).result();
      await Promise.all(pending);
      const store = env.REQUESTS.getByName("main"), page = await store.list(query());
      expect(searchFlags).toEqual([true, true, false, true]); // completeSimple 是压缩请求
      expect(page.requests).toHaveLength(4);
      for (const r of page.requests) expect(r).toMatchObject({ inputTokens: 14, outputTokens: 3, cacheRead: 5, cacheWrite: 2, reasoningTokens: 2, status: "done" });
      expect(page.requests.filter(r => r.purpose === "compaction")).toHaveLength(1);
      const captured = await store.detail(page.requests[0].id);
      expect(JSON.stringify(captured)).not.toContain("never-store-this");
      expect(captured?.context?.messages[0].text).toContain("已隐藏");
      expect((await store.usage(query())).summary).toMatchObject({ requests: 4, measured: 4, inputTokens: 56, outputTokens: 12 });
    });
    it("distinguishes provider-reported zero from missing usage on failure", async () => {
      const faux = fauxProvider({ models: [{ id: "test" }] }), base = createModels();
      let reported = false;
      const searchFlags: boolean[] = [];
      const make = (_m: unknown, _c: unknown, options?: StreamOptions & { agentWebSearch?: boolean }) => {
        searchFlags.push(!!options?.agentWebSearch);
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = fauxAssistantMessage("", { stopReason: "error",
          errorMessage: "<html><head><style>" + ".hidden{display:none}".repeat(100) + "</style></head><body><h1>Request blocked</h1><p>Contact support.</p></body></html>" });
        void (async () => {
          await options?.onResponse?.({ status: 403, headers: { "content-type": "text/html", "set-cookie": "never-store-cookie" } }, faux.models[0]);
          if (reported) await options?.onProviderStreamEvent?.({ usage: { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } }, faux.models[0]);
          stream.push({ type: "error", reason: "error", error: message });
        })();
        return stream;
      };
      base.setProvider({ ...faux.provider, stream: make, streamSimple: make });
      const pending: Promise<unknown>[] = [];
      const models = captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "background" });
      const statuses: number[] = [];
      await models.complete(faux.models[0], { messages: [] }, { onResponse: value => { statuses.push(value.status); } }); await Promise.all(pending);
      reported = true; await models.completeSimple(faux.models[0], { messages: [] }); await Promise.all(pending);
      const rows = (await env.REQUESTS.getByName("main").list(query())).requests;
      expect(rows.map(r => r.inputTokens)).toEqual([0, null]);
      expect(rows.map(r => r.cacheRead)).toEqual([0, null]);
      expect(rows.every(r => r.status === "error")).toBe(true);
      expect(rows.map(r => r.error)).toEqual(["HTTP 403 · Request blocked\nContact support.", "HTTP 403 · Request blocked\nContact support."]);
      expect(statuses).toEqual([403]);
      expect(searchFlags).toEqual([false, false]);
      expect(JSON.stringify(rows)).not.toContain("never-store-cookie");
    });
    it("records Gemini zero cacheRead as 0 instead of null when usageMetadata omits cachedContentTokenCount", async () => {
      const faux = fauxProvider({ models: [{ id: "gemini-4-neon" }] }), base = createModels();
      let cached = 0;
      const make = (_m: unknown, _c: unknown, options?: StreamOptions) => {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          ...fauxAssistantMessage("ok"),
          provider: "google",
          model: "gemini-4-neon",
          usage: {
            input: 50_000 - cached,
            output: 200,
            cacheRead: cached,
            cacheWrite: 0,
            totalTokens: 50_200,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        void (async () => {
          await options?.onProviderStreamEvent?.({
            usageMetadata: cached > 0
              ? { promptTokenCount: 50_000, cachedContentTokenCount: cached, candidatesTokenCount: 200, totalTokenCount: 50_200 }
              : { promptTokenCount: 50_000, candidatesTokenCount: 200, totalTokenCount: 50_200 },
          }, faux.models[0]);
          stream.push({ type: "done", reason: "stop", message });
        })();
        return stream;
      };
      base.setProvider({ ...faux.provider, stream: make, streamSimple: make });
      const pending: Promise<unknown>[] = [];
      const captured = captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" });
      await captured.streamSimple(faux.models[0], { messages: [{ role: "user", content: "turn1", timestamp: 1 }] }).result();
      cached = 45_000;
      await captured.streamSimple(faux.models[0], { messages: [{ role: "user", content: "turn2", timestamp: 2 }] }).result();
      await Promise.all(pending);
      const store = env.REQUESTS.getByName("main");
      const rows = (await store.list(query())).requests;
      expect(rows.map(r => r.cacheRead)).toEqual([45_000, 0]);
      expect((await store.usage(query())).summary).toMatchObject({
        measured: 2,
        cacheMeasured: 2,
        inputTokens: 100_000,
        cacheInputTokens: 100_000,
        cacheRead: 45_000,
      });
    });
    it("keeps ordinary errors readable and redacts credentials before formatting", () => {
      expect(errorSummary("invalid model", 400)).toBe("HTTP 400 · invalid model");
      expect(errorSummary("Authorization: Bearer never-store-this", 401)).toBe("HTTP 401 · [含凭据的内容已隐藏]");
    });
    it("deduplicates terminal writes, pages without overlap, filters and ages details independently", async () => {
      const store = env.REQUESTS.getByName("main"), a = detail(crypto.randomUUID()), b = detail(crypto.randomUUID());
      await store.record(a); await store.record(b); await store.record(a);
      await store.record({ ...a, request: { ...a.request, status: "running", endedAt: null, inputTokens: null } });
      const first = await store.list({ ...query(), limit: 1 });
      const second = await store.list({ ...query(), limit: 1, before: first.next });
      expect(first.requests.map(r => r.id)).toEqual([b.request.id]); expect(second.requests.map(r => r.id)).toEqual([a.request.id]);
      expect(second.requests[0].status).toBe("done");
      expect((await store.list({ ...query(), thread: "group:123" })).requests).toEqual([]);
      const old = detail(crypto.randomUUID(), Date.now() - 8 * 86400_000); await store.record(old);
      expect((await store.detail(old.request.id))?.detailAvailable).toBe(false);
      expect((await store.usage({ ...query(), since: Date.now() - 10 * 86400_000 })).summary.requests).toBe(3);
      await runInDurableObject(store, (_instance, state) => { expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM request_details").one().n).toBe(2); });
    });
    it("guards every new route and validates queries", async () => {
      for (const path of ["/admin/agent-topology", "/admin/agent-traces", "/admin/usage", "/admin/requests/"+crypto.randomUUID(), "/admin/requests/"+crypto.randomUUID()+"/codemode", "/admin/threads/owner/chat", "/admin/threads/owner/progress", "/admin/tools/"+crypto.randomUUID()]) {
        expect((await worker.fetch(new Request("https://test"+path), { ...env, ADMIN_TOKEN:"test" })).status).toBe(401);
      }
      const call = (path: string) => worker.fetch(new Request("https://test"+path, { headers:{Authorization:"Bearer test"} }), { ...env, ADMIN_TOKEN:"test" });
      for (const q of ["status=unexpected", "since=NaN", "turn=bad", "thread=other", "since=0&until=9999999999999"]) expect((await call("/admin/agent-traces?"+q)).status).toBe(400);
      expect((await call("/admin/usage")).status).toBe(200);
      const id=crypto.randomUUID();
      for (const path of ["/admin/requests", "/admin/threads/owner/trace", "/admin/tools/"+id+"/execution", "/admin/subagents/"+id+"/transcript?thread=owner"]) {
        const response=await call(path);
        expect(response.status, path).toBe(404);
        expect(await response.text(), path).toBe("not found");
      }
      expect((await call("/admin/threads/owner/progress?turn=wrong")).status).toBe(400);
      expect((await call("/admin/requests/" + id + "/codemode")).status).toBe(404);
    });
    it("limits chat progress to the latest valid main-agent checklist and links usage filters to the same model call", async () => {
      const store=env.REQUESTS.getByName("main"), now=Date.now(), req=detail(crypto.randomUUID(),now);
      const binding={turnId:"turn:main",inputId:"web:main",generation:0};
      req.request.binding=binding;
      await store.record(req);
      await store.record({...req,request:{...req.request,id:crypto.randomUUID(),purpose:"compaction",model:"compact",status:"error"}});
      const first:ToolTrace={id:crypto.randomUUID(),thread:"owner",actor:"thread",binding,name:"update_steps",
        callId:"first",steps:[{title:"第一版",status:"pending"}],status:"done",startedAt:now,endedAt:now,
        arguments:{text:"should never appear",chars:19,truncated:false}};
      await recordTool(store, first);
      const steps=[{title:"已完成",status:"done" as const}];
      await recordTool(store, {...first,id:crypto.randomUUID(),callId:"second",startedAt:now+1,steps});
      await recordTool(store, {...first,id:crypto.randomUUID(),callId:"failed",startedAt:now+2,status:"error"});
      await recordTool(store, {...first,id:crypto.randomUUID(),callId:"child",startedAt:now+3,actor:"child"});
      const active={...first,id:crypto.randomUUID(),callId:"read",name:"read",steps:undefined,status:"running" as const,endedAt:null};
      await recordTool(store, active);
      expect(await store.turnProgress("owner",[binding.turnId])).toEqual([{turnId:binding.turnId,active:true,steps}]);
      await recordTool(store, {...active,status:"done",endedAt:now+4});
      expect(await store.turnProgress("owner",[binding.turnId])).toEqual([{turnId:binding.turnId,active:false,steps}]);
      expect(await store.turnProgress("group:123",[binding.turnId])).toEqual([]);
      expect((await store.agentTraces({...query(),model:"faux/test",purpose:"compaction",status:"error"})).traces).toEqual([]);
      const matches=await store.agentTraces({...query(),model:"faux/compact",purpose:"compaction",status:"error"});
      expect(matches.traces).toMatchObject([{root:binding.turnId,requests:2}]);
      expect(await store.requestSnapshot(req.request.id,true)).not.toHaveProperty("related");
      expect((await store.detail(req.request.id,true))?.related).toHaveLength(2);
    });
    it("执行链路先筛异常再分页，保留调用和回合结算各自的状态", async () => {
      const store = env.REQUESTS.getByName("main");
      const root = "turn:issue-pages", at = Date.now() - 1000;
      await runInDurableObject(store, (_instance, state) => {
        state.storage.sql.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<161)
          INSERT INTO requests(id,started,thread,turn_id,model,purpose,status,record)
          SELECT 'm'||n,?1+n,'owner',?2,'test','conversation',
            CASE WHEN n<=80 THEN 'done' WHEN n=81 THEN 'aborted' WHEN n=82 THEN 'interrupted' ELSE 'error' END,
            json_object('endedAt',?1+n+1) FROM seq`, at, root);
      });
      await recordTool(store, {id:"tool-error", thread:"owner", binding:{turnId:root,inputId:"web:test",generation:0},
        name:"read_file", callId:"tool-call", status:"error", startedAt:at+162, endedAt:at+163, arguments:{text:"private payload",chars:15,truncated:false}});
      await store.recordTurnTiming({thread:"owner", turnId:root, inputId:"web:test", kind:"message", origin:"web", status:"failed",
        receivedAt:at+163, admittedAt:at+163, queueWaitMs:0, firstDeliveredAt:null, deliveryWaitMs:null, endedAt:at+164, totalMs:1});
      const endpoint = "https://test/admin/agent-traces/detail?thread=owner&root=" + root;
      const get = (query: string) => worker.fetch(new Request(endpoint + query, {headers:{Authorization:"Bearer test"}}), {...env,ADMIN_TOKEN:"test"});
      type Page = Awaited<ReturnType<typeof store.agentTraceDetail>>;
      const full = await (await get("")).json<Page>();
      expect(full.observations).toHaveLength(80);
      expect(full.observations.every(row => row.status === "done")).toBe(true);
      const issues = await (await get("&outcome=error")).json<Page>();
      expect(issues.observations).toHaveLength(80);
      expect(issues.observations.slice(0,3).map(row => row.status)).toEqual(["aborted","interrupted","error"]);
      const tail = await (await get("&outcome=error&cursor=" + encodeURIComponent(issues.next!))).json<Page>();
      expect(tail.observations.map(row => [row.kind,row.status])).toEqual([["model","error"],["tool","error"],["turn","failed"]]);
      expect(tail.next).toBeUndefined();
      expect(JSON.stringify(tail)).not.toContain("private payload");
      expect((await get("&outcome=invalid")).status).toBe(400);
    });
    it("按执行根和时间窗口限制账本读取，并保留旧请求的独立执行根", async () => {
      const store = env.REQUESTS.getByName("main"), now = Date.now();
      const root = { turnId: "turn:root", inputId: "web:root", generation: 0 };
      const child = { actor: "child", inputId: "task" };
      const legacy = detail("legacy", now);
      await store.record(legacy);
      await store.record({ ...legacy, request: { ...legacy.request, id: "child-model", actor: child.actor,
        binding: { ...root, inputId: child.inputId, turnId: "turn:child" } } });
      await recordTool(store, { id: "dispatch", name: "subagent", actor: "thread", thread: "owner", callId: "call",
        binding: root, dispatch: child, status: "done", startedAt: now, endedAt: now, arguments: {text:"{}", chars:2, truncated:false} });

      await runInDurableObject(store, (_instance, state) => {
        const sql = state.storage.sql;
        const batch = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<512) `;
        sql.exec(batch + `INSERT INTO requests(id,started,thread,turn_id,model,purpose,status,record)
          SELECT 'r'||i,1,'owner','outside','m','conversation','done','{}' FROM n`);
        sql.exec(batch + `INSERT INTO tool_traces(id,thread,turn_id,call_id,started,revision,record,bytes)
          SELECT 't'||i,'owner','outside','c'||i,1,0,'{}',0 FROM n`);
        sql.exec(batch + `INSERT INTO turn_timings(thread,input_id,turn_id,ended,revision,record)
          SELECT 'owner','i'||i,'outside',1,0,'{"receivedAt":1}' FROM n`);
        const ledger = new ExecutionStore(sql);
        const queries = vi.spyOn(sql, "exec");
        function bounded<T>(read: () => T): T {
          queries.mockClear();
          const result = read();
          const reads = queries.mock.results.reduce((n, call) => n + call.value.rowsRead, 0);
          expect(reads).toBeGreaterThan(0);
          expect(reads).toBeLessThan(150);
          return result;
        }
        try {
          const ids = bounded(() => ledger.detail("owner", root.turnId)).observations.map(row => row.id);
          expect(ids.sort()).toEqual(["child-model", "dispatch"]);
          const tail = bounded(() => ledger.detail("owner", root.turnId, {at: now, id: "model/child-model"}));
          expect(tail.observations.map(row => row.id)).toEqual(["dispatch"]);
          expect(bounded(() => ledger.analysis("owner", root.turnId)).groups).toMatchObject([{actor: child.actor, n:1}]);
          expect(ledger.detail("owner", "turn:child").observations).toEqual([]);
          expect(bounded(() => ledger.detail("owner", "request:legacy")).observations).toMatchObject([{id:"legacy"}]);
          for (const thread of [undefined, "owner"]) {
            const roots = bounded(() => ledger.list({ since: now, until: now, thread })).traces.map(trace => trace.root);
            expect(roots.sort()).toEqual(["request:legacy", root.turnId]);
          }
        } finally {
          queries.mockRestore();
        }
      });
    });
    it("keeps tool failures separate from model status and reads bodies only in detail", async () => {
      const store=env.REQUESTS.getByName("main"), request=detail(crypto.randomUUID());
      request.request.binding={turnId:"turn:test",inputId:"web:test",generation:0};
      request.request.toolCalls=[{id:"call1",name:"qq_image"}];
      await store.record(request);
      const tool:ToolTrace={id:crypto.randomUUID(),thread:"owner",binding:request.request.binding,callId:"call1",name:"qq_image",startedAt:Date.now(),endedAt:null,status:"running",arguments:{text:'{"message_id":"123"}',chars:20,truncated:false}};
      await recordTool(store, tool);
      const running=await store.agentTraceDetail("owner","turn:test");
      expect(running.observations.find(row=>row.id===tool.id)?.status).toBe("running");
      expect(JSON.stringify(running)).not.toContain("message_id");
      await recordTool(store, {...tool,status:"error",endedAt:Date.now(),result:{text:"image unavailable",chars:17,truncated:false}});
      const ended=await store.agentTraceDetail("owner","turn:test");
      expect(ended.observations.find(row=>row.id===tool.id)?.status).toBe("error");
      const captured=await store.detail(request.request.id);
      expect(captured?.request.status).toBe("done");expect(captured?.tools[0].status).toBe("error");
      expect(captured?.tools[0]).not.toHaveProperty("result");
      expect((await store.agentTraceDetail("group:123","turn:test")).observations).toEqual([]);
      expect((await store.toolDetail(tool.id))?.arguments?.text).toContain("message_id");
    });
    it("reads progress for all 100 visible turns and isolates overlapping turn IDs by thread", async () => {
      const store=env.REQUESTS.getByName("main"), turns=Array.from({length:100},(_,i)=>"turn:visible:"+i);
      for (const turnId of [turns[0]!, turns[48]!, turns[99]!, "turn:outside"]) {
        const tool:ToolTrace={id:crypto.randomUUID(),thread:"owner",binding:{turnId,inputId:"web:"+turnId,generation:0},
          callId:"steps",name:"update_steps",startedAt:Date.now(),endedAt:Date.now(),status:"done",
          steps:[{title:turnId,status:"done"}],arguments:{text:"{}",chars:2,truncated:false}};
        await recordTool(store, tool);
        await recordTool(store, {...tool,id:crypto.randomUUID(),thread:"group:12345",steps:[{title:"另一会话",status:"done"}]});
      }
      const params=new URLSearchParams();turns.forEach(turn=>params.append("turn",turn));
      const response=await worker.fetch(new Request("https://test/admin/threads/owner/progress?"+params,
        {headers:{Authorization:"Bearer test"}}),{...env,ADMIN_TOKEN:"test"});
      expect(response.status).toBe(200);
      const progress=await response.json<Awaited<ReturnType<typeof store.turnProgress>>>();
      expect(progress.map(row=>row.steps[0]?.title).sort()).toEqual([turns[0],turns[48],turns[99]].sort());
    });
    it("summarizes recent agents and their parents without loading request or tool bodies", async () => {
      const store=env.REQUESTS.getByName("main"),now=Date.now(),child=crypto.randomUUID(),otherChild=crypto.randomUUID();
      for(const [thread,actor,purpose,at,status] of [
        ["owner","thread","conversation",now-20000,"done"],
        ["owner","thread","background",now-10000,"error"],
        ["owner",child,"subagent",now-15000,"done"],
        ["owner",child,"compaction",now-5000,"running"],
        ["group:456",otherChild,"subagent",now-1000,"done"],
        ["private:123","thread","conversation",now-2000,"error"],
        ["private:999","thread","conversation",now-30*3600000,"done"],
      ] as const){
        const d=detail(crypto.randomUUID(),at);
        Object.assign(d.request,{thread,actor,purpose,status,endedAt:status==="running"?null:at+10});
        await store.record(d);
      }
      await recordTool(store, {id:crypto.randomUUID(),thread:"owner",binding:{turnId:"turn:topology",inputId:"web:topology",generation:0},callId:"tool",name:"qq_image",startedAt:now,endedAt:null,status:"running",arguments:{text:"private arguments",chars:17,truncated:false}});
      const response=await worker.fetch(new Request("https://test/admin/agent-topology",{headers:{Authorization:"Bearer test"}}),{...env,ADMIN_TOKEN:"test"});
      expect(response.status).toBe(200);
      const data=await response.json<AgentTopology>();
      expect(data.nodes).toHaveLength(5);
      expect(data.nodes.find(n=>n.id==="thread:owner")).toMatchObject({parentId:null,activity:"active"});
      expect(data.nodes.find(n=>n.id===`sub:owner:${child}`)).toMatchObject({kind:"subagent",parentId:"thread:owner",activity:"active"});
      expect(data.nodes.find(n=>n.id==="thread:group:456")).toMatchObject({activity:"context",lastActiveAt:null});
      expect(data.nodes.find(n=>n.id==="thread:private:123")).toMatchObject({activity:"error"});
      expect(JSON.stringify(data)).not.toMatch(/private arguments|你好|contextWindow|inputTokens|toolCallId/);
      expect((await store.agentTopology()).sampledAt).toBe(data.sampledAt);
    });
  });
});

describe("requests context monitor", () => {
  afterEach(() => reset());
  const make = (text: string, at: number, actor = "thread"): RequestDetail => {
    const context = snapshot({ messages: [{ role: "user", content: text, timestamp: 100 }] });
    return { context, request: { id: crypto.randomUUID(), startedAt: at, endedAt: at + 10, thread: "owner", actor,
      purpose: actor === "thread" ? "conversation" : "subagent", provider: "faux", model: "test", status: "done", inputTokens: 100,
      outputTokens: 10, cacheRead: 0, cacheWrite: null, reasoningTokens: null, contextWindow: 1000, durationMs: 10, contextMetrics: context.analysis?.metrics } };
  };
  
  describe("上下文监控", () => {
    it("截断前统计全部消息与工具结果，正文仍脱敏且按原序号展开", async () => {
      const at = Date.now(), context = snapshot({ systemPrompt: "规则", messages: [
        ...Array.from({ length: 105 }, (_, i) => ({ role: "user" as const, content: "历史 " + i, timestamp: i })),
        { role: "toolResult", content: [{ type: "text", text: "结果".repeat(18000) }], toolCallId: "call", toolName: "env_job_get", isError: false, timestamp: at },
        { role: "user", content: "Authorization: Bearer never-store-this-secret", timestamp: at + 1 },
      ] });
      const metrics = context.analysis!.metrics;
      expect(metrics.messageCount).toBe(107);
      expect(metrics.chars.result).toBe(36000);
      expect(totalChars(metrics.chars)).toBe(context.chars.system + context.chars.tools + context.chars.messages);
      expect(context.analysis!.items.find(item => item.id === "message:0")?.bodyAvailable).toBe(false);
      const item = make("test", at); item.context = context; item.request.contextMetrics = metrics;
      const store = env.REQUESTS.getByName("main"); await store.record(item);
      expect((await store.contextPart(item.request.id, "message:105"))?.part).toMatchObject({ chars: 36000, truncated: true });
      expect((await store.contextPart(item.request.id, "message:106"))?.part.text).toContain("已隐藏");
      expect(await store.contextPart(item.request.id, "message:0")).toBeUndefined();
      expect(JSON.stringify(await store.contextInspection(item.request.id))).not.toContain("never-store-this-secret");
      expect(JSON.stringify(await store.detail(item.request.id, true))).not.toContain("历史 104");
    });
  
    it("相邻比较隔离 agent，重复消息按数量配对，清理正文后保留实测曲线", async () => {
      const store = env.REQUESTS.getByName("main"), now = Date.now(), child = crypto.randomUUID();
      const before = make("修改前", now - 400), other = make("其他 agent", now - 300, child), after = make("修改后", now - 200);
      await store.record(before); await store.record(other); await store.record(after);
      const inspection = await store.contextInspection(after.request.id);
      expect(inspection?.previous?.id).toBe(before.request.id);
      expect(inspection?.comparison?.added.find(item => item.category === "user")?.chars).toBe(3);
      expect((await store.contextTimeline("owner", child)).points.map(point => point.id)).toEqual([other.request.id]);
      const repeated = before.context.analysis!.items.find(item => item.category === "user")!;
      expect(compareContext([repeated, repeated], [repeated])).toMatchObject({ added: [], removed: [repeated], kept: 3 });
      await runInDurableObject(store, (_instance, state) => state.storage.sql.exec("DELETE FROM request_details"));
      expect((await store.contextInspection(after.request.id))?.analysis).toBeNull();
      expect((await store.contextTimeline("owner", "thread")).points.at(-1)).toMatchObject({ inputTokens: 100, cacheRead: 0, metrics: { messageCount: 1 } });
    });
  
    it.each(["thread", "child"])("真实 Harness 压缩及恢复后仍能识别摘要和保留内容：%s", async actor => {
      const store = env.REQUESTS.getByName("main"), context = BACKGROUND_CONTEXT, pending: Promise<unknown>[] = [];
      await runInDurableObject(env.THREAD.getByName("context-monitor-test-" + actor), async (_instance, state) => {
        const base = createModels(), faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
        faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("已处理，保留工作摘要。")));
        base.setProvider(faux.provider);
        const open = async () => {
          const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "monitor_" });
          const source = contextSource(state.storage, () => harness), registry = createRegistry(); registry.install(source.extension);
          const models = captureModels(base, env, { waitUntil: promise => { pending.push(promise); } },
            { thread: "owner", actor, purpose: actor === "thread" ? "conversation" : "subagent" }, undefined, source.origin);
          const harness = await Harness.open(storage, { models, registry, settings: { compaction: { enabled: false, keepRecentTokens: 80 } } }, context);
          const root = await harness.root(context, { agent: { model: { provider: faux.provider.id, modelId: "test" } } });
          return { harness, root };
        };
        let runtime = await open();
        try {
          for (let index = 0; index < 4; index++) await (await runtime.root.submit({ type: "input", content: "旧任务".repeat(400) + index }, context)).wait(context);
          const task = await runtime.root.compact(undefined, context); await runtime.harness.waitForTask(task, context); await runtime.root.waitForIdle(context);
          await runtime.harness.close(context); runtime = await open();
          await (await runtime.root.submit({ type: "input", content: "压缩后继续" }, context)).wait(context);
        } finally { await runtime.harness.close(context); }
      });
      await Promise.all(pending);
      const points = (await store.contextTimeline("owner", actor)).points, last = points.at(-1)!;
      expect(last.metrics?.head?.kind).toBe("compaction");
      expect(last.metrics?.chars.summary).toBeGreaterThan(0);
      expect(last.metrics?.retainedChars).toBeGreaterThan(0);
      expect(last.metrics?.addedChars).toBe("压缩后继续".length);
      expect((await store.contextInspection(last.id))?.comparison?.compactionApplied).toBe(true);
    });

    it("采集真实 CodeMode 全量脚本工具目录（含超预算 searchTools 工具），按摘要去重并在超期后保留统计", async () => {
      const store = env.REQUESTS.getByName("main"), context = BACKGROUND_CONTEXT, pending: Promise<unknown>[] = [];
      let closeCodemode: (() => Promise<void>) | undefined;
      await runInDurableObject(env.THREAD.getByName("codemode-catalog-test"), async (_instance, state) => {
        const base = createModels(), faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
        faux.setResponses([fauxAssistantMessage("第一次完成"), fauxAssistantMessage("第二次完成")]);
        base.setProvider(faux.provider);
        const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "cm_" });
        const source = contextSource(state.storage, () => harness), registry = createRegistry();
        registry.install(source.extension);
        // 放入一个短工具和多个大工具，触发 pi-durable 3000 token 内联预算截断，产生仅 searchTools 可见的工具。
        registry.install(defineExtension({
          name: "test.mcp.demo",
          namespace: { name: "demo", description: "示例 MCP 命名空间" },
          tools: [
            defineTool({
              name: "demo_fast_ping",
              description: "快速探测",
              parameters: Type.Object({ host: Type.String() }, { additionalProperties: false }),
              callers: ["tools"],
              execute: async () => ({ output: [{ type: "text", text: "pong" }] }),
            }),
            ...Array.from({ length: 8 }, (_, idx) => defineTool({
              name: `demo_heavy_tool_${idx}`,
              description: `重型脚本工具 ${idx}：` + "详细参数说明与示例 ".repeat(180),
              parameters: Type.Object({
                filter: Type.String({ description: "过滤条件 ".repeat(80) }),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
              }, { additionalProperties: false }),
              structuredOutputSchema: Type.Object({ items: Type.Array(Type.String()) }),
              callers: ["tools"],
              execute: async () => ({ output: [{ type: "text", text: "[]" }], structuredOutput: { items: [] } }),
            })),
          ],
        }));
        const cm = installCodemode(registry, { allowed: async () => true });
        closeCodemode = cm.close;
        const models = captureModels(base, env, { waitUntil: p => { pending.push(p); } },
          { thread: "owner", actor: "thread", purpose: "conversation" }, undefined, source.origin);
        const harness = await Harness.open(storage, { models, registry }, context);
        try {
          const root = await harness.root(context, { agent: { model: { provider: faux.provider.id, modelId: "test" } } });
          await (await root.submit({ type: "input", content: "第一轮" }, context)).wait(context);
          await (await root.submit({ type: "input", content: "第二轮" }, context)).wait(context);
        } finally {
          await harness.close(context);
          await closeCodemode?.();
        }
      });
      await Promise.all(pending);

      const timeline = await store.contextTimeline("owner", "thread");
      expect(timeline.points).toHaveLength(2);
      const firstId = timeline.points[0]!.id, secondId = timeline.points[1]!.id;
      expect(timeline.points[0]!.metrics?.codemode).toMatchObject({ total: 9 });
      expect(timeline.points[0]!.metrics!.codemode!.inlined).toBeGreaterThan(0);
      expect(timeline.points[0]!.metrics!.codemode!.hidden).toBeGreaterThan(0);
      expect(timeline.points[1]!.metrics?.codemode?.digest).toBe(timeline.points[0]!.metrics?.codemode?.digest);

      const res = await worker.fetch(new Request(`https://test/admin/requests/${secondId}/codemode`, {
        headers: { Authorization: "Bearer test" },
      }), { ...env, ADMIN_TOKEN: "test" });
      expect(res.status).toBe(200);
      const catalog = await res.json<import("../src/requests/context-types").CodemodeCatalogView>();
      expect(catalog.catalogAvailable).toBe(true);
      expect(catalog.summary).toEqual(timeline.points[1]!.metrics?.codemode);
      expect(catalog.namespaces).toEqual([{ name: "demo", description: "示例 MCP 命名空间", total: 9, inlined: catalog.summary!.inlined }]);
      const hiddenTools = catalog.tools.filter(t => !t.inlined);
      expect(hiddenTools.length).toBe(catalog.summary!.hidden);
      expect(hiddenTools[0]!.declaration).toContain("declare const tools: { demo_heavy_tool_");
      expect(hiddenTools[0]!.outputSchema).toContain('"items"');

      // 连续两轮相同工具集在 SQLite 中只保留 1 行去重快照，且不污染 request_retention.detail_bytes。
      await runInDurableObject(store, (_instance, state) => {
        expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codemode_catalogs").one().n).toBe(1);
        const expected = state.storage.sql.exec(`SELECT (SELECT COUNT(*) FROM requests) AS request_count,
          (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM tool_traces)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS detail_bytes`).one();
        expect(state.storage.sql.exec("SELECT request_count,detail_bytes FROM request_retention WHERE id=1").one()).toEqual(expected);
        state.storage.sql.exec("UPDATE codemode_catalogs SET updated=?", Date.now() - 8 * 86400_000);
      });
      await runDurableObjectAlarm(store);
      const expired = await store.codemodeTools(firstId);
      expect(expired).toMatchObject({ catalogAvailable: false, summary: { total: 9 } });
    });

    it("contextSource 按消息序列指纹单次消费，交错请求不串台且未命中不泄露旧值", async () => {
      const context = BACKGROUND_CONTEXT;
      await runInDurableObject(env.THREAD.getByName("context-source-concurrency"), async (_instance, state) => {
        const base = createModels(), faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
        faux.setResponses([fauxAssistantMessage("A完成"), fauxAssistantMessage("B完成")]);
        base.setProvider(faux.provider);

        const openConv = async (prefix: string, toolName: string) => {
          const storage = await openDurableObjectSqliteStorage(state.storage, { prefix });
          const registry = createRegistry();
          registry.install(defineExtension({
            name: `ext-${prefix}`,
            tools: [defineTool({
              name: toolName,
              description: "工具 " + toolName,
              parameters: Type.Object({ q: Type.String() }, { additionalProperties: false }),
              callers: ["tools"],
              execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
            })],
          }));
          const cm = installCodemode(registry, { allowed: async () => true });
          const harness = await Harness.open(storage, { models: base, registry }, context);
          const root = await harness.root(context, { agent: { model: { provider: faux.provider.id, modelId: "test" } } });
          await (await root.submit({ type: "input", content: `消息-${prefix}` }, context)).wait(context);
          return { harness, root, close: async () => { await harness.close(context); await cm.close(); } };
        };

        const convA = await openConv("csa_", "alpha_tool");
        const convB = await openConv("csb_", "beta_tool");
        let activeHarness = convA.harness;
        const source = contextSource(state.storage, () => activeHarness);
        const beforeRequestHook = source.extension.hooks?.find(
          (h): h is { task: string; handlers: { beforeRequest?: (req: { messages: readonly import("@earendil-works/pi-ai").Message[] }, api: never, ctx: typeof context) => Promise<unknown> } } =>
            "task" in h && h.task === GenerationTask.definition.name,
        )?.handlers.beforeRequest;
        expect(beforeRequestHook).toBeDefined();

        try {
          const viewA = await convA.root.context(context);
          const viewB = await convB.root.context(context);
          const apiA = { conversationId: convA.root.id, taskId: "task-a" } as never;
          const apiB = { conversationId: convB.root.id, taskId: "task-b" } as never;

          await beforeRequestHook!({ messages: viewA.messages }, apiA, context);
          activeHarness = convB.harness;
          await beforeRequestHook!({ messages: viewB.messages }, apiB, context);

          // 乱序读取（浅拷贝数组模拟 generation.js），仍精准匹配各自归属的 codemode 目录
          const gotB = source.origin({ messages: [...viewB.messages] });
          const gotA = source.origin({ messages: [...viewA.messages] });
          expect(gotB?.codemode?.tools.map(t => t.name)).toContain("beta_tool");
          expect(gotA?.codemode?.tools.map(t => t.name)).toContain("alpha_tool");

          // 单次消费：再次读取相同上下文或未登记上下文均返回 undefined，不泄露陈旧值
          expect(source.origin({ messages: [...viewA.messages] })).toBeUndefined();
          expect(source.origin({ messages: [{ role: "user", content: "unregistered", timestamp: 999 }] })).toBeUndefined();
        } finally {
          await convA.close();
          await convB.close();
        }
      });
    });
  });
});

describe("requests tool execution", () => {
  afterEach(() => reset());
  
  it("历史 CodeMode 结果关联完整调用树并隔离 actor，执行正文不计入上下文", async () => {
    const store = env.REQUESTS.getByName("main"), now = Date.now(), binding = { turnId: "turn:tree", inputId: "web:test", generation: 0 };
    const source: RequestDetail = { request: { id: crypto.randomUUID(), thread: "owner", actor: "thread", purpose: "conversation", binding,
      provider: "test", model: "test", contextWindow: 1000, status: "done", startedAt: now - 100, endedAt: now - 90, durationMs: 10,
      inputTokens: 10, outputTokens: 10, cacheRead: 0, cacheWrite: null, reasoningTokens: null, toolCalls: [{ id: "same-call", name: "codemode" }] }, context: snapshot({ messages: [] }) };
    await store.record(source);
    const root: ToolTrace = { id: crypto.randomUUID(), thread: "owner", actor: "thread", binding, callId: "same-call", name: "codemode", startedAt: now - 80, endedAt: now - 20, status: "done", arguments: { text: "{}", chars: 2, truncated: false }, result: { text: "五字的输出", chars: 5, truncated: false } };
    const child: ToolTrace = { ...root, id: crypto.randomUUID(), callId: "child", parentCallId: root.callId, name: "read", result: { text: "原始长结果".repeat(100), chars: 500, truncated: false } };
    const grandchild: ToolTrace = { ...child, id: crypto.randomUUID(), callId: "grandchild", parentCallId: child.callId, name: "mcp_lookup", status: "error" };
    await recordTool(store, root); await recordTool(store, child); await recordTool(store, grandchild);
    const foreign: ToolTrace = { ...root, id: crypto.randomUUID(), actor: crypto.randomUUID(), binding: { ...binding, turnId: "turn:other-agent" }, startedAt: now - 10, name: "foreign" };
    await recordTool(store, foreign);
    const context = snapshot({ messages: [{ role: "toolResult", toolName: "codemode", toolCallId: root.callId, content: [{ type: "text", text: "五字的输出" }], isError: false, timestamp: now - 15 }] });
    const current: RequestDetail = { request: { ...source.request, id: crypto.randomUUID(), startedAt: now, endedAt: now + 10, toolCalls: [], contextMetrics: context.analysis?.metrics }, context };
    await store.record(current);
    expect((await store.detail(source.request.id))?.tools.map(tool => tool.id).sort()).toEqual([root.id, child.id, grandchild.id].sort());
    const result = await store.contextInspection(current.request.id);
    expect(result?.analysis?.metrics.chars.result).toBe(5);
    expect(result?.analysis?.items.find(item => item.category === "result")?.execution).toMatchObject({ id: root.id, calls: 2, failures: 1, label: "read · mcp_lookup" });
    expect(JSON.stringify(result)).not.toContain("原始长结果");
    const records=(await store.agentTraceDetail("owner",binding.turnId)).observations;
    expect(records.find(row=>row.id===source.request.id)?.calls).toContain(root.callId);
    expect(records.filter(row=>row.kind==="tool")).toHaveLength(3);
    await runInDurableObject(store, (_instance, state) => state.storage.sql.exec("UPDATE tool_traces SET payload=NULL,bytes=0"));
    expect((await store.toolDetail(root.id))?.detailAvailable).toBe(false);
    expect((await store.toolDetail(root.id))?.result).toBeUndefined();
  });
  
  it("结构化结果保留可读字段，凭据与图片正文隐藏，大小仍受原有截断限制", () => {
    const captured = toolResultSnapshot({ structuredOutput: { count: 3, image: { type: "image", data: "private-base64", mimeType: "image/png" }, value: "内容" } });
    expect(captured.structuredResult?.text).toContain('"count": 3');
    expect(captured.structuredResult?.text).not.toContain("private-base64");
    expect(toolResultSnapshot({ structuredOutput: { token: "private-token" } }).structuredResult?.text).toContain("已隐藏");
    expect(toolResultSnapshot({ structuredOutput: { content: "长".repeat(20000) } }).structuredResult?.truncated).toBe(true);
    expect(argumentPreview({ command: "curl -H 'Authorization: Bearer private-token'" })).toBe("含凭据的参数已隐藏");
  });

  it("独立快照预算防止工具定义挤空消息，原地脱敏保留周边上下文，内容寻址去重并在过期后自动回收", async () => {
    const heavyTools = Array.from({ length: 30 }, (_, i) => ({
      name: `heavy_tool_${i}`,
      description: `工具描述 ${i} ` + "d".repeat(3200),
      parameters: { type: "object", properties: { token: { type: "number" } } },
    })) as never;
    const sharedSystem = "系统规则与全局约束 ".repeat(150);
    const sharedMsg1 = "第一轮较长问题内容 ".repeat(60);
    const secretLine = "前置保留 ghp_1234567890abcdefghij1234567890 后置保留";
    const snapped = snapshot({
      systemPrompt: sharedSystem,
      tools: heavyTools,
      messages: [
        { role: "user", content: sharedMsg1, timestamp: 1000 },
        { role: "assistant", content: [{ type: "text", text: "准备执行" }, { type: "toolCall", id: "call-1", name: "heavy_tool_0", arguments: { token: 500 } }], timestamp: 1001 } as never,
        { role: "toolResult", toolCallId: "call-1", toolName: "heavy_tool_0", isError: false, content: [{ type: "text", text: secretLine }], timestamp: 1002 } as never,
      ],
    });
    expect(snapped.messages).toHaveLength(3);
    expect(snapped.messages[0]!.text).toBe(sharedMsg1);
    expect(snapped.messages[2]!.text).toContain("前置保留 ");
    expect(snapped.messages[2]!.text).toContain(" 后置保留");
    expect(snapped.messages[2]!.text).not.toContain("ghp_1234567890");
    expect(snapped.messages[1]!.blocks?.some(b => b.kind === "toolCall" && b.id === "call-1")).toBe(true);

    const store = env.REQUESTS.getByName("main");
    const now = Date.now();
    const ids: string[] = [];
    for (let round = 0; round < 5; round++) {
      const id = crypto.randomUUID();
      ids.push(id);
      await store.record({
        request: {
          id, startedAt: now - 5000 + round * 100, endedAt: now - 4950 + round * 100, durationMs: 50,
          thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test",
          status: "done", inputTokens: 100, outputTokens: 20, cacheRead: 0, cacheWrite: null, reasoningTokens: null,
          contextWindow: 32000, contextMetrics: snapped.analysis?.metrics,
        },
        context: snapped,
      });
    }

    await runInDurableObject(store, (_instance, state) => {
      const blobs = state.storage.sql.exec<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM snapshot_blobs GROUP BY kind ORDER BY kind").toArray();
      expect(blobs).toEqual([
        { kind: "message", n: 1 },
        { kind: "system", n: 1 },
        { kind: "tools", n: 1 },
      ]);
      const expected = state.storage.sql.exec(`SELECT
        (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM tool_traces)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS detail_bytes`).one().detail_bytes;
      expect(state.storage.sql.exec<{ detail_bytes: number }>("SELECT detail_bytes FROM request_retention WHERE id=1").one().detail_bytes).toBe(expected);
    });

    // 水合读取新内容寻址详情 + 按需读取单段正文 + summary=1 不透出内部 blob 键
    const summaryOnly = await store.requestSnapshot(ids[0]!, true);
    expect(summaryOnly?.context?.system).not.toHaveProperty("blob");
    expect(summaryOnly?.context).not.toHaveProperty("toolsBlob");
    const hydrated = await store.detail(ids[0]!);
    expect(hydrated?.context?.system.text).toBe(sharedSystem);
    expect(hydrated?.context?.tools.length).toBeGreaterThan(0);
    expect(hydrated?.context?.messages[0]?.text).toBe(sharedMsg1);
    expect((await store.contextPart(ids[0]!, "message:1"))?.paired[0]?.part.text).toContain("前置保留 ");

    // 同 id 覆盖写（running -> running）通过 request_blob_refs 即时回收旧独占块，同时保留仍被引用的共享块
    const overwriteId = ids[0]!;
    const uniqueMsgOld = "仅首版使用的独占长消息 ".repeat(30);
    const uniqueMsgNew = "仅新版使用的独占长消息 ".repeat(30);
    const snapOld = snapshot({ systemPrompt: sharedSystem, messages: [{ role: "user", content: uniqueMsgOld, timestamp: 1500 }] });
    const snapNew = snapshot({ systemPrompt: sharedSystem, messages: [{ role: "user", content: uniqueMsgNew, timestamp: 1501 }] });
    const reqMeta = {
      id: overwriteId, startedAt: now - 4000, endedAt: null, durationMs: null,
      thread: "owner", actor: "thread", purpose: "conversation" as const, provider: "faux", model: "test",
      status: "running" as const, inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, reasoningTokens: null,
      contextWindow: 32000,
    };
    const runningId = crypto.randomUUID();
    await store.record({ request: { ...reqMeta, id: runningId }, context: snapOld });
    await store.record({ request: { ...reqMeta, id: runningId }, context: snapNew });
    await runInDurableObject(store, (_instance, state) => {
      const bodies = state.storage.sql.exec<{ body: string }>("SELECT body FROM snapshot_blobs WHERE kind='message'").toArray().map(r => r.body);
      expect(bodies).not.toContain(uniqueMsgOld);
      expect(bodies).toContain(uniqueMsgNew);
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM snapshot_blobs WHERE kind='system'").one().n).toBe(1);
    });

    // 兼容历史内联存储行（无 blob 字段）
    const legacyId = crypto.randomUUID();
    const legacyPayload = JSON.stringify({ context: snapshot({ systemPrompt: "旧系统", messages: [{ role: "user", content: "旧消息正文", timestamp: 2000 }] }) });
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO requests(id,started,thread,model,purpose,status,record) VALUES(?,?,?,?,?,?,?)",
        legacyId, now, "owner", "faux/test", "conversation", "done",
        JSON.stringify({ id: legacyId, startedAt: now, endedAt: now, durationMs: 0, thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test", status: "done", inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, reasoningTokens: null, contextWindow: 1000 }));
      sql.exec("INSERT INTO request_details(id,started,bytes,payload) VALUES(?,?,?,?)",
        legacyId, now, new TextEncoder().encode(legacyPayload).byteLength, legacyPayload);
    });
    expect((await store.detail(legacyId))?.context?.messages[0]?.text).toBe("旧消息正文");

    // 过期清理后，未被引用的 snapshot_blobs 被回收且计数仍守恒
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec("UPDATE requests SET started=? WHERE id != ?", now - 8 * 86400_000, legacyId);
      state.storage.sql.exec("UPDATE request_details SET started=? WHERE id != ?", now - 8 * 86400_000, legacyId);
      state.storage.sql.exec("UPDATE snapshot_blobs SET updated=?", now - 8 * 86400_000);
    });
    await runDurableObjectAlarm(store);
    await runInDurableObject(store, (_instance, state) => {
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM snapshot_blobs").one().n).toBe(0);
      const expected = state.storage.sql.exec(`SELECT
        (SELECT COALESCE(SUM(bytes),0) FROM request_details)+(SELECT COALESCE(SUM(bytes),0) FROM tool_traces)+(SELECT COALESCE(SUM(bytes),0) FROM snapshot_blobs) AS detail_bytes`).one().detail_bytes;
      expect(state.storage.sql.exec<{ detail_bytes: number }>("SELECT detail_bytes FROM request_retention WHERE id=1").one().detail_bytes).toBe(expected);
    });
  });

  it("captureModels 终态增量更新不擦除上下文，且流拒绝时收敛为 error 而非卡死 running", async () => {
    const base = createModels(), faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const rejectedBase = new Proxy(base, {
      get(target, key) {
        if (key === "streamSimple") {
          return () => ({
            async *[Symbol.asyncIterator]() {},
            result: async () => { throw new Error("upstream_stream_reset"); },
          });
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const pending: Promise<unknown>[] = [];
    const captured = captureModels(rejectedBase, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" });
    await expect(captured.streamSimple(faux.models[0], { messages: [{ role: "user", content: "测试流异常", timestamp: 1 }] }).result()).rejects.toThrow("upstream_stream_reset");
    await Promise.all(pending);

    const store = env.REQUESTS.getByName("main");
    const list = (await store.list({ since: 0, until: Date.now() + 1000, thread: "owner", limit: 5 })).requests;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: "error", error: expect.stringContaining("upstream_stream_reset") });
    const full = await store.detail(list[0]!.id);
    expect(full?.context?.messages[0]?.text).toBe("测试流异常");

    // 即使初始 record() 缺失，recordCompletion() 仍能补写终态元数据
    const lateId = crypto.randomUUID(), at = Date.now();
    await store.recordCompletion({
      id: lateId, startedAt: at - 50, endedAt: at, durationMs: 50, thread: "owner", actor: "thread",
      purpose: "conversation", provider: "faux", model: "test", status: "done", inputTokens: 10, outputTokens: 5,
      cacheRead: 0, cacheWrite: null, reasoningTokens: null, contextWindow: 1000,
    }, { text: "完成正文", chars: 4, truncated: false });
    expect((await store.detail(lateId))?.request.status).toBe("done");
  });

  it("TelemetrySink 合并同 id、异步批量写入并支持 300ms 重试与 settleRunningTools", async () => {
    const store = env.REQUESTS.getByName("main");
    const pending: Promise<unknown>[] = [];
    const sink = new TelemetrySink(env, { waitUntil: p => { pending.push(p); } }, "owner", "thread");
    const now = Date.now();
    const id1 = crypto.randomUUID();
    const traceBase: ToolTrace = {
      id: id1, thread: "owner", actor: "thread",
      binding: { turnId: "turn:sink", runInputId: "in-1", inputId: "in-1", generation: 0 },
      callId: "call-1", name: "read_file", startedAt: now, endedAt: null, status: "running",
      arguments: { text: "{}", chars: 2, truncated: false },
    };
    sink.enqueueTool(traceBase);
    sink.enqueueTool({ ...traceBase, endedAt: now + 20, status: "done", result: { text: "ok", chars: 2, truncated: false } });
    // 同 call_id 二次复用不因旧表 UNIQUE 冲突而抛错
    const id2 = crypto.randomUUID();
    sink.enqueueTool({ ...traceBase, id: id2, startedAt: now + 30, status: "running", endedAt: null });
    await Promise.all(pending);

    expect((await store.toolDetail(id1))?.status).toBe("done");
    expect((await store.toolDetail(id2))?.status).toBe("running");

    // settleRunningTools 将遗留 running 工具收敛为 aborted
    const settled = await store.settleRunningTools("owner", "thread", "turn:sink", "aborted", now + 50);
    expect(settled).toBe(1);
    expect((await store.toolDetail(id2))?.status).toBe("aborted");

    // 首次 recordBatch 失败时自动退避 300ms 重试成功，仍失败才落 ops_logs
    let calls = 0;
    const fakeStore = {
      recordBatch: vi.fn(async () => {
        calls++;
        if (calls === 1) throw new Error("network_lost");
      }),
    };
    const origGet = env.REQUESTS.getByName.bind(env.REQUESTS);
    const spy = vi.spyOn(env.REQUESTS, "getByName").mockImplementation(name => (name === "main" ? fakeStore as unknown as ReturnType<typeof origGet> : origGet(name)));
    const p2: Promise<unknown>[] = [];
    const retrySink = new TelemetrySink(env, { waitUntil: p => { p2.push(p); } }, "owner", "thread");
    retrySink.enqueueTool({ ...traceBase, id: crypto.randomUUID(), startedAt: now + 60 });
    await Promise.all(p2);
    expect(calls).toBe(2);
    spy.mockRestore();
  });

  it("trace_roots 物化索引支持旧表回填、跨时间窗全量汇总、subagent/timeout/agent_send 归并与 pruned 同步", async () => {
    const store = env.REQUESTS.getByName("main");
    const base = Date.now() - 10_000;
    // 先直接向底层表写入未回填的旧数据，验证首次查询 trace_roots 自动回填
    await store.record({
      request: {
        id: "pre-1", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test",
        startedAt: base, endedAt: base + 100, durationMs: 100, status: "done",
        inputTokens: 10, outputTokens: 5, cacheRead: null, cacheWrite: null, reasoningTokens: null, contextWindow: 1000,
        binding: { turnId: "turn:legacy", inputId: "leg-1", generation: 0 },
      },
      context: snapshot({ messages: [{ role: "user", content: "legacy", timestamp: base }] }),
    });
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM trace_roots; DELETE FROM trace_roots_meta;");
      const freshStore = new ExecutionStore(state.storage.sql);
      const backfilled = freshStore.list({ since: base - 1000, until: base + 5000 });
      expect(backfilled.traces.some(t => t.root === "turn:legacy")).toBe(true);
    });
    const listed = await store.agentTraces({ since: base - 1000, until: base + 5000 });
    expect(listed.traces.some(t => t.root === "turn:legacy")).toBe(true);

    // 验证窄时间窗查询仍保留整个根执行树的总计数，且 bindTimeoutReport 归并超时汇报
    const childActor = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    await store.record({
      request: {
        id: "r-root", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test",
        startedAt: base + 1000, endedAt: base + 1100, durationMs: 100, status: "done",
        inputTokens: 50, outputTokens: 10, cacheRead: 20, cacheWrite: 0, reasoningTokens: null, contextWindow: 1000,
        binding: { turnId: "turn:parent", runInputId: "in-parent", inputId: "in-parent", generation: 0 },
      },
      context: snapshot({ messages: [{ role: "user", content: "parent", timestamp: base + 1000 }] }),
    });
    await recordTool(store, {
      id: "t-spawn", thread: "owner", actor: "thread",
      binding: { turnId: "turn:parent", runInputId: "in-parent", inputId: "in-parent", generation: 0 },
      callId: "c-spawn", name: "subagent", startedAt: base + 1120, endedAt: base + 1130, status: "done",
      dispatch: { actor: childActor, inputId: "child-in" },
      arguments: { text: "{}", chars: 2, truncated: false },
    });
    await store.record({
      request: {
        id: "r-child", thread: "owner", actor: childActor, purpose: "subagent", provider: "faux", model: "test",
        startedAt: base + 3000, endedAt: base + 3100, durationMs: 100, status: "done",
        inputTokens: 100, outputTokens: 20, cacheRead: 0, cacheWrite: 0, reasoningTokens: null, contextWindow: 1000,
        binding: { turnId: "turn:sub:c:1", runInputId: "child-in", inputId: "child-in", generation: 0 },
      },
      context: snapshot({ messages: [{ role: "user", content: "child", timestamp: base + 3000 }] }),
    });
    const reportInputId = `subagent-report:${childActor}:timeout@999`;
    await store.record({
      request: {
        id: "r-timeout", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "test",
        startedAt: base + 4000, endedAt: base + 4050, durationMs: 50, status: "done",
        inputTokens: 20, outputTokens: 5, cacheRead: 0, cacheWrite: 0, reasoningTokens: null, contextWindow: 1000,
        binding: { turnId: "turn:timeout-separate", runInputId: reportInputId, inputId: reportInputId, generation: 0 },
      },
      context: snapshot({ messages: [{ role: "user", content: "timeout", timestamp: base + 4000 }] }),
    });
    await store.bindTimeoutReport("owner", childActor, reportInputId, base + 4000);
    const narrow = await store.agentTraces({ since: base + 500, until: base + 2000 });
    const merged = narrow.traces.find(t => t.root === "turn:parent");
    expect(merged).toMatchObject({ requests: 3, children: 1, input: 170, output: 35 });
    expect(narrow.traces.some(t => t.root === "turn:timeout-separate")).toBe(false);
  });

  it("usage() 仅对 status=done 统计延迟并输出 P50/P95/firstEvent；PiStore 按 actor 分层配额保留主线程；RequestsDO 非主实例惰性建表", async () => {
    const store = env.REQUESTS.getByName("main");
    const now = Date.now();
    await store.record({
      request: {
        id: "u1", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "m1",
        startedAt: now - 500, endedAt: now - 400, durationMs: 100, ttftMs: 40, firstEventMs: 25, status: "done",
        inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, reasoningTokens: 3, costUsd: 0.01, contextWindow: 1000,
      },
      context: snapshot({ messages: [{ role: "user", content: "1", timestamp: now }] }),
    });
    await store.record({
      request: {
        id: "u2", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "m1",
        startedAt: now - 300, endedAt: now - 100, durationMs: 200, ttftMs: 80, firstEventMs: 35, status: "done",
        inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, reasoningTokens: 2, costUsd: 0.02, contextWindow: 1000,
      },
      context: snapshot({ messages: [{ role: "user", content: "2", timestamp: now }] }),
    });
    await store.record({
      request: {
        id: "u-int", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "m1",
        startedAt: now - 50, endedAt: now - 50, durationMs: 0, ttftMs: 5000, firstEventMs: 5000, status: "interrupted",
        inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, reasoningTokens: null, contextWindow: 1000,
      },
      context: snapshot({ messages: [{ role: "user", content: "3", timestamp: now }] }),
    });
    const u = await store.usage({ since: now - 3600_000, until: now + 1000 });
    expect(u.summary).toMatchObject({
      requests: 3, doneCount: 2, failed: 1, reasoningTokens: 5, avgDuration: 150, avgTtft: 60, avgFirstEvent: 30, durationP50: 100, durationP95: 200,
    });
    expect(u.summary.costUsd).toBeCloseTo(0.03, 6);

    // topology 子工具归属到对应 child actor 且 1 小时以上运行态自动降为 recent
    const childId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    await recordTool(store, {
      id: "tool-sub", thread: "owner", actor: childId,
      binding: { turnId: "turn:sub:1", inputId: "in-sub", generation: 0 },
      callId: "c-sub", name: "read_file", startedAt: now - 100, endedAt: now - 90, status: "done",
      arguments: { text: "{}", chars: 2, truncated: false },
    });
    const topo = await store.agentTopology();
    expect(topo.nodes.find(n => n.kind === "subagent" && n.actor === childId)).toBeDefined();

    // 非 main DO 不初始化主账本表
    const piTraceDo = env.REQUESTS.getByName("pi-trace:owner");
    await piTraceDo.recordPiSpans([{
      id: "1".repeat(16), trace: "2".repeat(32), parent: "", actor: "thread", inputId: "i1",
      name: "pi.durable.submit", started: now, ended: now + 10, status: "ok", attrs: {}, events: [], links: [], omitted: 0,
    }]);
    await runInDurableObject(piTraceDo, (_instance, state) => {
      const hasRequests = state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'").toArray().length > 0;
      expect(hasRequests).toBe(false);
    });

    // PiStore 分层配额：重型子 agent 写入 > 300 条不挤占 thread 主线程 spans
    await runInDurableObject(piTraceDo, (_instance, state) => {
      const pi = new PiStore(state.storage.sql);
      const makeSpan = (actor: string, n: number) => ({
        id: `${actor.slice(0, 6)}-${n}`.padEnd(16, "0").slice(0, 16),
        trace: "a".repeat(32), parent: "", actor, inputId: "in",
        name: "pi.ai.request", started: now + n, ended: now + n + 1, status: "ok", attrs: {}, events: [], links: [], omitted: 0,
      });
      pi.write(Array.from({ length: 10 }, (_, i) => makeSpan("thread", i)));
      pi.write(Array.from({ length: 300 }, (_, i) => makeSpan("child-heavy", i)));
      const threadCount = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_observations WHERE actor='thread'").one().n;
      const childCount = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_observations WHERE actor='child-heavy'").one().n;
      expect(threadCount).toBe(11);
      expect(childCount).toBe(256);
    });
  });

  it("search+model/purpose 组合筛选、空 delta 不误记 ttft、clearBinding 隔离独立 compact、孤儿 trace_roots 与旧索引清理", async () => {
    const store = env.REQUESTS.getByName("main");
    const now = Date.now();
    await store.record({
      request: {
        id: "combo-1", thread: "owner", actor: "thread", purpose: "conversation", provider: "faux", model: "m-alpha",
        binding: { turnId: "turn:combo-1", runInputId: "in-c1", inputId: "in-c1", generation: 0 },
        startedAt: now - 400, endedAt: now - 300, durationMs: 100, status: "done",
        inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, reasoningTokens: null, contextWindow: 1000,
      },
      context: snapshot({ messages: [{ role: "user", content: "alpha", timestamp: now }] }),
    });
    await store.record({
      request: {
        id: "combo-2", thread: "owner", actor: "thread", purpose: "compaction", provider: "faux", model: "m-beta",
        binding: { turnId: "turn:combo-2", runInputId: "in-c2", inputId: "in-c2", generation: 0 },
        startedAt: now - 200, endedAt: now - 100, durationMs: 100, status: "done",
        inputTokens: 20, outputTokens: 10, cacheRead: 0, cacheWrite: 0, reasoningTokens: null, contextWindow: 1000,
      },
      context: snapshot({ messages: [{ role: "user", content: "beta", timestamp: now }] }),
    });

    const byModel = await store.agentTraces({ since: now - 10_000, until: now + 10_000, search: "combo", model: "faux/m-alpha" });
    expect(byModel.traces.map(t => t.root)).toEqual(["turn:combo-1"]);
    const byPurpose = await store.agentTraces({ since: now - 10_000, until: now + 10_000, search: "combo", purpose: "compaction" });
    expect(byPurpose.traces.map(t => t.root)).toEqual(["turn:combo-2"]);

    // hasTokenDelta 跳过空 content 首包；Harness 回合后 clearBinding 阻止独立 compact 误挂旧根
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const faux = fauxProvider({ models: [{ id: "m-delta" }], tokensPerSecond: Infinity });
    const base = createModels();
    const makeStream = (_m: unknown, _c: unknown, options?: StreamOptions) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onProviderStreamEvent?.({ choices: [{ delta: { role: "assistant", content: "" } }] }, faux.models[0]);
        await new Promise(resolve => setTimeout(resolve, 15));
        await options?.onProviderStreamEvent?.({ choices: [{ delta: { content: "hi" } }] }, faux.models[0]);
        stream.push({ type: "done", reason: "stop", message: { ...fauxAssistantMessage("hi"), model: "m-delta" } });
      })();
      return stream;
    };
    base.setProvider({ ...faux.provider, stream: makeStream, streamSimple: makeStream });

    await runInDurableObject(env.THREAD.getByName("rc-clear-binding-test"), async (_instance, state) => {
      const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "rc_" });
      const trace = requestTrace(env, ctx, "owner", async () => ({
        turnId: "turn:turn-prev", runInputId: "in-prev", inputId: "in-prev", generation: 0,
      }));
      const models = captureModels(base, env, ctx, { thread: "owner", actor: "thread", purpose: "conversation" }, trace.binding);
      const registry = createRegistry();
      registry.install(trace.extension);
      const harness = await Harness.open(storage, { models, registry, settings: { compaction: { enabled: false } } }, BACKGROUND_CONTEXT);
      try {
        const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: faux.provider.id, modelId: "m-delta" } } });
        await (await root.submit({ type: "input", content: "hello" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
        expect(trace.binding()?.turnId).toBe("turn:turn-prev");
        trace.clearBinding();
        expect(trace.binding()).toBeUndefined();
        await models.completeSimple(faux.models[0], { messages: [{ role: "user", content: "compact", timestamp: now }] });
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    });
    await Promise.all(pending);

    const recent = (await store.list({ since: now - 10_000, until: Date.now() + 1000, model: `${faux.provider.id}/m-delta`, limit: 10 })).requests;
    const convReq = recent.find(r => r.purpose === "conversation");
    const compactReq = recent.find(r => r.purpose === "compaction");
    expect(convReq?.firstEventMs).not.toBeNull();
    expect(convReq?.ttftMs).not.toBeNull();
    expect(convReq!.ttftMs!).toBeGreaterThan(convReq!.firstEventMs!);
    expect(compactReq?.binding).toBeUndefined();
    const prevDetail = await store.agentTraceDetail("owner", "turn:turn-prev");
    expect(prevDetail.observations.filter(o => o.kind === "model")).toHaveLength(1);

    // 旧索引已删除；模拟按量逐出请求后 alarm()/prune() 清理孤儿 trace_roots
    await runInDurableObject(store, (_instance, state) => {
      const idx = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'").toArray().map(r => r.name);
      expect(idx).not.toContain("requests_trace_input");
      expect(idx).not.toContain("tool_traces_input");
      state.storage.sql.exec("DELETE FROM requests WHERE id='combo-1'");
    });
    await runDurableObjectAlarm(store);
    await runInDurableObject(store, (_instance, state) => {
      const left = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_roots WHERE thread='owner' AND root='turn:combo-1'").one().n;
      expect(left).toBe(0);
    });
  });

  it("turnProgress 命中局部索引返回活跃态与最新 update_steps，且 alarm() 将 1 秒增量裁剪与每小时全量清理分离", async () => {
    const store = env.REQUESTS.getByName("main"), now = Date.now();
    // 1. 写入运行中请求、运行中工具、主线程 update_steps（含 error 与 subagent 干扰项）
    const arg = { text: "{}", chars: 2, truncated: false };
    await store.record({
      request: {
        id: "prog-req-running",
        startedAt: now - 2000,
        endedAt: null,
        durationMs: null,
        thread: "owner",
        actor: "thread",
        binding: { turnId: "turn:prog-active", inputId: "msg:prog-active", generation: 0 },
        purpose: "conversation",
        provider: "faux",
        model: "test",
        status: "running",
        inputTokens: null,
        outputTokens: null,
        cacheRead: null,
        cacheWrite: null,
        reasoningTokens: null,
        contextWindow: 1000,
      },
      context: snapshot({ messages: [] }),
    });
    await recordTool(store, {
      id: "prog-tool-steps-ok",
      thread: "owner",
      actor: "thread",
      binding: { turnId: "turn:prog-done", inputId: "msg:prog-done", generation: 0 },
      callId: "c-steps-1",
      name: "update_steps",
      startedAt: now - 3000,
      endedAt: now - 2900,
      status: "done",
      arguments: arg,
      steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "in_progress" }],
    });
    await recordTool(store, {
      id: "prog-tool-steps-err",
      thread: "owner",
      actor: "thread",
      binding: { turnId: "turn:prog-done", inputId: "msg:prog-done", generation: 0 },
      callId: "c-steps-2",
      name: "update_steps",
      startedAt: now - 2500,
      endedAt: now - 2400,
      status: "error",
      arguments: arg,
      steps: [{ title: "错误步骤", status: "failed" }],
    });
    await recordTool(store, {
      id: "prog-tool-steps-sub",
      thread: "owner",
      actor: "subagent:1",
      binding: { turnId: "turn:prog-done", inputId: "msg:prog-done", generation: 0 },
      callId: "c-steps-3",
      name: "update_steps",
      startedAt: now - 2000,
      endedAt: now - 1900,
      status: "done",
      arguments: arg,
      steps: [{ title: "子代理步骤", status: "done" }],
    });
    await recordTool(store, {
      id: "prog-tool-other",
      thread: "owner",
      actor: "thread",
      binding: { turnId: "turn:prog-idle", inputId: "msg:prog-idle", generation: 0 },
      callId: "c-other",
      name: "read_file",
      startedAt: now - 1500,
      endedAt: now - 1400,
      status: "done",
      arguments: arg,
    });

    const progress = await store.turnProgress("owner", ["turn:prog-active", "turn:prog-done", "turn:prog-idle"]);
    expect(progress).toEqual([
      { turnId: "turn:prog-active", active: true, steps: [] },
      { turnId: "turn:prog-done", active: false, steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "in_progress" }] },
    ]);

    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const planReq = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT thread, turn_id FROM requests WHERE status='running'").toArray().map(r => r.detail).join(" ");
      const planTool = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT thread, turn_id FROM tool_traces WHERE json_extract(record,'$.status')='running'").toArray().map(r => r.detail).join(" ");
      const planSteps = sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT json_extract(k.record,'$.steps') FROM tool_traces k WHERE k.thread=? AND k.turn_id=? AND json_extract(k.record,'$.name')='update_steps' AND COALESCE(json_extract(k.record,'$.actor'),'thread')='thread' AND json_extract(k.record,'$.status')!='error' AND json_type(k.record,'$.steps')='array' ORDER BY k.started DESC LIMIT 1`, "owner", "turn:prog-done").toArray().map(r => r.detail).join(" ");
      expect(planReq).toContain("requests_running_idx");
      expect(planTool).toContain("tool_traces_running_idx");
      expect(planSteps).toContain("tool_traces_update_steps");
    });

    // 2. 首次 alarm 执行全量 prune 并写入 requests:lastFullPruneAt；1 小时内再次触发 alarm 仅运行增量 retention.trim()
    expect(await runDurableObjectAlarm(store)).toBe(true);
    await runInDurableObject(store, async (_instance, state) => {
      const stamp = await state.storage.get<number>("requests:lastFullPruneAt");
      expect(typeof stamp).toBe("number");
      state.storage.sql.exec("INSERT INTO codemode_catalogs(digest,updated,bytes,payload) VALUES('expired-test',?,2,'{}')", now - 8 * 86400_000);
    });
    expect(await runDurableObjectAlarm(store)).toBe(true);
    await runInDurableObject(store, (_instance, state) => {
      // 未到每小时全量 prune 间隔，增量 trim 不会扫删 codemode_catalogs
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codemode_catalogs WHERE digest='expired-test'").one().n).toBe(1);
    });
  });

  it("ExecutionStore.list() 将结构化与搜索筛选下推到底层索引，且分页零排序与零全表扫描", async () => {
    const store = env.REQUESTS.getByName("main"), now = Date.now(), arg = { text: "{}", chars: 2, truncated: false };
    const reqBase = { endedAt: now + 10, durationMs: 10, inputTokens: 1, outputTokens: 1, cacheRead: null, cacheWrite: null, reasoningTokens: null, contextWindow: 1000 };
    await store.record({
      request: { ...reqBase, id: "push-direct", startedAt: now - 5000, thread: "owner", actor: "thread", binding: { turnId: "turn:push-direct", inputId: "msg:direct", generation: 0 }, purpose: "conversation", provider: "faux", model: "direct-m", status: "done" },
      context: snapshot({ messages: [] }),
    });
    await recordTool(store, {
      id: "push-tool-direct", thread: "owner", actor: "thread",
      binding: { turnId: "turn:push-direct", inputId: "msg:direct", generation: 0 },
      callId: "c-direct", name: "direct_needle_tool", startedAt: now - 4900, endedAt: now - 4850, status: "done", arguments: arg,
    });
    await store.recordTurnTiming({
      thread: "owner", inputId: "msg:timing-only", turnId: "turn:timing-only", kind: "chat", origin: "qq",
      receivedAt: now - 5100, admittedAt: now - 5050, firstDeliveredAt: now - 4950, endedAt: now - 4800,
      queueWaitMs: 5, deliveryWaitMs: 5, totalMs: 300, status: "done",
    });
    await store.record({
      request: { ...reqBase, id: "push-orphan", startedAt: now - 4000, thread: "owner", actor: "thread", purpose: "compaction", provider: "faux", model: "orphan-m", status: "error", error: "boom" },
      context: snapshot({ messages: [] }),
    });
    await recordTool(store, {
      id: "push-dispatch-parent", thread: "owner", actor: "thread",
      binding: { turnId: "turn:push-root", inputId: "msg:root", generation: 0 },
      callId: "c-spawn", name: "subagent", startedAt: now - 3000, endedAt: now - 2950, status: "done", arguments: arg,
      dispatch: { actor: "sub:alpha", inputId: "msg:child-1" },
    });
    await store.record({
      request: { ...reqBase, id: "push-child-req", startedAt: now - 2900, thread: "owner", actor: "sub:alpha", binding: { turnId: "turn:child-1", inputId: "msg:child-1", generation: 0 }, purpose: "subagent", provider: "faux", model: "child-m", status: "done" },
      context: snapshot({ messages: [] }),
    });
    await recordTool(store, {
      id: "push-child-tool", thread: "owner", actor: "sub:alpha",
      binding: { turnId: "turn:child-1", inputId: "msg:child-1", generation: 0 },
      callId: "c-child", name: "child_probe_tool", startedAt: now - 2850, endedAt: now - 2800, status: "done", arguments: arg,
    });

    const qBase = { since: now - 10_000, until: now + 10_000 };
    expect((await store.agentTraces({ ...qBase, model: "faux/orphan-m", purpose: "compaction", status: "error" })).traces.map(t => t.root)).toEqual(["request:push-orphan"]);
    expect((await store.agentTraces({ ...qBase, model: "faux/child-m", purpose: "subagent", status: "done" })).traces.map(t => t.root)).toEqual(["turn:push-root"]);
    expect((await store.agentTraces({ ...qBase, actor: "sub:alpha" })).traces.map(t => t.root)).toEqual(["turn:push-root"]);
    expect((await store.agentTraces({ ...qBase, turnId: "turn:push-direct" })).traces.map(t => t.root)).toEqual(["turn:push-direct"]);
    expect((await store.agentTraces({ ...qBase, turnId: "turn:child-1" })).traces.map(t => t.root)).toEqual(["turn:push-root"]);
    expect((await store.agentTraces({ ...qBase, search: "push-orphan" })).traces.map(t => t.root)).toEqual(["request:push-orphan"]);
    expect((await store.agentTraces({ ...qBase, search: "direct_needle_tool" })).traces.map(t => t.root)).toEqual(["turn:push-direct"]);
    expect((await store.agentTraces({ ...qBase, search: "msg:timing-only" })).traces.map(t => t.root)).toEqual(["turn:timing-only"]);
    expect((await store.agentTraces({ ...qBase, search: "child_probe_tool" })).traces.map(t => t.root)).toEqual(["turn:push-root"]);
    expect((await store.agentTraces({ ...qBase, search: "sub:alpha", model: "faux/child-m" })).traces.map(t => t.root)).toEqual(["turn:push-root"]);
    expect((await store.agentTraces({ ...qBase, search: "sub:alpha", model: "faux/direct-m" })).traces).toEqual([]);

    // 同毫秒跨线程/多根按索引顺序稳定分页，无重复或漏页
    await runInDurableObject(store, (_inst, state) => {
      state.storage.transactionSync(() => {
        for (const [idx, thr] of ["group:a", "group:b", "group:c", "owner"].entries()) {
          for (let k = 0; k < 3; k++) {
            state.storage.sql.exec(
              "INSERT INTO trace_roots(thread,root,started,last,requests) VALUES (?,?,?,?,1)",
              thr, `turn:same-${idx}-${k}`, now - 100, now - 100,
            );
          }
        }
      });
    });
    const seenRoots: string[] = [];
    let cursor: { at: number; id: string } | undefined;
    for (let pageNo = 0; pageNo < 5; pageNo++) {
      const page = await store.agentTraces({ since: now - 200, until: now + 10, ...(cursor ? { cursor } : {}) });
      seenRoots.push(...page.traces.map(t => `${t.thread}/${t.root}`));
      cursor = page.next ? JSON.parse(page.next) as { at: number; id: string } : undefined;
      if (!cursor) break;
    }
    expect(seenRoots).toHaveLength(12);
    expect(new Set(seenRoots).size).toBe(12);

    await runInDurableObject(store, (_inst, state) => {
      const execStore = new ExecutionStore(state.storage.sql);
      const queries: TraceQuery[] = [
        qBase,
        { ...qBase, thread: "owner", model: "faux/child-m", purpose: "subagent", status: "done" },
        { ...qBase, actor: "sub:alpha", turnId: "turn:child-1" },
        { ...qBase, search: "needle", model: "faux/direct-m" },
      ];
      for (const q of queries) {
        const built = execStore.buildListQuery(q);
        const plan = state.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${built.sql}`, ...built.args)
          .toArray().map(r => r.detail).join("\n");
        expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
        expect(plan).not.toMatch(/\bSCAN (?:requests|tool_traces|turn_timings|trace_roots|agent_observations)\b/);
        expect(plan).toMatch(/trace_roots_started|trace_roots_thread/);
      }
    });
  });

  it("pruneLedgerBatch 分批上限、游标分段孤儿扫描与 alarm() 多轮排空", async () => {
    const store = env.REQUESTS.getByName("main"), now = Date.now();
    await runInDurableObject(store, (_inst, state) => {
      const sql = state.storage.sql;
      const execStore = new ExecutionStore(sql);
      state.storage.transactionSync(() => {
        for (let i = 0; i < 5; i++) {
          sql.exec("INSERT INTO ops_logs(at,level,event,record) VALUES (?,'error','e','{}')", now - 40 * 86_400_000 + i);
        }
        for (let i = 0; i < 4; i++) {
          sql.exec("INSERT INTO requests(seq,id,started,thread,model,purpose,status,record,turn_id) VALUES (?,?,?,?,?,?,?,?,?)",
            100 + i, `live-req-${i}`, now - 1000, "owner", "m", "conversation", "done", "{}", `turn:live-${i}`);
          sql.exec("INSERT INTO tool_traces(id,thread,turn_id,call_id,started,revision,record,bytes) VALUES (?,?,?,?,?,?,?,0)",
            `live-tool-${i}`, "owner", `turn:live-${i}`, `c-${i}`, now - 7200_000 + i, 1, JSON.stringify({ status: "done" }));
          sql.exec("INSERT INTO tool_traces(id,thread,turn_id,call_id,started,revision,record,bytes) VALUES (?,?,?,?,?,?,?,0)",
            `orphan-tool-${i}`, "owner", `turn:missing-${i}`, `c-o-${i}`, now - 7200_000 + i, 1, JSON.stringify({ status: "done" }));
        }
        for (let i = 0; i < 3; i++) {
          sql.exec("INSERT INTO snapshot_blobs(digest,kind,updated,bytes,body) VALUES (?,'system',?,4,'dead')", `dead-blob-${i}`, now - 1000);
          sql.exec("INSERT INTO trace_roots(thread,root,started,last) VALUES ('owner',?,?,?)", `turn:ghost-${i}`, now - 1000, now - 1000);
        }
      });

      let cursor = initialPruneCursor();
      let passes = 0;
      const liveStub = { pruneExpired: () => {} };
      while (true) {
        passes++;
        const opsBefore = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ops_logs").one().n;
        const blobsBefore = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM snapshot_blobs WHERE digest LIKE 'dead-blob-%'").one().n;
        const toolsBefore = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tool_traces WHERE id LIKE 'orphan-tool-%'").one().n;
        const rootsBefore = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_roots WHERE root LIKE 'turn:ghost-%'").one().n;
        const prevCursor = { ...cursor };
        const res = pruneLedgerBatch(sql, now, cursor, execStore, liveStub, { batchSize: 2, scanChunk: 3 });
        cursor = res.cursor;
        const deletedThisPass =
          (opsBefore - sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ops_logs").one().n) +
          (blobsBefore - sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM snapshot_blobs WHERE digest LIKE 'dead-blob-%'").one().n) +
          (toolsBefore - sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tool_traces WHERE id LIKE 'orphan-tool-%'").one().n) +
          (rootsBefore - sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_roots WHERE root LIKE 'turn:ghost-%'").one().n);
        expect(deletedThisPass).toBeLessThanOrEqual(2);
        if (prevCursor.blobsRowid === -1) expect(cursor.blobsRowid).toBe(-1);
        if (!res.more) break;
        expect(passes).toBeLessThan(30);
      }

      expect(passes).toBeGreaterThan(5);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ops_logs").one().n).toBe(0);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM snapshot_blobs WHERE digest LIKE 'dead-blob-%'").one().n).toBe(0);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tool_traces WHERE id LIKE 'orphan-tool-%'").one().n).toBe(0);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_roots WHERE root LIKE 'turn:ghost-%'").one().n).toBe(0);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tool_traces WHERE id LIKE 'live-tool-%'").one().n).toBe(4);
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE id LIKE 'live-req-%'").one().n).toBe(4);
      expect(cursor).toEqual({
        requestDetailsRowid: -1,
        blobsRowid: -1,
        toolOrphansRowid: -1,
        dispatchOrphansRowid: -1,
        traceRootsRowid: -1,
      });
    });

    await reset();
    const store2 = env.REQUESTS.getByName("main");
    await runInDurableObject(store2, async (_inst, state) => {
      await state.storage.delete("requests:lastFullPruneAt");
      await state.storage.delete("requests:pruneCursor");
      state.storage.transactionSync(() => {
        for (let i = 0; i < 205; i++) {
          state.storage.sql.exec("INSERT INTO codemode_catalogs(digest,updated,bytes,payload) VALUES (?,?,2,'{}')", `exp-${i}`, now - 8 * 86_400_000);
        }
      });
      await state.storage.setAlarm(Date.now() + 1000);
    });
    expect(await runDurableObjectAlarm(store2)).toBe(true);
    await runInDurableObject(store2, async (_inst, state) => {
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codemode_catalogs").one().n).toBe(5);
      expect(await state.storage.get("requests:lastFullPruneAt")).toBeUndefined();
      expect(await state.storage.get("requests:pruneCursor")).toBeDefined();
    });
    expect(await runDurableObjectAlarm(store2)).toBe(true);
    await runInDurableObject(store2, async (_inst, state) => {
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codemode_catalogs").one().n).toBe(0);
      expect(await state.storage.get("requests:pruneCursor")).toBeUndefined();
      expect(typeof await state.storage.get<number>("requests:lastFullPruneAt")).toBe("number");
    });
  });
});
