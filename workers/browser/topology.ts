import { runtimeHooks } from "./console-hooks";
import { ApiError, readToken } from "./app";
import { cs } from "./console";
import { readApi } from "./api";
import { AgentTopologySchema, type AgentNode, type AgentTopology } from "./topology-contracts";
import { refreshChatChildren, renderChatNavigation } from "./chat-navigation";
import { isLiveConnected } from "./live";

type SubagentTopologyNode = Extract<AgentNode, { kind: "subagent" }>;
type ThreadTopologyNode = Extract<AgentNode, { kind: "thread" }>;

export const topology: {
  data: AgentTopology | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  version: number;
  pending: boolean;
  rerun: boolean;
} = { data: null, timer: undefined, version: 0, pending: false, rerun: false };

export function topologyThreadNode(thread: string): ThreadTopologyNode | undefined {
  return topology.data?.nodes.find((n): n is ThreadTopologyNode => n.kind === "thread" && n.thread === thread);
}

export function topologySubagentNode(thread: string, actor: string): SubagentTopologyNode | undefined {
  return topology.data?.nodes.find((n): n is SubagentTopologyNode => n.kind === "subagent" && n.thread === thread && n.actor === actor);
}

export function topologySummary(): { active: number } {
  const nodes = topology.data?.nodes ?? [];
  return {
    active: nodes.filter(n => n.activity === "active").length,
  };
}

export function stopTopology() {
  clearTimeout(topology.timer);
  topology.timer = undefined;
  topology.version++;
  topology.pending = false;
  topology.rerun = false;
}

export function resetTopology() {
  stopTopology();
  topology.data = null;
}

export function scheduleTopology() {
  clearTimeout(topology.timer);
  topology.timer = undefined;
  if (cs.view === "chat" && !document.hidden && topology.data?.nodes.some(n => n.activity === "active")) {
    topology.timer = setTimeout(() => void loadTopology(true), isLiveConnected() ? 30000 : 10000);
  }
}

export function refreshTopologyAfterTurn() {
  if (cs.view !== "chat" || document.hidden) return;
  clearTimeout(topology.timer);
  topology.timer = setTimeout(() => void loadTopology(true), Math.max(0, 10000 - (Date.now() - (topology.data?.sampledAt || 0))));
}

export async function loadTopology(force = false) {
  if (cs.view !== "chat" || document.hidden || !readToken()) return;
  if (topology.pending) { if (force) topology.rerun = true; return; }
  if (!force && topology.data && Date.now() - topology.data.sampledAt < 10000) return;
  const version = ++topology.version, epoch = cs.epoch;
  topology.pending = true;
  try {
    const data = await readApi(AgentTopologySchema, "GET", "/admin/agent-topology");
    if (version !== topology.version || epoch !== cs.epoch || cs.view !== "chat" || document.hidden) return;
    topology.data = data;
    renderChatNavigation();
    refreshChatChildren();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      /* api() 已经处理 401 登录跳转 */
    }
  } finally {
    if (version === topology.version) {
      topology.pending = false;
      if (topology.rerun) { topology.rerun = false; void loadTopology(true); }
      else scheduleTopology();
    }
  }
}
Object.assign(runtimeHooks, { loadTopology, scheduleTopology, stopTopology, resetTopology });
