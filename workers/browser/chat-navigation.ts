import { runtimeHooks } from "./console-hooks";
import { $, el } from "./dom";
import { cs, state } from "./state";
import { SUBAGENT_STATUS, threadLabel } from "./ui-utils";
import { readApi } from "./api";
import { Subagents, type Overview } from "./app-contracts";
import { topologySubagentNode, topologySummary, topologyThreadNode } from "./topology";

const RECENT_WINDOW = 24 * 60 * 60 * 1000, PREVIEW_COUNT = 5;
export function chatChildren<T extends { id: string; status: string; lastActiveAt: number }>(items: readonly T[], now: number, selected: string | undefined, showAll: boolean) {
  const sorted = [...items].sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id));
  const recent = new Set(sorted.filter(child => child.status !== "running" && child.lastActiveAt >= now - RECENT_WINDOW).slice(0, PREVIEW_COUNT).map(child => child.id));
  const preview = sorted.filter(child => child.status === "running" || child.id === selected || recent.has(child.id));
  return { items: showAll ? sorted : preview, hidden: sorted.length - preview.length };
}

type Children = { kind: "loading" } | { kind: "ready"; items: Subagents; at: number } | { kind: "error" };
const children = new Map<string, Children>(), expanded = new Set<string>(), pending = new Set<string>(), showAll = new Set<string>();
export function resetChatNavigation() { children.clear(); expanded.clear(); pending.clear(); showAll.clear(); }
export function expandChatThread(thread: string) { expanded.add(thread); }

export async function loadChatChildren(thread: string, force = false) {
  const current = children.get(thread);
  if (pending.has(thread) || !force && current?.kind === "ready" && Date.now() - current.at < 10000) return;
  const epoch = cs.epoch;
  pending.add(thread);
  if (current?.kind !== "ready") {
    children.set(thread, { kind: "loading" });
    renderChatNavigation();
  }
  try {
    const items = await readApi(Subagents, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/subagents");
    if (epoch !== cs.epoch) return;
    children.set(thread, { kind: "ready", items, at: Date.now() });
  } catch {
    if (epoch === cs.epoch) children.set(thread, { kind: "error" });
  }
  if (epoch === cs.epoch) {
    pending.delete(thread);
    renderChatNavigation();
  }
}

export function refreshChatChildren() {
  if (cs.view !== "chat") return;
  for (const thread of expanded) void loadChatChildren(thread);
}

function subagentDotState(status: string, activity?: string): string {
  if (status === "running" || activity === "active") return "active";
  if (status === "done") return "done";
  if (status === "failed" || status === "timeout" || activity === "error") return "error";
  return "recent";
}

function threadDotState(threadKey: string, runningChildren: number): { state: string; badge: string } {
  const topo = topologyThreadNode(threadKey);
  if (topo?.activity === "error") return { state: "error", badge: "异常" };
  if (topo?.activity === "active" || runningChildren > 0) {
    return { state: "active", badge: runningChildren > 0 ? `${runningChildren} 执行中` : "执行中" };
  }
  if (topo?.activity === "recent") return { state: "recent", badge: "" };
  return { state: "idle", badge: "" };
}

const activate = new WeakMap<HTMLElement, () => void>();
const signatures = new WeakMap<HTMLElement, string>();
const childValue = (thread: string, id: string) => "subagent:" + thread + "/" + id;
const findItem = (tree: HTMLElement, value: string) => tree.querySelector<HTMLElement>(`ui-tree-item[value="${CSS.escape(value)}"]`);

function treeItem(value: string, label: string, run: () => void, content: HTMLElement, group?: HTMLElement) {
  const item = el("ui-tree-item", { value, label, "aria-label": label }, [content, group]);
  activate.set(item, run);
  return item;
}

function createNavigationTree() {
  const tree = el("ui-tree", { className: "chat-tree", "aria-label": "会话与子 agent",
    activation: "manual", "expand-on-press": "false", "keep-mounted": true });
  const selectionEvents = new WeakSet<Event>();
  tree.addEventListener("valuechange", event => {
    const value = event.detail.value;
    if (typeof value !== "string") return;
    const item = findItem(tree, value);
    if (!item) return;
    // 分页和重试也能通过树的键盘操作触发，当前会话仍然保持选中。
    if (value.startsWith("more:") || value.startsWith("retry:")) event.preventDefault();
    if (event.detail.event) selectionEvents.add(event.detail.event);
    activate.get(item)?.();
  });
  tree.addEventListener("action", event => {
    // 再次点击当前会话也会收起窄屏导航，此时 SDK 只发 action。
    if (!event.detail.event || selectionEvents.has(event.detail.event) || event.detail.value !== tree.value) return;
    const item = findItem(tree, event.detail.value);
    if (item) activate.get(item)?.();
  });
  tree.addEventListener("expandedchange", event => {
    expanded.clear();
    for (const key of event.detail.value) expanded.add(key);
    for (const key of expanded) if (!children.has(key)) void loadChatChildren(key);
  });
  return tree;
}

type Thread = Pick<Overview["threads"][number], "key" | "name">;
function plainSummary(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}
function threadView(thread: Thread) {
  const cached = children.get(thread.key);
  const running = cached?.kind === "ready" ? cached.items.filter(c => c.status === "running").length : 0;
  const selected = cs.chat.kind === "subagent" && cs.chat.thread === thread.key ? cs.chat.id : undefined;
  const all = showAll.has(thread.key);
  const preview = cached?.kind === "ready" ? chatChildren(cached.items, Date.now(), selected, all) : { items: [], hidden: 0 };
  const rows = preview.items.map(child => {
    const topo = topologySubagentNode(thread.key, child.id);
    return { id: child.id, task: plainSummary(child.task), summary: plainSummary(child.summary), dot: subagentDotState(child.status, topo?.activity),
      status: SUBAGENT_STATUS[child.status]?.[0] || child.status, description: plainSummary(topo?.description?.text || "") };
  });
  return { key: thread.key, name: thread.name || threadLabel(thread.key),
    ...threadDotState(thread.key, running), rows, count: cached?.kind === "ready" ? "（" + cached.items.length + "）" : "",
    more: preview.hidden ? (all ? "收起" : "展开显示（" + preview.hidden + "）") : "",
    loading: cached?.kind === "loading", failed: cached?.kind === "error",
    note: cached?.kind !== "ready" ? "加载中…" : cached.items.length ? "暂无近期活动" : "暂无子 agent" };
}

function renderFamily(view: ReturnType<typeof threadView>) {
  const { key, name } = view;
  const label = el("ui-tree-item-label", { className: "chat-thread" }, [
    el("div", { className: "chat-thread-row" }, [
      el("span", { className: "nav-dot", "data-state": view.state, "aria-hidden": "true" }),
      el("span", { className: "chat-thread-title", text: name }),
      view.badge ? el("span", { className: "chat-thread-badge", "data-state": view.state, text: view.badge }) : null,
    ]),
    el("small", { text: key }),
    el("ui-tree-item-indicator", { className: "chat-children-trigger", text: "子 agent" + view.count }),
  ]);
  const group = el("ui-tree-group", { className: "chat-children", "aria-busy": view.loading ? "true" : undefined });
  for (const child of view.rows) {
    const title = child.summary || child.task;
    const row = treeItem(childValue(key, child.id), title, () => runtimeHooks.chooseSubagent?.(key, child.id, child.summary),
      el("ui-tree-item-label", { className: "chat-thread chat-child", title: child.task + (child.description ? "\n" + child.description : "") }, [
        el("div", { className: "chat-thread-row" }, [
          el("span", { className: "nav-dot", "data-state": child.dot, "aria-hidden": "true" }),
          el("span", { className: "chat-child-title", text: title }),
        ]),
        el("small", { className: "chat-child-meta", "data-state": child.dot, text: child.id.slice(0, 6) + " · " + child.status }),
        child.description ? el("div", { className: "chat-child-desc", text: child.description }) : null,
      ]));
    row.setAttribute("aria-description", [child.id.slice(0, 6), child.status, child.description].filter(Boolean).join(" · "));
    group.append(row);
  }
  if (view.failed) {
    const retry = "重新加载子 agent";
    group.append(treeItem("retry:" + key, retry, () => { void loadChatChildren(key, true); },
      el("ui-tree-item-label", { className: "chat-show-more", text: retry })));
  } else if (!view.rows.length) {
    group.append(el("div", { className: "chat-tree-note", text: view.note }));
  }
  if (view.more) group.append(treeItem("more:" + key, view.more, () => {
    if (showAll.has(key)) showAll.delete(key); else showAll.add(key);
    renderChatNavigation();
  }, el("ui-tree-item-label", { className: "chat-show-more", text: view.more })));
  const parent = treeItem(key, name, () => runtimeHooks.chooseChat?.(key), label, group);
  parent.className = "chat-family";
  parent.setAttribute("aria-description", [key, view.badge].filter(Boolean).join(" · "));
  return parent;
}

export function renderChatNavigation(threads: Thread[] = state.overview?.threads ?? [{ key: "owner", name: "主人会话" }]) {
  const host = $("chat-thread-list"), tree = host.querySelector("ui-tree") ?? createNavigationTree();
  const focused = document.activeElement;
  const focusedItem = tree.contains(focused) ? focused?.closest("ui-tree-item") : null;
  const focusKey = focusedItem?.value, focusParent = focusedItem?.parentElement?.closest("ui-tree-item")?.value;
  const { active } = topologySummary();
  let statusHint = host.querySelector(".chat-live-summary");
  if (active) {
    if (!statusHint) {
      statusHint = el("div", { className: "chat-live-summary" }, [
        el("span", { className: "nav-dot", "data-state": "active", "aria-hidden": "true" }), el("span"),
      ]);
      host.prepend(statusHint);
    }
    const text = `${active} 个节点执行中`;
    if (statusHint.lastElementChild!.textContent !== text) statusHint.lastElementChild!.textContent = text;
  } else statusHint?.remove();

  // 概览和拓扑轮询只替换内容有变化的分支，保留其他行的焦点和 SDK 注册。
  const previous = new Map([...tree.querySelectorAll<HTMLElement>(":scope > ui-tree-item")].map(item => [item.getAttribute("value"), item]));
  const families = threads.map(thread => {
    const view = threadView(thread), signature = JSON.stringify(view);
    const current = previous.get(thread.key);
    previous.delete(thread.key);
    if (current && signatures.get(current) === signature) return current;
    const next = renderFamily(view);
    signatures.set(next, signature);
    current?.replaceWith(next);
    return next;
  });
  for (const removed of previous.values()) removed.remove();
  for (const [index, family] of families.entries()) {
    if (tree.children[index] !== family) tree.insertBefore(family, tree.children[index] ?? null);
  }
  if (!tree.isConnected) host.append(tree);
  const value = cs.chat.kind === "thread" ? cs.chat.thread : childValue(cs.chat.thread, cs.chat.id);
  if (tree.value !== value) tree.value = value;
  const open = tree.expanded;
  if (open.length !== expanded.size || open.some(key => !expanded.has(key))) tree.expanded = [...expanded];
  if (focusKey && document.activeElement !== focusedItem) queueMicrotask(() => {
    // 等 SDK 登记好新节点再恢复键盘位置。重试行消失时回到父会话。
    if (document.activeElement !== document.body && !tree.contains(document.activeElement)) return;
    tree.api.focus([focusKey, focusParent].find(key => key && findItem(tree, key)));
  });
  for (const thread of threads) if (expanded.has(thread.key) && !children.has(thread.key)) void loadChatChildren(thread.key);
}
Object.assign(runtimeHooks, { renderChatNavigation, refreshChatChildren, expandChatThread, resetChatNavigation });
