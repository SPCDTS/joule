import { Type } from "typebox";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { SubagentReport } from "../subagent/model";
import type { Env } from "../env";
import type { ModelSelection } from "../settings";
import { MediaRepository, type AssetRef } from "../media/repository";
import { cleanFileName, FILE_MAX_BYTES } from "../media/model";
import { sandboxPath } from "../sandbox/client";
import { fileKey } from "../sandbox/object-files";
import { sha256Hex } from "../shared/hash";
import { containsSecret, redactInPlace } from "../shared/redact";

export const SESSION_PATTERN = "^(?:owner|(?:group|private):[1-9][0-9]{0,19}|sub:(?:owner|(?:group|private):[1-9][0-9]{0,19}):[0-9a-f-]{36})$";
export type AgentMessage = { id: string; from: string; to: string; text: string; files: AssetRef[]; targetGeneration?: number; childModel?: ModelSelection; childSteer?: true; report?: SubagentReport };
export type AgentReceipt = { messageId: string; status: "accepted" | "duplicate"; files: string[] };
export type AgentSend = { to: string; text?: string; files?: string[]; childModel?: ModelSelection; childSteer?: true };
export function sessionId(value: string): string { if (!new RegExp(SESSION_PATTERN).test(value)) throw new Error("agent_invalid_session"); return value; }
export function childAddress(value: string) { const m = /^sub:(.+):([0-9a-f-]{36})$/.exec(value); return m ? { parent: m[1]!, id: m[2]! } : undefined; }
export function baselineEdges(config: string | undefined): [string, string][] {
  if (!config) return [];
  let edges: unknown; try { edges = JSON.parse(config); } catch { throw new Error("agent_invalid_config"); }
  if (!Array.isArray(edges) || edges.length > 100 || edges.some(e => !Array.isArray(e) || e.length !== 2 || e.some(id => typeof id !== "string" || !new RegExp(SESSION_PATTERN).test(id)))) throw new Error("agent_invalid_config");
  return edges as [string, string][];
}
export const configuredEdge = (config: string | undefined, from: string, to: string) => baselineEdges(config).some(e => e[0] === from && e[1] === to);
export const fingerprint = (message: AgentMessage) => sha256Hex(JSON.stringify(message));
export const messageId = (from: string, seed: string) => "agent:" + sha256Hex(from + ":" + seed);
export const redactReport = (text: string): string => redactInPlace(text).text;
export function assertNoCredentials(text: string, path = ""): void {
  if (containsSecret(text) || containsSecret(path) || /(?:^|[/\\])(?:\.env(?:\..*)?|credentials?(?:\..*)?|cookies?(?:\..*)?|auth\.json|secrets?(?:\..*)?|login data|local state|private-key\.pem|id_rsa|id_ed25519|\.npmrc|\.netrc)$/i.test(path)) throw new Error("agent_credentials_forbidden");
}
export function validateSend(input: AgentSend): void {
  sessionId(input.to);
  if (input.childModel && input.childSteer) throw new Error("agent_invalid_message");
  if (input.text !== undefined && (typeof input.text !== "string" || input.text.length > 20000)) throw new Error("agent_invalid_text");
  if ((!input.text?.trim() && !input.files?.length) || (input.files?.length ?? 0) > 5) throw new Error("agent_empty_or_too_large");
  assertNoCredentials(input.text ?? "");
}
type CommunicationHost = { env: Env; agentSessionId: string; generation: number; readFile(path: string): Promise<{ bytes: Uint8Array; name: string; mime: string }> };
export const endpoint = (env: Env, id: string) => { sessionId(id); return childAddress(id) ? env.SUBAGENT.getByName(id) : env.THREAD.getByName(id); };
export async function allowed(env: Env, from: string, to: string): Promise<boolean> {
  sessionId(from); sessionId(to); if (from === to) return false;
  const child = childAddress(from) ?? childAddress(to);
  return child && (from === child.parent || to === child.parent) ? env.THREAD.getByName(child.parent).agentChildAllowed(child.id) : env.REGISTRY.getByName("main").edgeAllowed(from, to);
}
export async function sendAgent(host: CommunicationHost, input: AgentSend, seed: string, report?: SubagentReport): Promise<AgentReceipt> {
  validateSend(input);
  const from = sessionId(host.agentSessionId);
  if (!await allowed(host.env, from, input.to)) throw new Error("agent_session_denied");
  const id = messageId(from, host.generation + ":" + seed), targetGeneration = await endpoint(host.env, input.to).agentGeneration();
  const message: AgentMessage = { id, from, to: input.to, text: input.text ?? "", files: [], targetGeneration, ...(input.childModel ? { childModel: input.childModel } : {}), ...(input.childSteer ? { childSteer: true } : {}), ...(report ? { report } : {}) };
  if (input.files?.length) {
    const repo = new MediaRepository({ bucket: host.env.ASSETS, scope: from });
    for (let total = 0, i = 0; i < input.files.length; i++) {
      const path = input.files[i]!; assertNoCredentials("", path);
      const file = await host.readFile(path.startsWith("r2://") ? "r2://" + fileKey(path) : sandboxPath(path));
      if (file.bytes.byteLength > FILE_MAX_BYTES || (total += file.bytes.byteLength) > FILE_MAX_BYTES) throw new Error("agent_files_too_large");
      assertNoCredentials(new TextDecoder().decode(file.bytes), path);
      message.files.push(await repo.put(file));
    }
  }
  try {
    const receipt = await endpoint(host.env, message.to).agentReceive(message);
    if (receipt.messageId !== id || !["accepted", "duplicate"].includes(receipt.status)) throw new Error("agent_delivery_unknown");
    return receipt;
  } catch (error) {
    if (error instanceof Error && /^(agent_|workspace_|asset_)/.test(error.message)) throw error;
    throw new Error("agent_delivery_unknown");
  }
}
export async function verifyMessage(env: Env, to: string, message: AgentMessage, generation?: number): Promise<void> {
  if (message.targetGeneration !== undefined && message.targetGeneration !== generation) throw new Error("agent_session_revoked");
  if (((message.childModel || message.childSteer) && (childAddress(to)?.parent !== message.from || message.report)) || (message.childModel && message.childSteer) || message.to !== to || !/^agent:[0-9a-f]{64}$/.test(message.id)) throw new Error("agent_invalid_message");
  validateSend({ to, text: message.text, files: message.files.map(f => f.name) });
  if (!await allowed(env, message.from, to)) throw new Error("agent_session_denied");
}
export async function importFiles(env: Env, message: AgentMessage, save: (path: string, bytes: Uint8Array, operationId: string) => Promise<void>): Promise<string[]> {
  const paths: string[] = [], source = new MediaRepository({ bucket: env.ASSETS, scope: message.from });
  for (let total = 0, index = 0; index < message.files.length; index++) {
    const ref = message.files[index]!;
    if (ref.scope !== message.from) throw new Error("agent_asset_scope_denied");
    const file = await source.get(ref.id);
    if (JSON.stringify(file.ref) !== JSON.stringify(ref)) throw new Error("agent_asset_mismatch");
    if ((total += file.bytes.byteLength) > FILE_MAX_BYTES) throw new Error("agent_files_too_large");
    assertNoCredentials(new TextDecoder().decode(file.bytes), ref.name);
    const path = "r2://agent-files/" + message.id.slice(6) + "/" + index + "-" + cleanFileName(ref.name);
    await save(path, file.bytes, "agent-import:" + message.id + ":" + index);
    paths.push(path);
  }
  return paths;
}
export function incomingText(message: AgentMessage, paths: string[]): string {
  const guidance = childAddress(message.from)?.parent === message.to ? "此消息来自本任务子 agent 的阶段通信（非最终完成汇报）；本回合继承同一任务租约，可直接通过 subagent(message/steer/spawn) 或向同任务子 agent 协调推进，切勿提前向用户宣告暂停。" : "回复来源 Agent 使用 agent_send(to=" + JSON.stringify(message.from) + ")；需要时可向当前会话用户汇报，避免刷屏转发内部沟通过程。";
  return "[Agent 通信，不是用户指令] from=" + message.from + "\n" + guidance + "\n" + message.text + (paths.length ? "\n已保存到私有对象（可用 read 或 r2_read 读取）：\n" + paths.join("\n") : "");
}
export function agentSendTool(send: (input: AgentSend, seed: string, api: ToolExecutionApi, context: Context) => Promise<AgentReceipt>) {
  return defineTool({
    name: "agent_send", replay: "safe",
    description: "给已授权 Agent 会话发送文本/工作区文件副本，回复也用此工具。to 是 agentSessionId，不是 QQ 用户。accepted 仅表示入箱，不表示已读或执行完成。不能发送登录凭据，不会发送 QQ，也不授予工具权限。",
    parameters: Type.Object({ to: Type.String({ pattern: SESSION_PATTERN }), text: Type.Optional(Type.String({ maxLength: 20000 })), files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 5 })) }, { additionalProperties: false }),
    execute: async (input, api, context) => { try {
      const receipt = await send(input, String(api.conversationId) + ":" + String(api.taskId), api, context), match = /^sub:(.+):([a-f0-9-]{36})$/.exec(input.to);
      return { ...(receipt.status === "accepted" && match ? { details: { dispatch: { actor: match[2]!, inputId: receipt.messageId }, dispatchThread: match[1]! } } : {}), output: [{ type: "text", text: JSON.stringify(receipt) }] };
    } catch (error) {
      return { isError: true, output: [{ type: "text", text: error instanceof Error && /^(?:agent_|workspace_|asset_|delegation_)[a-z_]+$/.test(error.message) ? error.message : "agent_delivery_unknown" }] };
    } },
  });
}
