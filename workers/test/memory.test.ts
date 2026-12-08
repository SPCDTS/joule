import { abortAllDurableObjects, env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { threadView } from "../src/admin/read-views";
import { runConsolidate, synthesizeProfile } from "../src/maintenance/consolidate";
import { MEMORY_EXTRACT_PROMPT, MemoryExtractor, directComplete } from "../src/memory/extractor";
import { MemoryStore, memoryHash, renderCommitmentsSection, renderLines, renderMemoryDeltasSection, renderMemorySection } from "../src/memory/store";
import { parseMemoryTime } from "../src/memory/types";
import { createMemoryTools, type MemoryBinding } from "../src/memory/tools";
import * as models from "../src/models";
import worker from "../src/index";
import { TOKEN, fakeRemote, input, scriptedModel } from "./helpers";

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const owner = () => env.THREAD.getByName("owner");
async function useStore<T>(fn: (store: MemoryStore, state: DurableObjectState) => Promise<T>, now = () => 1000) {
  await owner().stats();
  return runInDurableObject(owner(), (_inst, state) => fn(new MemoryStore(new DurableObjectSqliteDatabase(state.storage), "owner", now), state));
}

function scriptTools(steps: { name: string; args: JsonObject }[], profileReply?: string) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const outputs: string[] = [], offers: string[][] = [], sections: (string | null)[] = [], prompts: string[] = [], captured = new Set<string>();
  const respond: FauxResponseFactory = transcript => {
    faux.setResponses([respond]);
    for (const m of transcript.messages) if (m.role === "system") {
      if (m.toolsAdded) offers.push(m.toolsAdded.map(t => t.name));
      if (m.sections?.memory !== undefined) sections.push(m.sections.memory);
    }
    const lastUser = transcript.messages.findLast(m => m.role === "user");
    const uText = typeof lastUser?.content === "string" ? lastUser.content : "";
    if (uText.includes("<有效条目>")) {
      prompts.push(uText);
      return fauxAssistantMessage(JSON.stringify({ profile: profileReply ?? "清理后画像" }));
    }
    const last = transcript.messages.findLast(m => m.role === "toolResult");
    if (last?.role === "toolResult" && !captured.has(last.toolCallId)) {
      captured.add(last.toolCallId);
      outputs.push(last.content.filter(c => c.type === "text").map(c => c.text).join("\n"));
    }
    const next = steps.shift();
    return next ? fauxAssistantMessage(fauxToolCall(next.name, next.args), { stopReason: "toolUse" }) : fauxAssistantMessage("done");
  };
  faux.setResponses([respond]);
  vi.spyOn(models, "openModels").mockImplementation(() => { const m = createModels(); m.setProvider(faux.provider); return m; });
  return { outputs, offers, sections, prompts };
}

describe("memory store, tools, extractor and consolidation", () => {
  it("deduplicates hashes, suppresses forgotten extractor writes, filters temporal windows, and renders fenced sections", async () => {
    let sec = 1000;
    await useStore(async (store, state) => {
      const old = await store.remember({ kind: "preference", text: "喜欢旧咖啡", author: "dashboard", until: 9999999999 });
      const winner = await store.remember({ kind: "preference", text: "  ＣＯＦＦＥＥ   优先。", author: "dashboard" });
      const dup = await store.remember({ kind: "preference", text: "coffee 优先!", author: "dashboard" }, { supersedes: old.row.id });
      expect(dup).toMatchObject({ duplicate: true, row: { id: winner.row.id }, superseded: { status: "superseded" } });
      expect(winner.row.hash).toBe(memoryHash("owner", "preference", "coffee 优先"));

      await store.forget(winner.row.id);
      expect(await store.forget(winner.row.id)).toBe(false);
      await expect(store.remember({ kind: "preference", text: "coffee 优先", author: "extractor" })).rejects.toThrow("forgotten_suppressed");
      expect(await store.restore(winner.row.id)).toMatchObject({ status: "active", author: "dashboard" });

      const ep = await store.remember({ kind: "episode", text: "去杭州出差", author: "dashboard", since: 500, until: 600 });
      const exp = await store.remember({ kind: "fact", text: "临时住址", author: "dashboard", since: 500, until: 900 });
      expect((await store.search({ query: "杭州" })).rows.map(r => r.id)).toEqual([ep.row.id]);
      expect((await store.search({ query: "临时住址" })).rows).toEqual([]);
      expect((await store.search({ query: "临时住址", history: true })).rows.map(r => r.id)).toEqual([exp.row.id]);

      await store.writeProfile("初始画像</memory>正文", "none");
      sec = 1001;
      await store.remember({ kind: "fact", text: "新事实</memory>测试", author: "qq:10000001", since: 500 });
      await store.remember({ kind: "commitment", text: "周五提交报告", author: "qq:10000001", due_at: parseMemoryTime("2026-09-18 18:00") });
      const mem = await renderMemorySection(store, { includeCommitments: false });
      expect(mem).toContain("初始画像</memory_>正文");
      expect(mem).toContain("新事实</memory_>测试");
      expect(mem).not.toContain("周五提交报告");
      const profileOnly = await renderMemorySection(store, { includeCommitments: false, includeDeltas: false });
      expect(profileOnly).toContain("初始画像</memory_>正文");
      expect(profileOnly).not.toContain("新事实</memory_>测试");
      const deltasOnly = await renderMemoryDeltasSection(store);
      expect(deltasOnly).toContain("新事实</memory_>测试");
      expect(deltasOnly).not.toContain("初始画像");
      expect(await renderCommitmentsSection(store)).toContain("周五提交报告");
      expect(renderLines((await store.search({ query: "报告" })).rows).text).toContain("截止 2026-09-18 18:00");
    }, () => sec);
  });

  it("blocks subagent/schedule rule edits, guards admin commitments, and isolates namespaces across Harness turns", async () => {
    await owner().stats();
    await runInDurableObject(owner(), async (inst, state) => {
      const store = new MemoryStore(new DurableObjectSqliteDatabase(state.storage), "owner");
      const rule = await store.remember({ kind: "rule", text: "既有规则", author: "qq:10000001" });
      let binding: MemoryBinding = { ns: "owner", owner: true, userId: "10000001", turnId: "t1", scope: "private:10000001", messageId: "m1", origin: "subagent" };
      const tools = createMemoryTools(store, async () => binding);
      const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(args as never, {} as never, {} as never);
      for (const origin of ["subagent", "schedule"] as const) {
        binding = { ...binding, origin };
        expect((await call("mem_remember", { text: "篡改", kind: "rule" })).isError).toBe(true);
        expect((await call("mem_remember", { text: "借取代删", kind: "fact", supersedes: rule.row.id })).isError).toBe(true);
        expect((await call("mem_update", { id: rule.row.id, text: "修改" })).isError).toBe(true);
        expect((await call("mem_forget", { id: rule.row.id, reason: "绕过" })).isError).toBe(true);
      }
      const com = await store.remember({ kind: "commitment", text: "现有待办", author: "qq:10000001" });
      await expect(inst.saveMemory("owner", null, { kind: "commitment", text: "新建待办" })).rejects.toThrow("memory_admin:invalid");
      expect((await inst.saveMemory("owner", com.row.id, { kind: "commitment", text: "现有待办", done_at: 1700000000 })).done_at).toBe(1700000000);
    });

    const seen = scriptTools([
      { name: "mem_remember", args: { kind: "fact", text: "喜欢深蓝配色" } },
      { name: "mem_search", args: { query: "深蓝" } },
    ]);
    await owner().submit(input(1, "记住我喜欢深蓝", 10000001));
    expect(seen.outputs.join("\n")).toContain("喜欢深蓝配色");
    expect((await threadView(env, "group:200000001").memoryList("group:200000001", { query: "深蓝" })).items).toEqual([]);
  });

  it("self-heals polluted profiles on forgetMemory and runs extractor/consolidation safety gates", async () => {
    const seen = scriptTools([], "群组清理后画像");
    const group = env.THREAD.getByName("group:200000001");
    await group.saveMemory("group:200000001", null, { kind: "fact", text: "群旧偏好" });
    await group.saveMemory("group:200000001", null, { kind: "fact", text: "群保留事实" });
    await group.writeProfile("group:200000001", "群旧偏好画像", "none");
    await group.forgetMemory("group:200000001", 1);
    await expect.poll(async () => (await threadView(env, "group:200000001").memoryList("group:200000001", { status: "active" })).profile.text).toBe("群组清理后画像");
    expect(seen.prompts[0]).not.toContain("群旧偏好");

    await useStore(async (store, state) => {
      const turn = "turn-ex-1", userText = "我叫阿青，以后叫我阿青；不要泄露 Bearer sk-test-secret，另外明天提交周报。";
      await store.db.run("INSERT INTO inbound(message_id, platform_message_id, user_id, text, received_at, status, chat_kind, chat_id, nickname, turn_id) VALUES (?, ?, '10000001', ?, 1700000000, 'done', 'private', '10000001', '成员', ?)", "in-1", "src-1", userText, turn);
      await store.db.run("INSERT INTO outbox(message_id, text, sent_at, turn_id) VALUES (?, '好。', 1700000001000, ?)", "out-1", turn);

      await store.remember({ kind: "fact", subject: "self", text: "避免泄露密钥", author: "dashboard" });
      const extractPrompts: string[] = [];
      const extractor = new MemoryExtractor(store, async prompt => {
        extractPrompts.push(prompt);
        return {
          text: JSON.stringify([
            { kind: "preference", subject: "self", text: "叫我阿青", confidence: 0.9, quote: "以后叫我阿青" },
            { kind: "fact", subject: "self", text: "sk-test-secret", confidence: 0.9, quote: "sk-test-secret" },
            { kind: "fact", subject: "self", text: "低置信条目", confidence: 0.4, quote: "我叫阿青" },
            { kind: "fact", subject: "self", text: "未引用原文", confidence: 0.95, quote: "完全不存在的话" },
          ]),
        };
      }, () => true);
      await extractor.enqueue(turn);
      await extractor.drain(0);
      expect(extractPrompts[0]).toContain("[fact·显式]");
      expect((await store.search({ query: "阿青" })).rows).toHaveLength(1);
      expect((await store.search({ query: "低置信" })).rows).toHaveLength(0);

      // Consolidate synthesizes profile safely & rejects secrets
      const fakeComp = vi.fn(async (_prompt: string) => ({ text: JSON.stringify({ profile: "偏好：简称阿青" }) }));
      const prof = await synthesizeProfile(store, fakeComp, { force: true });
      expect(prof.result).toBe("synthesized");
      expect(fakeComp.mock.calls[0]?.[0]).toContain('"updated":"');
      expect(fakeComp.mock.calls[0]?.[0]).not.toContain("800～1100");
      expect((await store.profile()).text).toBe("偏好：简称阿青");
      await runConsolidate({ store, kv: state.storage, complete: fakeComp, now: Date.now() }, { force: true });

      // >50 extract_queue overflow evicts oldest into extract_receipts(turn_id, at) without swapping columns
      let tick = 1_700_000_000_000;
      const capped = new MemoryExtractor(store, async () => ({ text: "[]" }), () => true, undefined, () => tick++);
      for (let i = 0; i < 53; i++) await capped.enqueue(`turn-overflow-${i}`);
      const qCount = await store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM extract_queue");
      expect(qCount?.n).toBe(50);
      const receipts = await store.db.all<{ turn_id: string; at: number }>("SELECT turn_id, at FROM extract_receipts WHERE turn_id LIKE 'turn-overflow-%' ORDER BY rowid");
      expect(receipts.map(r => r.turn_id)).toEqual(["turn-overflow-0", "turn-overflow-1", "turn-overflow-2"]);
      expect(receipts.every(r => typeof r.at === "number" && r.at >= 1_700_000_000_000)).toBe(true);
      const fullEvents = await store.db.all<{ detail: string }>("SELECT detail FROM events WHERE kind='memory_extract' AND json_extract(detail,'$.reason')='queue_full'");
      expect(fullEvents).toHaveLength(3);
    });
    expect(MEMORY_EXTRACT_PROMPT.length).toBeGreaterThan(10);
    expect(typeof directComplete).toBe("function");
  });

  it("backfills legacy owner brain idempotently, isolates MindDO projections across channels, and exposes /admin/mind/* routes", async () => {
    await useStore(async store => {
      await store.writeProfile("主人画像：工程师", "none");
      await store.remember({ kind: "preference", text: "偏好深色模式", author: "dashboard" });
      await store.remember({ kind: "fact", text: "由提取器确认的习惯", author: "extractor" });
      await store.remember({ kind: "fact", text: "已过期的临时约束", author: "dashboard", until: Math.floor(Date.now() / 1000) - 60 });
      await store.remember({ kind: "commitment", text: "周五前写完周报", author: "dashboard", due_at: Math.floor((Date.now() + 3600_000) / 1000) });
    });
    const reg = env.REGISTRY.getByName("main");
    const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
    await worker.fetch(new Request("https://test/admin/persona", { method: "PUT", headers: auth, body: JSON.stringify({ text: "我是 Joule，独立个人助手。", expected: (await reg.persona()).revision }) }), { ...env, ADMIN_TOKEN: TOKEN });

    const mind = env.MIND.getByName("main");
    const first = await mind.ensureBackfill();
    expect(first.alreadyDone).toBe(false);
    expect(first.backfilledMemories).toBe(2);
    expect(first.backfilledCommitments).toBe(1);
    const syncedMems = await mind.searchMemories();
    expect(syncedMems.find(m => m.text === "偏好深色模式")?.trust).toBe("owner_direct");
    expect(syncedMems.find(m => m.text === "由提取器确认的习惯")?.trust).toBe("joule_verified");
    expect(syncedMems.some(m => m.text === "已过期的临时约束")).toBe(false);
    await runInDurableObject(mind, async (_i, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });

    // Idempotent second run & non-destructive legacy storage
    const second = await mind.ensureBackfill();
    expect(second.alreadyDone).toBe(true);
    expect((await useStore(s => s.list())).items).toHaveLength(4);

    // Owner tools + external tools end-to-end
    const ownerSeen = scriptedModel([
      { name: "mind_person", args: { action: "upsert", displayName: "Bob", relationship: "同事", channel: "qq", externalId: "10000003" } },
      { name: "mind_remember", args: { domain: "self", visibility: "public_self", text: "Joule 喜欢帮助大家" } },
      { name: "mind_commitment", args: { action: "create", title: "提交季度总结" } },
      { name: "", args: {} },
    ]);
    await owner().submit(input(1, "记录联系人和待办", 10000001));
    expect(ownerSeen.outputs.join("\n")).toContain("提交季度总结");

    const extSeen = scriptedModel([
      { name: "note_observation", args: { text: "Bob 最近在学 Rust" } },
      { name: "relay_to_owner", args: { summary: "Bob 问周六是否聚餐" } },
      { name: "mem_remember", args: { kind: "fact", text: "普通群聊旧工具仍独立或仅限本群" } },
      { name: "send_message", args: { text: "好的，已帮你转达", final: true } },
    ]);
    await env.THREAD.getByName("private:10000003").submit(input(2, "帮我转告主人周六聚餐", 10000003));
    expect(extSeen.outputs.some(o => o.includes('"status":"noted"'))).toBe(true);
    expect(extSeen.outputs.some(o => o.includes('"status":"queued_for_owner"'))).toBe(true);
    expect(extSeen.outputs.join("\n")).not.toContain("工程师");

    // Strict Information Wall in DO projection
    const bobProj = await mind.projectContext({ kind: "external", thread: "private:10000003", channel: "qq", senderId: "10000003" });
    expect(bobProj.ownerText).toBeUndefined();
    expect(bobProj.commitmentsText).toBeUndefined();
    expect(bobProj.inboxText).toBeUndefined();
    expect(bobProj.memoryText).toContain("Joule 喜欢帮助大家");
    expect(bobProj.memoryText).toContain("Bob 最近在学 Rust");
    expect(bobProj.memoryText).not.toContain("偏好深色模式");

    const strangerProj = await mind.projectContext({ kind: "external", thread: "private:10000099", channel: "qq", senderId: "10000099" });
    expect(strangerProj.memoryText ?? "").not.toContain("Bob 最近在学 Rust");

    const ownerProj = await mind.projectContext({ kind: "owner", thread: "owner" });
    expect(ownerProj.ownerText).toContain("主人画像：工程师");
    expect(ownerProj.inboxText).toContain("Bob 问周六是否聚餐");

    // Admin HTTP endpoints
    const ov = await worker.fetch(new Request("https://test/admin/mind/overview", { headers: auth }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(ov.status).toBe(200);
    expect(await ov.json()).toMatchObject({ counts: { inboxUnread: 1 } });

    const inbox = await (await worker.fetch(new Request("https://test/admin/mind/inbox", { headers: auth }), { ...env, ADMIN_TOKEN: TOKEN })).json<{ items: { id: string }[] }>();
    const ack = await worker.fetch(new Request(`https://test/admin/mind/inbox/${inbox.items[0]!.id}/ack`, { method: "POST", headers: auth }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(ack.status).toBe(200);
    expect((await mind.listInbox("unread"))).toHaveLength(0);
  });

  it("fires due commitment via MindDO.alarm() into work:commitment:<id> and handles Tier 2 ActionProposal lifecycle", async () => {
    const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
    expect((await worker.fetch(new Request("https://test/admin/mind/commitments", { method: "POST", headers: auth, body: JSON.stringify({ title: "越界时间戳", dueAt: 5_000_000_000_000 }) }), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(400);

    const ghEndpoint = "https://mcp.github.test/mcp";
    const remote = fakeRemote(ghEndpoint);
    const ghTool = { name: "create_issue", description: "Create issue", inputSchema: { type: "object" as const, properties: { title: { type: "string" }, token: { type: "string" } }, required: ["title"], additionalProperties: false } };
    remote.state.tools = [ghTool];
    const reg = env.REGISTRY.getByName("main");
    const put = await reg.mcpServerPut({ id: "github", url: ghEndpoint, auth: "none" }, "absent");
    const probed = await reg.mcpServerProbe("github", put.revision, { tools: [ghTool] });
    await reg.mcpServerActivate("github", probed.revision, { allow: ["create_issue"], readOnly: [], resourceAllow: [] });

    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const toolOutputs: string[] = [];
    let refreshed = false, step = 0;
    const respond: FauxResponseFactory = transcript => {
      faux.setResponses([respond]);
      for (const m of transcript.messages) if (m.role === "toolResult") toolOutputs.push(m.content.filter(b => b.type === "text").map(b => b.text).join(""));
      const sectionText = transcript.messages.filter(m => m.role === "system").map(m => Object.values(m.sections ?? {}).join("\n")).join("\n");
      const nativeName = /mcp_github_create_issue_[a-f0-9]+/.exec(sectionText)?.[0];
      const latest = transcript.messages.findLast(m => m.role !== "system");
      if (latest?.role === "user" || latest?.role === "toolResult") {
        if (!nativeName && !refreshed) {
          refreshed = true;
          return fauxAssistantMessage(fauxToolCall("codemode", { code: "text(await tools.mcp_refresh_tools({}))" }), { stopReason: "toolUse" });
        }
        if (nativeName) {
          step++;
          if (step === 1) return fauxAssistantMessage(fauxToolCall("codemode", { code: `text(await tools[${JSON.stringify(nativeName)}]({ token: "sk-secret1234567890abcdef", title: "Q4 发票" }))` }), { stopReason: "toolUse" });
          if (step === 2) return fauxAssistantMessage(fauxToolCall("send_message", { text: "已提交 Tier 2 提案等待审批", final: true }), { stopReason: "toolUse" });
          if (step === 3) return fauxAssistantMessage(fauxToolCall("codemode", { code: `text(await tools[${JSON.stringify(nativeName)}]({ title: "Q4 发票", token: "sk-secret1234567890abcdef" }))` }), { stopReason: "toolUse" });
          if (step === 4) { remote.state.failCalls = false; return fauxAssistantMessage(fauxToolCall("codemode", { code: `text(await tools[${JSON.stringify(nativeName)}]({ title: "Q4 发票", token: "sk-secret1234567890abcdef" }))` }), { stopReason: "toolUse" }); }
          if (step === 5) return fauxAssistantMessage(fauxToolCall("send_message", { text: "已完成执行", final: true }), { stopReason: "toolUse" });
        }
      }
      return fauxAssistantMessage("done");
    };
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    const mind = env.MIND.getByName("main");
    const c = await mind.createCommitment({ title: "季度财报核对", detail: "核对 Q4 发票", dueAt: Date.now() - 1000 });
    const workNs = `work:commitment:${c.id}`;

    expect(await runDurableObjectAlarm(mind)).toBe(true);
    const updated = (await mind.listCommitments("active")).find(x => x.id === c.id);
    expect(updated?.firedAt).not.toBeNull();
    expect(await runDurableObjectAlarm(mind)).toBe(false);

    await expect.poll(async () => (await mind.listProposals("pending")).length, { timeout: 8_000 }).toBe(1);
    expect(remote.state.calls).toBe(0);
    await expect.poll(() => toolOutputs.join("\n"), { timeout: 8_000 }).toContain("action_proposal_created");
    await expect.poll(async () => (await mind.listInbox("unread")).some(x => x.sourceThread === workNs), { timeout: 8_000 }).toBe(true);

    // Duplicate pending proposal with reordered keys is deduplicated and redacted
    const prop = (await mind.listProposals("pending"))[0]!;
    expect(prop.action).toMatch(/^mcp_github_create_issue_/);
    expect(prop.payloadJson).not.toContain("sk-secret1234567890abcdef");
    const deduped = await mind.createProposal({ tier: 2, action: prop.action, summary: prop.summary, payload: { title: "Q4 发票", token: "sk-secret1234567890abcdef" }, sourceThread: workNs });
    expect(deduped.id).toBe(prop.id);

    // Schedule/commitment trigger turn is visible in /admin/threads/:key/chat
    const chatRes = await worker.fetch(new Request(`https://test/admin/threads/${encodeURIComponent(workNs)}/chat`, { headers: auth }), { ...env, ADMIN_TOKEN: TOKEN });
    const chatJson = await chatRes.json<{ messages: { role: string; source: string; text: string }[] }>();
    expect(chatJson.messages.some(m => m.role === "user" && m.source === "schedule" && m.text.includes("季度财报核对"))).toBe(true);

    const listRes = await worker.fetch(new Request("https://test/admin/proposals?status=pending", { headers: auth }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(listRes.status).toBe(200);
    expect((await listRes.json<{ proposals: { id: string }[] }>()).proposals[0]?.id).toBe(prop.id);

    // First retry hits transient remote error -> approval stays "approved"; next retry succeeds -> "executed"
    remote.state.failCalls = true;
    const approveRes = await worker.fetch(new Request(`https://test/admin/proposals/${prop.id}/approve`, { method: "POST", headers: auth }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(approveRes.status).toBe(200);
    await expect.poll(async () => (await mind.listProposals("executed"))[0]?.id, { timeout: 8_000 }).toBe(prop.id);
    expect(remote.state.calls).toBe(2);
    expect(workNs).toMatch(/^work:commitment:/);
  });
});
