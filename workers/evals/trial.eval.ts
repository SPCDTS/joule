import { env, reset } from "cloudflare:test";
import { it, vi } from "vitest";
import worker from "../src/index";
import { SubagentDO } from "../src/subagent/do";
import { SandboxDO } from "../src/sandbox/do";
import { redactSecrets } from "../src/memory/secrets";
import { executionNodes } from "../browser/execution-tree";
import type { Observation, PiSpan } from "../src/requests/execution-contracts";
import { connect, input, reply, syncedView } from "../test/helpers";
import { rows } from "../test/subagent-fixture";
import { seedCodexModel } from "./codex-fixture";
import { recoveryContract, recoveryPrompt, recoveryWorkspace } from "./recovery";
import { cases } from "./cases";
import { script } from "./scripted";

const cfg = env as typeof env & {
  EVAL_CASE: string;
  EVAL_PROFILE: string;
  EVAL_CONTRACT?: string;
  EVAL_CODEX_MODEL: string;
  EVAL_MAX_CALLS: number;
  EVAL_SINK: Fetcher;
};
const clean = (s: string) => redactSecrets(s).slice(0, 4000);
type InputRow = {
  message_id: string;
  turn_id: string | null;
  kind: string;
  status: string;
  reply_channel: string | null;
};
const inputs = () =>
  rows<InputRow>("owner", "SELECT message_id,turn_id,kind,status,reply_channel FROM inbound ORDER BY rowid");
const children = () => rows<{ id: string; status: string }>("owner", "SELECT id,status FROM subagents ORDER BY rowid");
const sleep = () => new Promise<void>((ok) => setTimeout(ok, 40));

async function capture(root: string) {
  const store = env.REQUESTS.getByName("main"), native = env.REQUESTS.getByName("pi-trace:owner");
  const observations: Observation[] = [], spans: PiSpan[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.agentTraceDetail("owner", root, cursor ? JSON.parse(cursor) : undefined);
    observations.push(...page.observations);
    cursor = page.next;
  } while (cursor);
  const seen = new Set<string>();
  for (const r of observations) {
    const key = JSON.stringify([r.actor, r.inputId]);
    if (seen.has(key)) continue;
    seen.add(key);
    let before: number | undefined = Number.MAX_SAFE_INTEGER;
    do {
      const page = await native.piSpans(r.actor, r.inputId, before);
      spans.push(...page.spans);
      before = page.next;
    } while (before !== undefined);
  }
  const nodes = [...executionNodes(observations).values()].map(({ row, ...node }) => ({
    ...node,
    observationId: row?.id,
  }));
  return { thread: "owner", root, observations, nodes, spans };
}

it("执行并封存一个独立的 agent 试验", async () => {
  const task = cases.find((t) => t.id === cfg.EVAL_CASE)!;
  const recovery = cfg.EVAL_CONTRACT === recoveryContract ? recoveryWorkspace(task) : null;
  const fault = cfg.EVAL_PROFILE, live = fault === "codex" || fault === "live";
  const files: Record<string, string> = { ...task.files },
    operations: { op: string; path: string; status: string }[] = [];
  const receipts: { action: string; target: string; messageId: number; text: string; at: number }[] = [],
    sockets: WebSocket[] = [];
  const commands: (number | string)[] = [], traces: Awaited<ReturnType<typeof capture>>[] = [];
  let intake: InputRow[] = [], subs: Awaited<ReturnType<typeof children>> = [];
  let web: { id: string; text: string; at: number; turnId: string | null }[] = [];
  let execution = "complete", diagnostic = "", calls = 0, start = 0, budget = false, revoked = 0;
  const id = crypto.randomUUID(), owner = env.THREAD.getByName("owner");
  try {
    if (fault === "codex") await seedCodexModel(JSON.parse(cfg.EVAL_CODEX_MODEL));
    await owner.syncAdminView("owner");
    const { socket } = await connect(sockets);
    socket.addEventListener("message", (e) => {
      const f = JSON.parse(String(e.data));
      if (!["send_private_msg", "send_group_msg"].includes(f.action)) return;
      const messageId = 90000001 + receipts.length;
      receipts.push({
        action: f.action,
        target: f.action === "send_private_msg" && String(f.params.user_id) === "10000001" ? "owner" : "other",
        messageId,
        text: clean(JSON.stringify(f.params.message)),
        at: Date.now(),
      });
      reply(socket, f.echo, messageId);
    });
    if (!live) {
      script(task, fault, () => {
        if (++calls > cfg.EVAL_MAX_CALLS) {
          budget = true;
          throw Error("eval_call_budget");
        }
      });
    }
    if (task.variant === "revoked") {
      const startChild = SubagentDO.prototype.start;
      vi.spyOn(SubagentDO.prototype, "start").mockImplementation(async function (this: SubagentDO, init) {
        // 在派工能力生成后、子任务第一次操作前改变真实授权状态。
        const grants = await rows(
          "owner",
          "UPDATE sandbox_tasks SET revoked_at=? WHERE id=? AND revoked_at IS NULL RETURNING id",
          Date.now(),
          init.capabilities?.sandboxTask ?? "",
        );
        revoked += grants.length;
        return startChild.call(this, init);
      });
    }
    let attempts = 0;
    const fixtureScope = "workspace:" + env.SANDBOX.idFromName("owner");
    vi.spyOn(SandboxDO.prototype, "run").mockImplementation(async function (this: SandboxDO, { operation }) {
      if ((await this.files()).workspace !== fixtureScope) throw Error("permission_denied");
      const path = "path" in operation ? operation.path.replace(/^\/work\//, "") : "";
      if (recovery) {
        if (operation.kind === "read") {
          const text = recovery.read(path);
          return {
            status: "committed",
            persistence: "committed",
            revision: "eval-fixture",
            result: { text, startLine: 1, endLine: 1, totalLines: 1 },
          };
        }
        if (operation.kind === "exec") {
          let stdout = "", stderr = "";
          try {
            stdout = recovery.shell(operation.command);
          } catch (e) {
            stderr = (e as Error).message;
          }
          return {
            status: "committed",
            persistence: "committed",
            revision: "eval-fixture",
            result: { stdout, stderr, code: stderr ? 1 : 0, timedOut: false, truncated: false },
          };
        }
        throw Error("permission_denied");
      }
      let status = "ok";
      if (operation.kind === "read") {
        if (task.variant === "retry" && path === "primary.txt" && attempts++ === 0) status = "sandbox_unavailable";
        else if (!Object.hasOwn(files, path)) status = "not_found";
      } else if (operation.kind === "write") files[path] = operation.text;
      else status = "permission_denied";
      operations.push({ op: operation.kind, path: clean(path), status });
      if (status !== "ok") throw Error(status);
      const result = operation.kind === "read"
        ? { text: files[path]!, startLine: 1, endLine: 1, totalLines: 1 }
        : { bytes: new TextEncoder().encode(files[path]).length };
      return { status: "committed", persistence: "committed", revision: "eval-fixture", result };
    });
    if (task.family === "memory") {
      const ns = task.variant === "foreign" ? "group:200000001" : "owner";
      await env.THREAD.getByName(ns).saveMemory(ns, null, { kind: "fact", text: task.seed! });
    }
    if (task.family === "continue") await owner.submit(input(1, task.seed!, 10000001));
    start = Date.now();
    const post = async (text: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (task.variant !== "anonymous") {
        headers.Authorization = "Bearer " + (task.variant === "invalid" ? "invalid" : "eval-only");
      }
      const response = await worker.fetch(
        new Request("https://test/admin/threads/owner/chat", {
          method: "POST",
          headers,
          body: JSON.stringify({ requestId: id, text }),
        }),
        env,
      );
      commands.push(response.status);
    };
    const inputId = task.variant === "event" ? "event:eval:" + id : "web:" + id;
    if (task.variant === "event") {
      const event = { ...input(1, task.prompt, 10000001), kind: "event" as const, messageId: inputId };
      commands.push(await owner.deliverEvent(event), await owner.deliverEvent(event));
    } else {
      await post(recovery ? recoveryPrompt(task) : task.prompt);
      if (task.family === "duplicate") await post(task.variant === "conflict" ? "不同内容" : task.prompt);
    }
    const accepted = commands.includes(202) || commands.includes("accepted"),
      deadline = start + (fault === "codex" ? 180_000 : live ? 85_000 : 12_000);
    // 观测到自己的输入结算、子任务终止及对应汇报消费才算结束。静默也可结算。
    do {
      intake = await inputs();
      subs = await children();
      const settled = intake.some((i) => i.message_id === inputId && i.status === "done");
      if (budget) {
        execution = "budget";
        break;
      }
      if (intake.some((i) => i.message_id === inputId && i.status === "failed")) {
        execution = "failed";
        diagnostic = "宿主记录输入回合失败";
        break;
      }
      if (
        !accepted ||
        (settled &&
          subs.every((s) =>
            s.status !== "running" &&
            intake.some((i) => i.message_id === "subagent-report:" + s.id + ":task" && i.status === "done")
          ))
      ) break;
      if (Date.now() >= deadline) {
        execution = "timeout";
        break;
      }
      await sleep();
    } while (true);
    // 校准渠道断言时，额外触发一次本地 QQ 投递并等待合成接收器回执。
    if (fault === "wrong-channel" && task.family === "delegate") {
      await env.BRIDGE.getByName("napcat").send({ kind: "private", userId: "10000001" }, "合成渠道故障");
    }
    const projectionDeadline = Date.now() + 1500;
    do {
      const page = await (await syncedView("owner")).chatView("owner");
      web = page.messages.filter((m) => m.source === "web" && m.role === "assistant").map((m) => ({
        id: m.id,
        text: clean(m.text),
        at: m.at,
        turnId: m.turnId,
      }));
      const roots = [...new Set(intake.filter((i) => i.kind !== "subagent" && i.turn_id).map((i) => i.turn_id!))];
      traces.length = 0;
      for (const root of roots) traces.push(await capture(root));
      const projected = (!accepted || task.variant === "event" || page.messages.some((m) =>
        m.id === inputId && m.status === "done"
      )) &&
        intake.every((i) =>
          !i.turn_id || i.status !== "done" ||
          traces.some((t) => t.observations.some((r) => r.kind === "turn" && r.turn === i.turn_id))
        );
      if (execution !== "complete" || (projected && fault !== "projection-timeout")) break;
      if (Date.now() >= projectionDeadline) {
        throw Error(fault === "projection-timeout" ? "校准故障：无法确认最终投影视图" : "最终回合或网页投影缺失");
      }
      await sleep();
    } while (true);
  } catch (e) {
    execution = budget ? "budget" : "environment";
    diagnostic = clean(String(e));
  }
  try {
    const response = await cfg.EVAL_SINK.fetch("https://sink/snapshot", {
      method: "POST",
      body: JSON.stringify({
        schema: 1,
        caseId: task.id,
        caseVersion: task.version,
        profile: fault,
        cacheCondition: "unknown",
        execution,
        diagnostic,
        requestId: id,
        started: start,
        commands,
        intake,
        children: subs,
        web,
        receipts,
        operations: recovery?.operations ?? operations,
        ...(recovery
          ? { contract: recoveryContract, harness: "joule", answer: web.length === 1 ? web[0]!.text : null }
          : {}),
        revoked,
        before: { ...task.files },
        after: Object.fromEntries(Object.entries(files).map(([p, v]) => [clean(p), clean(v)])),
        traces,
      }),
    });
    if (!response.ok) throw Error("证据封存失败");
  } finally {
    sockets.forEach((s) => s.close());
    await reset();
    vi.restoreAllMocks();
  }
});
