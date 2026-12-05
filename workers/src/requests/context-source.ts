import { CompactionTask, GenerationTask, CompactionEntry, ResetEntry, defineExtension, hook, type Harness, type ContextView } from "@earendil-works/pi-durable";
import type { Context, Message } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { CompactionPlan, type ContextHead } from "./context-types";
import { captureCodemodeCatalog, type StoredCodemodeCatalog } from "./codemode-catalog";
import { messageKey, textOf } from "./snapshot";
import { escapeTurnContextTags, stripTurnContext } from "../prompt";
import { classifyError } from "../shared/diagnostics";
import { FNV1A_32_OFFSET, fnv1a32Step, fnv1a32Update } from "../shared/hash";

export type ContextOrigin = {
  head?: ContextHead;
  tags: ReadonlyMap<string, { summary: boolean; phase?: "retained" | "added" }>;
  codemode?: StoredCodemodeCatalog;
};
const size = (messages: readonly Message[]) => messages.reduce((n, message) => n + (message.role === "system" ? 0 : textOf(message).length), 0);
const count = (messages: readonly Message[]) => messages.filter(message => message.role !== "system").length;
const PLAN_KEY = "context-monitor:compaction";
const MAX_PENDING = 16;

function messagesFingerprint(messages: readonly Message[]): string {
  let a = FNV1A_32_OFFSET;
  let b = 5381;
  for (const message of messages) {
    const key = messageKey(message);
    a = fnv1a32Step(fnv1a32Update(a, key), 0xff);
    for (let i = 0; i < key.length; i++) {
      b = ((b << 5) + b + key.charCodeAt(i)) >>> 0;
    }
    b = ((b << 5) + b + 0xff) >>> 0;
  }
  return `${messages.length}:${a.toString(36)}:${b.toString(36)}`;
}

/** 只读引擎上下文，旁路记录一次压缩选择；失败不影响生成，也不替换任何模型消息。 */
export function contextSource(storage: DurableObjectStorage, harness: () => Harness) {
  const pending = new Map<string, ContextOrigin[]>();
  let pendingCount = 0;
  const enqueue = (messages: readonly Message[], entry: ContextOrigin) => {
    const key = messagesFingerprint(messages);
    const list = pending.get(key) ?? [];
    list.push(entry);
    pending.set(key, list);
    pendingCount++;
    while (pendingCount > MAX_PENDING) {
      const oldestKey = pending.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = pending.get(oldestKey)!;
      oldest.shift();
      pendingCount--;
      if (oldest.length === 0) pending.delete(oldestKey);
    }
  };
  const consume = (messages: readonly Message[]): ContextOrigin | undefined => {
    const key = messagesFingerprint(messages);
    const list = pending.get(key);
    if (!list?.length) return undefined;
    const matched = list.shift();
    pendingCount--;
    if (list.length === 0) pending.delete(key);
    return matched;
  };
  const extension = defineExtension({ name: "cs.context-monitor", hooks: [
    hook(CompactionTask, { beforeCompact: async (selected, api, context) => {
      try {
        const conversation = await harness().conversation(api.conversationId, context);
        if (!conversation) return;
        const view = await conversation.context(context);
        const retained = view.contributions.flatMap((messages, index) => {
          const entry = view.entries[index];
          return entry && entry.id >= selected.firstKept && entry.id !== view.head?.id ? [...messages] : [];
        });
        const plan: CompactionPlan = { firstKept: Number(selected.firstKept), selectedThrough: Math.max(...view.entries.map(entry => Number(entry.id))),
          startedAt: Date.now(), summarizedChars: size(selected.messages), summarizedMessages: count(selected.messages), retainedChars: size(retained), retainedMessages: count(retained) };
        await storage.put(PLAN_KEY, plan);
      } catch (error) { console.error({ event: "context_compaction_capture_failed", ...classifyError(error) }); }
    } }),
    hook(GenerationTask, { beforeRequest: async (request, api, context) => {
      try {
        const conversation = await harness().conversation(api.conversationId, context);
        if (!conversation) return;
        const view = await conversation.context(context);
        const saved = await storage.get(PLAN_KEY);
        let codemode: StoredCodemodeCatalog | undefined;
        try {
          codemode = captureCodemodeCatalog(await conversation.agent(context), request.messages);
        } catch (error) {
          console.error({ event: "context_codemode_capture_failed", ...classifyError(error) });
        }
        enqueue(request.messages, {
          ...contextOrigin(view, request.messages, Check(CompactionPlan, saved) ? saved : undefined),
          ...(codemode ? { codemode } : {}),
        });
      } catch (error) { console.error({ event: "context_origin_capture_failed", ...classifyError(error) }); }
    } }),
  ] });
  return { extension, origin: (input: Context) => consume(input.messages) };
}

export function contextOrigin(view: ContextView, messages: readonly Message[], plan?: CompactionPlan): ContextOrigin {
  const head = view.head, actual = new Set(messages.map(messageKey)), tags = new Map<string, { summary: boolean; phase?: "retained" | "added" }>();
  const enrichedUsers = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const raw = textOf(msg), stripped = stripTurnContext(raw);
    if (stripped !== raw) enrichedUsers.set(JSON.stringify([msg.role, msg.timestamp, stripped]), messageKey(msg));
  }
  let capturedHead: ContextHead | undefined;
  // 后台摘要尚未出现在这次固定请求中时，不能提前标为已应用。
  const applied = CompactionEntry.is(head) && head.model?.some(message => actual.has(messageKey(message)));
  if (applied && head.head !== undefined) {
    const selected = plan?.firstKept === Number(head.head) ? plan : undefined;
    capturedHead = { kind: "compaction", id: Number(head.id), firstKept: Number(head.head), at: head.model?.[0]?.timestamp ?? 0,
      reason: head.data.reason, ...(selected ? { plan: selected } : {}) };
  } else if (ResetEntry.is(head)) capturedHead = { kind: "reset", id: Number(head.id) };
  view.contributions.forEach((contribution, index) => {
    const entry = view.entries[index];
    if (!entry) return;
    for (const message of contribution) {
      let key = messageKey(message);
      if (!actual.has(key)) {
        if (message.role !== "user") continue;
        const matched = enrichedUsers.get(JSON.stringify([message.role, message.timestamp, escapeTurnContextTags(textOf(message))]));
        if (!matched) continue;
        key = matched;
      }
      const summary = !!applied && entry.id === head?.id;
      tags.set(key, { summary, ...(!summary && capturedHead?.kind === "compaction" && capturedHead.plan
        ? { phase: Number(entry.id) <= capturedHead.plan.selectedThrough ? "retained" : "added" } : {}) });
    }
  });
  return { head: capturedHead, tags };
}
