import { ADMIN_PAGE_SIZE } from "../src/shared/page-size";
import { el } from "./dom";
import type * as T from "./types";

export const runtimeHooks: {
  showLogin?: (message: string) => void;
  refresh?: () => Promise<unknown>;
  consoleView?: (view: string, subtab?: string, options?: { fromHistory?: boolean }) => void;
  selectManagementSubtab?: (view: string, subtab: string) => boolean;
  loadUsage?: () => Promise<void>;
  refreshUsage?: () => void;
  refreshUsageLive?: () => void;
  scheduleUsagePoll?: () => void;
  scheduleChatPoll?: () => void;
  requestChatReload?: () => void;
  syncChatStateBanner?: () => void;
  loadHealth?: () => Promise<void>;
  loadOverview?: () => Promise<void>;
  refreshMindLive?: () => void;
  loadModel?: () => Promise<void>;
  loadSettings?: () => Promise<void>;
  loadSkills?: () => Promise<void>;
  loadEvents?: () => Promise<void>;
  loadSchedules?: () => Promise<void>;
  loadSources?: () => Promise<void>;
  loadChat?: () => Promise<void>;
  loadSubagentChat?: (older?: boolean) => Promise<void>;
  resetChatTrace?: () => void;
  resetSubagentChat?: () => void;
  renderChatNavigation?: (threads?: T.Overview["threads"]) => void;
  refreshChatChildren?: (force?: boolean, thread?: string) => void;
  expandChatThread?: (thread: string) => void;
  resetChatNavigation?: () => void;
  chooseChat?: (key: string, locateTurn?: string | null) => Promise<void> | void;
  chooseSubagent?: (thread: string, id: string, summary: string) => void;
  renderConsoleThreads?: () => void;
  renderChatHeader?: () => void;
  openRequest?: (id: string) => Promise<void>;
  clearRequestDetail?: () => void;
  openUsage?: (criteria: { thread?: string; actor?: string; purpose?: string; range?: string; label?: string }) => void;
  resetUsageFilter?: () => void;
  openTurnTrace?: (thread: string, turnId: string, focusId?: string) => void;
  openHistory?: (thread: string) => void;
  compactChat?: (thread: string) => Promise<void>;
  resetThread?: (thread: string, trigger?: HTMLButtonElement) => Promise<void>;
  closeSessionHistory?: () => void;
  resetMemory?: () => void;
  downloadAsset?: (asset: T.Asset) => Promise<void>;
} = {};

export const state = {
  overview: null as T.Overview | null,
  health: null as T.HealthReport | null,
  settings: null as T.Settings | null,
  model: null as T.ModelView | null,
  eventKind: "",
  eventResult: "",
  eventThread: "owner",
  before: undefined as number | undefined,
  history: [] as (number | undefined)[],
  next: undefined as number | undefined,
  eventsVersion: 0,
  expandedEvents: new Set<string>(),
  memoryQuery: "",
  skills: [] as T.SkillSummary[],
  armedSkill: null as string | null,
  healthTimer: undefined as number | undefined,
  noticeTimer: undefined as number | undefined,
  subagents: {} as Record<string, { list: T.SubagentItem[] | null }>,
  schedules: [] as T.Schedule[],
  armedSchedule: null as string | null,
  scheduleFilter: "active",
  scheduleQuery: "",
  expandedSchedules: new Set<string>(),
  editingScheduleId: null as string | null,
  sources: null as T.Sources | null,
  editingSource: null as string | null,
  sourceForms: {} as Record<string, HTMLDetailsElement>,
};

export const cs = {
  view: "usage",
  until: Date.now(),
  requestVersion: 0,
  detailVersion: 0,
  chat: { kind: "thread", thread: "owner" } as T.ChatTarget,
  chatVersion: 0,
  fingerprint: "",
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  resizeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  sending: false,
  epoch: 0,
  pending: null as { requestId: string; text: string } | null,
  chatActive: false,
  requestActive: false,
  chatLoading: false,
  chatPendingReload: false,
  messages: new Map<string, T.ChatMessage>(),
  progress: new Map<string, T.TurnProgress>(),
  chatAfter: null as number | null,
  chatRevision: undefined as number | undefined,
  chart: undefined as { u: T.Usage; since: number; until: number } | undefined,
  awaitingInput: null as string | null,
  locateTurn: null as string | null,
};

const VALID_VIEWS = new Set(["usage", "chat", "inbox", "models", "memory", "operations", "access", "workspace"]);

export function isSpecialHash(hash: string): boolean {
  if (!hash || hash.startsWith("#v=")) return false;
  if (hash.startsWith("#cloudflare?") || /^#mcp-server=[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(hash)) return true;
  const q = new URLSearchParams(hash.slice(1));
  return q.has("state") && (q.has("code") || q.has("error"));
}

export function parseNavHash(hash: string): { view: string; subtab?: string } | null {
  if (!hash || isSpecialHash(hash)) return null;
  const m = /^#v=([a-z]+)(?:\/([a-z0-9-]+))?$/.exec(hash);
  if (!m || !VALID_VIEWS.has(m[1]!)) return null;
  return m[2] ? { view: m[1]!, subtab: m[2] } : { view: m[1]! };
}

export function syncNavHash(view: string, subtab?: string, push = false): void {
  if (typeof location === "undefined" || typeof history === "undefined" || isSpecialHash(location.hash)) return;
  const target = view === "usage" && !subtab ? "" : `#v=${view}${subtab ? "/" + subtab : ""}`;
  if (location.hash === target) return;
  const next = `${location.pathname}${location.search || ""}${target}`;
  if (push && typeof history.pushState === "function") history.pushState(null, "", next);
  else if (typeof history.replaceState === "function") history.replaceState(null, "", next);
}

export const listPages = new Map<string, number>();
export const listContents = new WeakMap<HTMLElement, Element[]>();

export function listPager(target: HTMLElement): HTMLElement {
  const table = target.tagName === "TBODY" ? target.parentElement : null;
  const anchor = table ? (table.parentElement?.classList.contains("scroll") ? table.parentElement : table) : target;
  const next = anchor.nextElementSibling;
  if (next instanceof HTMLElement && next.dataset.listPager === "true") return next;
  const bar = el("div", { className: "pager", "data-list-pager": "true" });
  anchor.after(bar);
  return bar;
}

export function renderListPager(target: HTMLElement, page: number, hasNext: boolean, previous: () => void, next: () => void, total?: number) {
  const bar = listPager(target);
  bar.hidden = false;
  bar.replaceChildren(
    el("span", { className: "muted small", text: "第 " + page + " 页 · 每页 " + ADMIN_PAGE_SIZE + " 条" + (total === undefined ? "" : " · 共 " + total + " 条") }),
    el("div", { className: "row" }, [
      el("button", { className: "btn compact", type: "button", text: "上一页", disabled: page === 1, onclick: previous }),
      el("button", { className: "btn compact", type: "button", text: "下一页", disabled: !hasNext, onclick: next }),
    ]),
  );
  return bar;
}

const drawnPages = new Map<string, number>();

export function paginateChildren(target: HTMLElement, { key = target.id, attachedRows = false }: { key?: string; attachedRows?: boolean } = {}) {
  const groups: Element[][] = [];
  for (const node of target.children) {
    if (attachedRows && node.firstElementChild instanceof HTMLTableCellElement && node.firstElementChild.colSpan > 1 && groups.length) {
      groups[groups.length - 1]!.push(node);
    } else groups.push([node]);
  }
  listContents.set(target, groups.flat());
  if (listPages.size === 0 && drawnPages.size > 0) drawnPages.clear();
  const pages = Math.max(1, Math.ceil(groups.length / ADMIN_PAGE_SIZE));
  let page = Math.min(listPages.get(key) || 1, pages);
  const draw = () => {
    const animate = drawnPages.get(key) !== page;
    drawnPages.set(key, page);
    listPages.set(key, page);
    const visible = groups.slice((page - 1) * ADMIN_PAGE_SIZE, page * ADMIN_PAGE_SIZE);
    if (animate) {
      visible.forEach((group, idx) => {
        for (const node of group) {
          if (node instanceof HTMLElement) {
            node.classList.add("fx-enter");
            node.style.setProperty("--fx-i", String(idx));
          }
        }
      });
    }
    target.replaceChildren(...visible.flat());
    const bar = renderListPager(target, page, page < pages, () => { page--; draw(); }, () => { page++; draw(); }, groups.length);
    bar.hidden = groups.length <= ADMIN_PAGE_SIZE;
  };
  draw();
}

export function paginatedBlock(key: string, nodes: HTMLElement[]) {
  const target = el("div", {}, nodes), box = el("div", {}, [target]);
  paginateChildren(target, { key });
  return box;
}

export function listInputs(target: HTMLElement, selector: string): HTMLInputElement[] {
  return (listContents.get(target) || [...target.children])
    .flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)])
    .filter((node): node is HTMLInputElement => node instanceof HTMLInputElement);
}
