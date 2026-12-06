import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { McpCapabilitySnapshot } from "../mcp/policy";
import type { SkillRuntimeSnapshot } from "../skill-runtime/grants";
import type { ModelSelection } from "../settings";
import type { TurnKind } from "../policy";
import { sha256Hex } from "../shared/hash";
import { containsSecret, redactInPlace } from "../shared/redact";
import { stripProviderMarkup } from "../send-clean";

export type AgentDescription = { kind: "task" | "progress" | "result"; text: string; updatedAt: number };
type SubagentPerson = { userId: string; nickname: string; owner: boolean; admin?: true };
export type SubagentIdentity = { turn: TurnKind; as?: SubagentPerson };
export type SubagentStatus = "running" | "done" | "failed" | "cancelled";
export type ParentSubagentStatus = SubagentStatus | "timeout";
export type SubagentState = { status: SubagentStatus; version: number };
export type SubagentCapabilities = { sandboxId?: string; mcp?: McpCapabilitySnapshot; skillRuntime?: SkillRuntimeSnapshot; coding?: boolean };
export type SubagentMeta = { parent: string; id: string; task: string; createdAt: number; identity: SubagentIdentity; model: ModelSelection; lastModelOp?: string; summary?: string; progress?: AgentDescription; activityAt?: number; capabilities?: SubagentCapabilities; status: SubagentStatus; endedAt?: number; reportCount: number; version: number };
export type SubagentStart = Pick<SubagentMeta, "parent" | "id" | "task" | "summary" | "identity" | "model" | "capabilities">;
export type SubagentReport = { subagentId: string; requestId: string; text: string; identity: SubagentIdentity; outcome: "done" | "failed"; state: SubagentState };

export const MIN_TIMEOUT_MS = 1000, RETENTION_MS = 14 * 86400_000, SUBAGENT_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const subagentName = (parent: string, id: string) => `sub:${parent}:${id}`, reportKey = (id: string, requestId: string) => `subagent-report:${id}:${requestId}`;
export const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + `…（截断，共 ${text.length} 字）` : text;
export function narrowIdentity(current: SubagentIdentity, next: SubagentIdentity): SubagentIdentity {
  const a = current.as, b = next.as, as = !a || !b ? undefined : a.userId === b.userId ? { ...a, owner: a.owner && b.owner } : a.owner && b.owner ? a : undefined;
  return { turn: next.turn, ...(as ? { as } : {}) };
}
export function confirmedIdentity(identity: SubagentIdentity, owners: readonly string[]): SubagentIdentity {
  const as = identity.as;
  return as && (as.admin === true && as.userId === "admin:web" || as.owner === owners.includes(as.userId)) ? identity : { turn: identity.turn };
}
export function reportText(kind: "done" | "failed" | "timeout", id: string, task: string, text: string): string {
  const label = kind === "done" ? "[子 agent 完成]" : kind === "failed" ? "[子 agent 失败]" : "[子 agent 超时]";
  return `${label} id=${id} 任务：${clip(redactInPlace(task.replace(/\s+/g, " ")).text, 80)}\n${text}`;
}
export async function stableId(seed: string): Promise<string> {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
export function shortSummary(text: string): string {
  const clean = stripProviderMarkup(text);
  if (containsSecret(clean)) return "任务简介含敏感信息，已隐藏";
  const chars = Array.from(clean.trim().split(/[\r\n。！？]/u, 1)[0]?.replace(/\s+/gu, " ").trim() ?? "");
  return chars.length > 60 ? chars.slice(0, 59).join("") + "…" : chars.join("") || "暂无任务简介";
}
export function responseDescription(message: AssistantMessage, now: number): AgentDescription | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const text = message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n").trim(), match = /^【(进度|结果)】\s*([^\r\n]+)/u.exec(text);
  if (!match) return;
  const hasTools = message.content.some(b => b.type === "toolCall");
  if (match[1] === "进度" && !hasTools || match[1] === "结果" && hasTools) return;
  return { kind: match[1] === "进度" ? "progress" : "result", text: shortSummary(match[2]!), updatedAt: now };
}
export const SUBAGENT_PROGRESS_RULE = "管理页需要简短任务进度：阶段变化时，在正常的工具调用前，正文第一行写‘【进度】’加一句 15–30 字中文动作简介；最终回答第一行写‘【结果】’加一句简短结果，之后正常给出完整回答。只描述实际完成或正在做的事，不写凭据或工具原始参数。不要为更新进度单独增加回合或工具调用，同一阶段无需重复。";
