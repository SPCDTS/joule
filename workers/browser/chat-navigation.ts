import { $, el, state, SUBAGENT_STATUS } from "./app";
import { cs, chooseChat, chooseSubagent } from "./console";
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

export function renderChatNavigation(threads: Pick<Overview["threads"][number], "key" | "name">[] = state.overview?.threads ?? [{ key: "owner", name: "主人会话" }]) {
  const host = $("chat-thread-list"), focused = document.activeElement;
  const focusKey = focused instanceof HTMLElement && host.contains(focused) ? focused.dataset.nav : undefined;
  const { active } = topologySummary();
  const statusHint = active ? el("div", { className: "chat-live-summary" }, [
    el("span", { className: "nav-dot", "data-state": "active", "aria-hidden": "true" }),
    el("span", { text: `${active} 个节点执行中` }),
  ]) : null;

  const list = el("ul", { className: "chat-tree", "aria-label": "会话与子 agent" });
  for (const thread of threads) {
    const cached = children.get(thread.key), selected = cs.chat.thread === thread.key;
    const runningChildren = cached?.kind === "ready" ? cached.items.filter(c => c.status === "running").length : 0;
    const { state: parentState, badge } = threadDotState(thread.key, runningChildren);

    const parent = el("button", {
      className: "chat-thread",
      type: "button",
      "data-nav": "thread:" + thread.key,
      "aria-current": String(selected && cs.chat.kind === "thread"),
      onclick: () => chooseChat(thread.key),
    }, [
      el("div", { className: "chat-thread-row" }, [
        el("span", { className: "nav-dot", "data-state": parentState, "aria-hidden": "true" }),
        el("span", { className: "chat-thread-title", text: thread.name || (thread.key === "owner" ? "主人会话" : thread.key) }),
        badge ? el("span", { className: "chat-thread-badge", "data-state": parentState, text: badge }) : null,
      ]),
      el("small", { text: thread.key }),
    ]);

    const details = el("details", { className: "chat-children", open: expanded.has(thread.key) }), nested = el("ul");
    const count = cached?.kind === "ready" ? "（" + cached.items.length + "）" : "";
    details.append(el("summary", { "data-nav": "children:" + thread.key, text: "子 agent" + count }), nested);
    if (cached?.kind === "ready") {
      const preview = chatChildren(cached.items, Date.now(), selected && cs.chat.kind === "subagent" ? cs.chat.id : undefined, showAll.has(thread.key));
      for (const child of preview.items) {
        const topoChild = topologySubagentNode(thread.key, child.id);
        const dotState = subagentDotState(child.status, topoChild?.activity);
        const descText = topoChild?.description?.text || "";
        const statusText = SUBAGENT_STATUS[child.status]?.[0] || child.status;
        nested.append(el("li", {}, [el("button", {
          className: "chat-thread chat-child",
          type: "button",
          "data-nav": "subagent:" + child.id,
          "aria-current": String(selected && cs.chat.kind === "subagent" && cs.chat.id === child.id),
          title: child.task + (descText ? "\n" + descText : ""),
          onclick: () => chooseSubagent(thread.key, child.id, child.summary),
        }, [
          el("div", { className: "chat-thread-row" }, [
            el("span", { className: "nav-dot", "data-state": dotState, "aria-hidden": "true" }),
            el("span", { className: "chat-child-title", text: child.summary || child.task }),
          ]),
          el("small", { className: "chat-child-meta", "data-state": dotState, text: child.id.slice(0, 6) + " · " + statusText }),
          descText ? el("div", { className: "chat-child-desc", text: descText }) : null,
        ])]));
      }
      if (!preview.items.length) nested.append(el("li", { className: "chat-tree-note", text: cached.items.length ? "暂无近期活动" : "暂无子 agent" }));
      if (preview.hidden) nested.append(el("li", {}, [el("button", {
        className: "chat-show-more",
        type: "button",
        "data-nav": "more:" + thread.key,
        "aria-expanded": String(showAll.has(thread.key)),
        text: showAll.has(thread.key) ? "收起" : "展开显示（" + preview.hidden + "）",
        onclick: () => { if (showAll.has(thread.key)) showAll.delete(thread.key); else showAll.add(thread.key); renderChatNavigation(); },
      })]));
    } else if (cached?.kind === "error") {
      nested.append(el("li", {}, [el("button", { className: "btn compact", type: "button", "data-nav": "retry:" + thread.key, text: "重新加载子 agent", onclick: () => loadChatChildren(thread.key, true) })]));
    } else nested.append(el("li", { className: "chat-tree-note", text: "加载中…" }));

    details.addEventListener("toggle", () => {
      if (!details.isConnected) return;
      if (details.open) { expanded.add(thread.key); if (!children.has(thread.key)) void loadChatChildren(thread.key); }
      else expanded.delete(thread.key);
    });
    list.append(el("li", { className: "chat-family" }, [parent, details]));
  }
  host.replaceChildren(...(statusHint ? [statusHint, list] : [list]));
  if (focusKey) list.querySelector<HTMLElement>('[data-nav="' + CSS.escape(focusKey) + '"]')?.focus({ preventScroll: true });
  for (const thread of threads) if (expanded.has(thread.key) && !children.has(thread.key)) void loadChatChildren(thread.key);
}
