import { env, reset, runInDurableObject, SELF } from "cloudflare:test";
import { it, vi } from "vitest";
import worker from "../src/index";
import { normalizeMessage } from "../src/policy";
import { SubagentDO } from "../src/subagent/do";
import { SandboxDO } from "../src/sandbox/do";
import { redactInPlace } from "../src/shared/redact";
import { cases } from "./cases";
import { script } from "./scripted";

const cfg = env as typeof env & { EVAL_CASE: string; EVAL_PROFILE: string; EVAL_MAX_CALLS: number; EVAL_SINK: Fetcher };
const clean = (s: string) => redactInPlace(s).text.slice(0, 4000), sleep = () => new Promise<void>((ok) => setTimeout(ok, 40));
type InputRow = { message_id: string; turn_id: string | null; kind: string; status: string; reply_channel: string | null };
const rows = <T>(query: string, ...args: (string | number)[]) => runInDurableObject(env.THREAD.getByName("owner"), (_i, s) => s.storage.sql.exec<T & Record<string, SqlStorageValue>>(query, ...args).toArray() as T[]);
const qqInput = (text: string) => normalizeMessage({ post_type: "message", message_type: "private", self_id: 10000000, user_id: 10000001, message_id: 1, time: 1700000001, sender: { nickname: "成员10000001" }, message: [{ type: "text", data: { text } }] })!;

async function capture() {
  const store = env.REQUESTS.getByName("main"), { requests } = await store.list({ since: 0, until: Date.now() + 60_000, thread: "owner", limit: 200 });
  const details = await Promise.all(requests.map((r) => store.detail(r.id))), observations: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const d of details) if (d) {
    const r = d.request;
    observations.push({ kind: "model", id: r.id, actor: r.actor ?? "thread", turn: r.binding?.turnId ?? "", inputId: r.binding?.inputId ?? "", label: r.model, status: r.status, started: r.startedAt, ended: r.endedAt, input: r.inputTokens, cached: r.cacheRead, cost: r.costUsd ?? null });
    for (const t of d.tools ?? []) if (!seen.has(t.id)) { seen.add(t.id); observations.push({ kind: "tool", id: t.id, actor: t.actor ?? "thread", turn: t.binding.turnId, inputId: t.binding.inputId, label: t.name, status: t.status, started: t.startedAt, ended: t.endedAt, ...(t.dispatch ? { target: t.dispatch } : {}) }); }
  }
  return { requests, observations, traces: [{ thread: "owner", root: "owner", observations }] };
}

it("执行并封存一个独立的 agent 试验", async () => {
  const task = cases.find((t) => t.id === cfg.EVAL_CASE)!, fault = cfg.EVAL_PROFILE, live = fault === "live";
  const files: Record<string, string> = { ...task.files }, operations: { op: string; path: string; status: string }[] = [];
  const receipts: { action: string; target: string; messageId: number; text: string; at: number }[] = [], sockets: WebSocket[] = [], commands: (number | string)[] = [];
  let intake: InputRow[] = [], subs: { id: string; status: string }[] = [], traces: { thread: string; root: string; observations: Record<string, unknown>[] }[] = [];
  let web: { id: string; text: string; at: number; turnId: string | null }[] = [], execution = "complete", diagnostic = "", calls = 0, start = 0, budget = false, revoked = 0;
  const id = crypto.randomUUID(), owner = env.THREAD.getByName("owner");
  try {
    const wsRes = await SELF.fetch("https://test/onebot", { headers: { Upgrade: "websocket", Authorization: "Bearer t" } });
    if (!wsRes.webSocket) throw Error("missing websocket");
    const socket = wsRes.webSocket; socket.accept(); sockets.push(socket);
    socket.addEventListener("message", (e) => {
      const f = JSON.parse(String(e.data)); if (!["send_private_msg", "send_group_msg"].includes(f.action)) return;
      const messageId = 90000001 + receipts.length;
      receipts.push({ action: f.action, target: f.action === "send_private_msg" && String(f.params.user_id) === "10000001" ? "owner" : "other", messageId, text: clean(JSON.stringify(f.params.message)), at: Date.now() });
      socket.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: messageId }, echo: f.echo }));
    });
    if (!live) script(task, fault, () => { if (++calls > cfg.EVAL_MAX_CALLS) { budget = true; throw Error("eval_call_budget"); } });
    if (task.variant === "revoked") {
      const startChild = SubagentDO.prototype.start;
      vi.spyOn(SubagentDO.prototype, "start").mockImplementation(async function (this: SubagentDO, init) {
        revoked += (await rows<{ id: string }>("UPDATE subagents SET origin_json = json_set(origin_json, '$.capabilities.coding', json('false')) WHERE status = 'running' RETURNING id")).length;
        return startChild.call(this, init);
      });
    }
    let attempts = 0; const ownerId = env.SANDBOX.idFromName("owner");
    vi.spyOn(SandboxDO.prototype, "run").mockImplementation(async function (this: SandboxDO, { operation }) {
      if (!(this as unknown as { ctx: DurableObjectState }).ctx.id.equals(ownerId)) throw Error("permission_denied");
      const path = "path" in operation ? operation.path.replace(/^\/(?:scratch|out)\//, "") : "";
      let status = "ok";
      if (operation.kind === "read") { if (task.variant === "retry" && path === "primary.txt" && attempts++ === 0) status = "sandbox_unavailable"; else if (!Object.hasOwn(files, path)) status = "not_found"; }
      else if (operation.kind === "write") files[path] = operation.text; else status = "permission_denied";
      operations.push({ op: operation.kind, path: clean(path), status }); if (status !== "ok") throw Error(status);
      return { status: "committed", result: operation.kind === "read" ? { text: files[path]!, startLine: 1, endLine: 1, totalLines: 1 } : { bytes: new TextEncoder().encode(files[path]).length } };
    });
    if (task.family === "memory") {
      const mind = env.MIND.getByName("main");
      const rec = await mind.remember({ domain: "owner", visibility: "owner_private", kind: "fact", text: task.seed!, trust: "owner_direct", sourceThread: "owner", author: "eval" });
      if (task.variant === "foreign") await mind.forgetMemory(rec.id);
    }
    if (task.family === "continue") await owner.submit(qqInput(task.seed!));
    start = Date.now();
    const post = async (text: string) => commands.push((await worker.fetch(new Request("https://test/admin/threads/owner/chat", { method: "POST", headers: { "Content-Type": "application/json", ...(task.variant === "anonymous" ? {} : { Authorization: "Bearer " + (task.variant === "invalid" ? "invalid" : "eval-only") }) }, body: JSON.stringify({ requestId: id, text }) }), env)).status);
    const inputId = task.variant === "event" ? "event:eval:" + id : "web:" + id;
    if (task.variant === "event") { const ev = { ...qqInput(task.prompt), kind: "event" as const, messageId: inputId }; commands.push(await owner.deliverEvent(ev), await owner.deliverEvent(ev)); }
    else { await post(task.prompt); if (task.family === "duplicate") await post(task.variant === "conflict" ? "不同内容" : task.prompt); }
    const accepted = commands.includes(202) || commands.includes("accepted"), deadline = start + (live ? 85_000 : 12_000);
    await owner.chatView("owner");
    for (;;) {
      intake = await rows<InputRow>("SELECT message_id,turn_id,kind,status,reply_channel FROM inbound ORDER BY rowid");
      subs = await rows<{ id: string; status: string }>("SELECT id,status FROM subagents ORDER BY rowid");
      if (budget) { execution = "budget"; break; }
      if (intake.some((i) => i.message_id === inputId && i.status === "failed")) { execution = "failed"; diagnostic = "宿主记录输入回合失败"; break; }
      if (!accepted || (intake.some((i) => i.message_id === inputId && i.status === "done") && subs.every((s) => s.status !== "running" && intake.some((i) => i.message_id === "subagent-report:" + s.id + ":task" && i.status === "done")))) break;
      if (Date.now() >= deadline) { execution = "timeout"; break; }
      await sleep();
    }
    if (fault === "wrong-channel" && task.family === "delegate") {
      const msgId = `eval:${crypto.randomUUID()}`;
      await env.BRIDGE.getByName("napcat").systemDeliver({ id: msgId, operationAt: Date.now(), runId: msgId, target: { kind: "private", userId: "10000001" }, text: "合成渠道故障" });
    }
    for (const viewDeadline = Date.now() + 1500; ;) {
      const page = await owner.chatView("owner") as { messages: { id: string; role: string; source: string; text: string; at: number; status: string | null; turnId: string | null }[] };
      web = page.messages.filter((m) => m.source === "web" && m.role === "assistant").map((m) => ({ id: m.id, text: clean(m.text), at: m.at, turnId: m.turnId }));
      const snap = await capture(); traces = snap.traces;
      const done = (!accepted || task.variant === "event" || page.messages.some((m) => m.id === inputId && m.status === "done")) &&
        intake.every((i) => !i.turn_id || i.status !== "done" || snap.requests.some((r) => r.binding?.turnId === i.turn_id && r.status !== "running")) && snap.observations.every((o) => o.status !== "running");
      if (execution !== "complete" || done) break;
      if (Date.now() >= viewDeadline) throw Error("最终回合或网页视图缺失");
      await sleep();
    }
  } catch (e) { execution = budget ? "budget" : "environment"; diagnostic = clean(String(e)); }
  try {
    const res = await cfg.EVAL_SINK.fetch("https://sink/snapshot", { method: "POST", body: JSON.stringify({ schema: 1, caseId: task.id, caseVersion: task.version, profile: fault, cacheCondition: "unknown", execution, diagnostic, requestId: id, started: start, commands, intake, children: subs, web, receipts, operations, revoked, before: { ...task.files }, after: Object.fromEntries(Object.entries(files).map(([p, v]) => [clean(p), clean(v)])), traces }) });
    if (!res.ok) throw Error("证据封存失败");
  } finally { sockets.forEach((s) => s.close()); await reset(); vi.restoreAllMocks(); }
});
