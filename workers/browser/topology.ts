import { runtimeHooks } from "./console-hooks";
import { ApiError, readToken } from "./app";
import { cs } from "./console";
import { readApi } from "./api";
import { AgentTopologySchema, type AgentFamily, type AgentNode, type AgentTopology } from "./topology-contracts";
import { refreshChatChildren, renderChatNavigation } from "./chat-navigation";
import { isLiveConnected } from "./live";

type SubagentTopologyNode = Extract<AgentNode, { kind: "subagent" }>;
type ThreadTopologyNode = Extract<AgentNode, { kind: "thread" }>;

const latest = (family: AgentFamily) => Math.max(family.parent.lastActiveAt ?? 0, ...family.children.map(node => node.lastActiveAt ?? 0));

/** 全局只展示最近活动的 5 个子 agent，保留对应父会话与独立活跃的主 agent。 */
export function topologyFamilies(nodes: readonly AgentNode[]): AgentFamily[] {
  const children = nodes
    .filter(node => node.kind === "subagent")
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.id.localeCompare(b.id))
    .slice(0, 5);
  return nodes
    .filter(node => node.kind === "thread")
    .map(parent => ({
      parent,
      children: children.filter(node => node.parentId === parent.id),
    }))
    .filter(family => family.parent.activity !== "context" || family.children.length > 0)
    .sort((a, b) => latest(b) - latest(a) || a.parent.id.localeCompare(b.parent.id));
}

export const topology: {
  data: AgentTopology | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  version: number;
  pending: boolean;
  rerun: boolean;
  inViewport: boolean;
} = { data: null, timer: undefined, version: 0, pending: false, rerun: false, inViewport: true };

export function topologyThreadNode(thread: string): ThreadTopologyNode | undefined {
  return topology.data?.nodes.find((n): n is ThreadTopologyNode => n.kind === "thread" && n.thread === thread);
}

export function topologySubagentNode(thread: string, actor: string): SubagentTopologyNode | undefined {
  return topology.data?.nodes.find((n): n is SubagentTopologyNode => n.kind === "subagent" && n.thread === thread && n.actor === actor);
}

export function topologySummary(): { recent: number; active: number } {
  const nodes = topology.data?.nodes ?? [];
  return {
    recent: nodes.filter(n => n.activity !== "context").length,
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

export function initTopology() {
  // visibilitychange 已收口至 live.ts 的统一调度入口。
}
Object.assign(runtimeHooks, { loadTopology, scheduleTopology, stopTopology, resetTopology });
