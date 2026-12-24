import type { D7State, SubagentSummaryItem, TurnTraceItem } from "../d7-state";
import type { D7SyncController } from "../d7-sync";

export const MODULE_SUBTABS: Record<string, string[]> = {
  memory: ["entries", "mind", "skills", "threads"],
  events: ["sources", "mail", "audit"],
  mcp: ["servers", "cua", "cf", "peers"],
  proposals: ["proposals", "inbox"],
  diag: ["health", "policy", "alerts", "ops"],
};

export const PAGE_SIZE = 10;

export interface JouleChipSpec {
  label: string;
  prompt: string;
  reply: string;
  action?: string;
}

export interface ModCtx {
  replies: Record<string, string>;
  sync: D7SyncController;
  refresh(opts?: { sync?: boolean }): void;
  rehydrate(id: string): void;
  refreshIfActive(id: string, opts?: { sync?: boolean }): void;
  isModuleActive(id: string): boolean;
  setSubtab(id: string, subtab: string): void;
  navigate(id: string, subtab?: string | null, opts?: { thread?: string; turnId?: string }): void;
  sendOwnerMessage(raw: string): void;
  setQQHealth(next: "ready" | "unconfigured" | "degraded"): void;
  syncHub(): void;
  pulseCore(color?: string): void;
  burst(btnEl: Element | null): void;
  toast(msg: string, isErr?: boolean): void;
  springNum(el: Element | null, targetVal: number, fmtFn?: (v: number) => string, startVal?: number | null): void;
}

export type ModuleCommandMutator = (cmd: string) => string | undefined;

export function escapeHtml(str: unknown): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ---------------- Keyed In-Place DOM Morphing Engine ---------------- */

interface TrackedListener {
  target: Element;
  type: string;
  listener: EventListenerOrEventListenerObject;
  options: boolean | AddEventListenerOptions | undefined;
}

const AEL_PATCHED = Symbol.for("joule.morph.ael.patched");
const IME_PATCHED = Symbol.for("joule.morph.ime.patched");

const morphRoots = new WeakSet<Element>();
const rootListeners = new WeakMap<Element, TrackedListener[]>();
const lastMorphVal = new WeakMap<Element, string>();
const lastMorphChecked = new WeakMap<Element, boolean>();
const lastMorphOpen = new WeakMap<Element, boolean>();
let composingEl: Element | null = null;

export function isMorphComposing(el: Element): boolean {
  return composingEl === el;
}

function ensureMorphHooks(el: Element): void {
  const doc = el.ownerDocument;
  if (doc && !(doc as unknown as Record<symbol, boolean>)[IME_PATCHED]) {
    (doc as unknown as Record<symbol, boolean>)[IME_PATCHED] = true;
    doc.addEventListener(
      "compositionstart",
      (ev) => {
        if (ev.target && (ev.target as Node).nodeType === 1) composingEl = ev.target as Element;
      },
      true,
    );
    doc.addEventListener(
      "compositionend",
      (ev) => {
        if (composingEl === ev.target) composingEl = null;
      },
      true,
    );
  }
  const win = doc?.defaultView as { Element?: typeof Element } | null;
  const proto = (win?.Element ?? (typeof Element !== "undefined" ? Element : null))?.prototype as
    | (Element & Record<symbol, boolean>)
    | undefined;
  if (!proto || Object.prototype.hasOwnProperty.call(proto, AEL_PATCHED)) return;
  proto[AEL_PATCHED] = true;
  const origAel = proto.addEventListener;
  proto.addEventListener = function (
    this: Element,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    origAel.call(this, type, listener as EventListenerOrEventListenerObject, options);
    if (!listener || typeof this.hasAttribute !== "function") return;
    if (this.hasAttribute("data-port-dock")) return;
    let cur = this.parentElement;
    while (cur) {
      if (morphRoots.has(cur)) {
        let list = rootListeners.get(cur);
        if (!list) {
          list = [];
          rootListeners.set(cur, list);
        }
        list.push({ target: this, type, listener, options });
        break;
      }
      cur = cur.parentElement;
    }
  };
}

function clearRootListeners(el: Element): void {
  const list = rootListeners.get(el);
  if (list && list.length > 0) {
    for (let i = 0; i < list.length; i++) {
      const rec = list[i]!;
      rec.target.removeEventListener(rec.type, rec.listener, rec.options);
    }
    list.length = 0;
  }
}

function getControlKey(el: Element): string {
  const tag = el.tagName;
  if (tag === "SELECT") {
    const opts = el.querySelectorAll("option");
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i]!;
      if (o.hasAttribute("selected")) return o.getAttribute("value") ?? o.textContent ?? "";
    }
    return opts[0]?.getAttribute("value") ?? opts[0]?.textContent ?? "";
  }
  if (tag === "TEXTAREA") return el.textContent ?? "";
  return el.getAttribute("value") ?? "";
}

function seedSubtreeBaselines(root: ParentNode): void {
  const controls = root.querySelectorAll("details, input, textarea, select");
  for (let i = 0; i < controls.length; i++) {
    const node = controls[i]!;
    const tag = node.tagName;
    if (tag === "DETAILS") {
      lastMorphOpen.set(node, node.hasAttribute("open"));
    } else if (tag === "INPUT") {
      const tp = (node.getAttribute("type") || "text").toLowerCase();
      if (tp === "checkbox" || tp === "radio") lastMorphChecked.set(node, node.hasAttribute("checked"));
      else lastMorphVal.set(node, node.getAttribute("value") ?? "");
    } else if (tag === "TEXTAREA" || tag === "SELECT") {
      lastMorphVal.set(node, getControlKey(node));
    }
  }
  if (root instanceof Element) {
    const tag = root.tagName;
    if (tag === "DETAILS") lastMorphOpen.set(root, root.hasAttribute("open"));
    else if (tag === "INPUT") {
      const tp = (root.getAttribute("type") || "text").toLowerCase();
      if (tp === "checkbox" || tp === "radio") lastMorphChecked.set(root, root.hasAttribute("checked"));
      else lastMorphVal.set(root, root.getAttribute("value") ?? "");
    } else if (tag === "TEXTAREA" || tag === "SELECT") {
      lastMorphVal.set(root, getControlKey(root));
    }
  }
}

const KEY_ATTRS = [
  "data-turn",
  "data-msg-id",
  "data-req-id",
  "data-mem-id",
  "data-cron-open",
  "data-al-sel",
  "data-sb-file",
  "data-thread-pick",
  "data-es-sel",
  "data-panel",
  "id",
] as const;

function hasSameDataAttrs(a: Element, b: Element): boolean {
  const aa = a.attributes;
  const ba = b.attributes;
  let aCount = 0;
  for (let i = 0; i < aa.length; i++) {
    const attr = aa[i]!;
    if (!attr.name.startsWith("data-")) continue;
    if (attr.name === "data-prev-num" || attr.name === "data-bound-click") continue;
    aCount++;
    if (b.getAttribute(attr.name) !== attr.value) return false;
  }
  let bCount = 0;
  for (let i = 0; i < ba.length; i++) {
    const name = ba[i]!.name;
    if (!name.startsWith("data-") || name === "data-prev-num" || name === "data-bound-click") continue;
    bCount++;
  }
  return aCount === bCount;
}

function getNodeKey(node: Node): string | null {
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  for (let i = 0; i < KEY_ATTRS.length; i++) {
    const attr = KEY_ATTRS[i]!;
    const val = el.getAttribute(attr);
    if (val) return `${el.tagName}\0${attr}\0${val}`;
  }
  return null;
}

function findDirectChildByClass(parent: Element, cls: string): Element | null {
  const ch = parent.children;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i]!.classList.contains(cls)) return ch[i]!;
  }
  return null;
}

function morphAttributes(oldEl: Element, newEl: Element): { skipChildren: boolean } {
  const tag = oldEl.tagName;
  const doc = oldEl.ownerDocument;
  const isFocused = Boolean(doc && doc.activeElement === oldEl);
  const isComposing = composingEl === oldEl;

  if (tag === "DETAILS") {
    const nextOpen = newEl.hasAttribute("open");
    const prevOpen = lastMorphOpen.get(oldEl);
    if (prevOpen === undefined ? oldEl.hasAttribute("open") !== nextOpen : nextOpen !== prevOpen) {
      if (nextOpen) oldEl.setAttribute("open", "");
      else oldEl.removeAttribute("open");
      (oldEl as HTMLDetailsElement).open = nextOpen;
    }
    lastMorphOpen.set(oldEl, nextOpen);
  }

  let preserveTextarea = false;
  let preserveInputVal = false;
  let preserveChecked = false;
  let nextSelectVal: string | null = null;
  let liveSelectVal: string | null = null;

  if (tag === "INPUT") {
    const tp = (newEl.getAttribute("type") || oldEl.getAttribute("type") || "text").toLowerCase();
    if (tp === "checkbox" || tp === "radio") {
      const nextChecked = newEl.hasAttribute("checked");
      const prevChecked = lastMorphChecked.get(oldEl);
      if (isFocused) {
        preserveChecked = true;
      } else if (prevChecked === undefined || nextChecked !== prevChecked) {
        if (nextChecked) oldEl.setAttribute("checked", "");
        else oldEl.removeAttribute("checked");
        (oldEl as HTMLInputElement).checked = nextChecked;
      } else {
        preserveChecked = true;
      }
      lastMorphChecked.set(oldEl, nextChecked);
    } else {
      const nextVal = newEl.getAttribute("value") ?? "";
      const prevVal = lastMorphVal.get(oldEl);
      const preserveDraft = newEl.hasAttribute("data-morph-draft");
      const explicitClear = nextVal === "" && prevVal !== undefined && prevVal !== "" && !isComposing;
      if ((isFocused || isComposing) && !explicitClear) {
        preserveInputVal = true;
      } else if (prevVal === undefined || nextVal !== prevVal || (!isFocused && !preserveDraft && (oldEl as HTMLInputElement).value !== nextVal)) {
        if ((oldEl as HTMLInputElement).value !== nextVal) {
          (oldEl as HTMLInputElement).value = nextVal;
        }
      } else {
        preserveInputVal = true;
      }
      lastMorphVal.set(oldEl, nextVal);
    }
  } else if (tag === "TEXTAREA") {
    const nextVal = newEl.textContent ?? "";
    const prevVal = lastMorphVal.get(oldEl);
    const preserveDraft = newEl.hasAttribute("data-morph-draft");
    const explicitClear = nextVal === "" && prevVal !== undefined && prevVal !== "" && !isComposing;
    if ((isFocused || isComposing) && !explicitClear) {
      preserveTextarea = true;
    } else if (prevVal === undefined || nextVal !== prevVal || (!isFocused && !preserveDraft && (oldEl as HTMLTextAreaElement).value !== nextVal)) {
      if ((oldEl as HTMLTextAreaElement).value !== nextVal) {
        (oldEl as HTMLTextAreaElement).value = nextVal;
      }
    } else {
      preserveTextarea = true;
    }
    lastMorphVal.set(oldEl, nextVal);
  } else if (tag === "SELECT") {
    nextSelectVal = getControlKey(newEl);
    liveSelectVal = (oldEl as HTMLSelectElement).value;
  }

  const oldAttrs = oldEl.attributes;
  for (let i = oldAttrs.length - 1; i >= 0; i--) {
    const name = oldAttrs[i]!.name;
    if (name === "open" && tag === "DETAILS") continue;
    if (name === "data-bound-click" && oldEl.hasAttribute("data-port-dock")) continue;
    if (name === "value" && tag === "INPUT" && preserveInputVal) continue;
    if (name === "checked" && tag === "INPUT" && preserveChecked) continue;
    if (!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }

  const newAttrs = newEl.attributes;
  for (let i = 0; i < newAttrs.length; i++) {
    const attr = newAttrs[i]!;
    const name = attr.name;
    if (name === "open" && tag === "DETAILS") continue;
    if (name === "data-bound-click" && oldEl.hasAttribute("data-port-dock")) continue;
    if (name === "value" && tag === "INPUT" && preserveInputVal) continue;
    if (name === "checked" && tag === "INPUT" && preserveChecked) continue;
    if (tag === "CANVAS" && (name === "width" || name === "height") && oldEl.getAttribute(name) === attr.value) continue;
    if (oldEl.getAttribute(name) !== attr.value) oldEl.setAttribute(name, attr.value);
  }

  if (tag === "SELECT" && nextSelectVal !== null) {
    const prevVal = lastMorphVal.get(oldEl);
    morphChildren(oldEl, Array.from(newEl.childNodes));
    if (isFocused && liveSelectVal !== null) {
      (oldEl as HTMLSelectElement).value = liveSelectVal;
    } else if (prevVal === undefined || nextSelectVal !== prevVal) {
      (oldEl as HTMLSelectElement).value = nextSelectVal;
    }
    lastMorphVal.set(oldEl, nextSelectVal);
    return { skipChildren: true };
  }

  return { skipChildren: preserveTextarea };
}

function morphElement(oldEl: Element, newEl: Element): void {
  const { skipChildren } = morphAttributes(oldEl, newEl);
  if (!skipChildren) {
    morphChildren(oldEl, Array.from(newEl.childNodes));
  }
}

function morphChildren(parent: Element, nextNodes: Node[]): void {
  const oldNodes = Array.from(parent.childNodes);
  const keyedOld = new Map<string, Element>();
  const oldKeys = new Map<Node, string>();

  for (let i = 0; i < oldNodes.length; i++) {
    const n = oldNodes[i]!;
    const k = getNodeKey(n);
    if (k && !keyedOld.has(k)) {
      keyedOld.set(k, n as Element);
      oldKeys.set(n, k);
    }
  }

  const used = new Set<Node>();
  let oldCursor = 0;
  let cursorNode = parent.firstChild;

  for (let i = 0; i < nextNodes.length; i++) {
    const nextNode = nextNodes[i]!;
    const k = getNodeKey(nextNode);
    let match: Node | null = null;

    if (k) {
      const candidate = keyedOld.get(k);
      if (candidate && !used.has(candidate) && (nextNode.nodeType !== 1 || hasSameDataAttrs(candidate, nextNode as Element))) {
        match = candidate;
      }
    } else {
      const wantType = nextNode.nodeType;
      const wantTag = wantType === 1 ? (nextNode as Element).tagName : "";
      const limit = Math.min(oldNodes.length, oldCursor + 6);
      for (let j = oldCursor; j < limit; j++) {
        const cand = oldNodes[j]!;
        if (used.has(cand) || oldKeys.has(cand)) continue;
        if (
          cand.nodeType === wantType &&
          (wantType !== 1 || ((cand as Element).tagName === wantTag && hasSameDataAttrs(cand as Element, nextNode as Element)))
        ) {
          match = cand;
          if (j === oldCursor) oldCursor++;
          break;
        }
      }
    }

    if (match) {
      used.add(match);
      if (match === cursorNode) {
        cursorNode = cursorNode.nextSibling;
      } else {
        parent.insertBefore(match, cursorNode);
      }
      if (match.nodeType === 3 || match.nodeType === 8) {
        if (match.nodeValue !== nextNode.nodeValue) match.nodeValue = nextNode.nodeValue;
      } else if (match.nodeType === 1 && nextNode.nodeType === 1) {
        morphElement(match as Element, nextNode as Element);
      }
    } else {
      if (nextNode.nodeType === 1) seedSubtreeBaselines(nextNode as Element);
      parent.insertBefore(nextNode, cursorNode);
    }
  }

  for (let i = 0; i < oldNodes.length; i++) {
    const cand = oldNodes[i]!;
    if (!used.has(cand) && cand.parentNode === parent) {
      parent.removeChild(cand);
    }
  }
}

export function morphHtml(el: Element, html: string): void {
  ensureMorphHooks(el);
  morphRoots.add(el);
  clearRootListeners(el);

  if (!html) {
    el.replaceChildren();
    return;
  }

  const frag = el.ownerDocument.createRange().createContextualFragment(html);
  if (!el.firstChild) {
    seedSubtreeBaselines(frag);
    el.replaceChildren(frag);
    return;
  }

  // Handle #module-stage hydrated structure (.m-body + [data-side-slot] + .stage-chassis-svg)
  const liveBody = findDirectChildByClass(el, "m-body");
  if (liveBody) {
    const fragChildren = Array.from(frag.childNodes);
    const fragHead = fragChildren.find((n) => n.nodeType === 1 && (n as Element).matches("header.m-head")) as Element | undefined;
    const fragDock = fragHead?.querySelector("[data-port-dock]") ?? null;
    const fragModId = fragDock?.getAttribute("data-port-dock") ?? "";
    const curModId = (el as HTMLElement).dataset?.module ?? "";

    if (fragHead && (!curModId || !fragModId || curModId === fragModId)) {
      const liveHead = findDirectChildByClass(el, "m-head");
      const liveFoot = findDirectChildByClass(el, "stage-joule-foot");
      const liveSideSlot = findDirectChildByClass(el, "stage-side-slot");
      const liveDock = liveSideSlot?.querySelector("[data-port-dock]") ?? null;
      const liveChassis = findDirectChildByClass(el, "stage-chassis-svg");

      if (fragDock && liveDock) {
        morphElement(liveDock, fragDock);
        fragDock.remove();
      }

      const bodyNodes: Node[] = [];
      let fragFoot: Element | null = null;
      let fragTabs: Element | null = null;
      for (const n of fragChildren) {
        if (n === fragHead) continue;
        if (n.nodeType === 1) {
          const elem = n as Element;
          if (elem.matches("footer.stage-joule-foot")) {
            fragFoot = elem;
            continue;
          }
          if (elem.matches(".m-tabs")) {
            fragTabs = elem;
            continue;
          }
        }
        bodyNodes.push(n);
      }

      if (liveHead) morphElement(liveHead, fragHead);
      else {
        seedSubtreeBaselines(fragHead);
        el.insertBefore(fragHead, liveBody);
      }

      const liveTabs = findDirectChildByClass(el, "m-tabs");
      if (fragTabs && liveTabs) morphElement(liveTabs, fragTabs);
      else if (fragTabs && !liveTabs) {
        seedSubtreeBaselines(fragTabs);
        el.insertBefore(fragTabs, liveBody);
      } else if (!fragTabs && liveTabs) {
        liveTabs.remove();
      }

      morphChildren(liveBody, bodyNodes);

      const tailAnchor = liveSideSlot ?? liveChassis ?? null;
      if (fragFoot && liveFoot) {
        morphElement(liveFoot, fragFoot);
      } else if (fragFoot && !liveFoot) {
        seedSubtreeBaselines(fragFoot);
        el.insertBefore(fragFoot, tailAnchor);
      } else if (!fragFoot && liveFoot) {
        liveFoot.remove();
      }
      return;
    }
  }

  morphChildren(el, Array.from(frag.childNodes));
}

export function setHtml(el: Element, html: string): void {
  morphHtml(el, html);
}

export function downloadBlob(filename: string, text: string, mime = "text/plain;charset=utf-8"): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function buildTurnOtlpJson(trace: TurnTraceItem | null | undefined): string {
  if (!trace) return "{}";
  return JSON.stringify(
    {
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "joule" } }] },
          scopeSpans: [
            {
              scope: { name: "joule.turn" },
              spans: trace.spans.map((s) => ({
                traceId: trace.turnId,
                spanId: s.id,
                parentSpanId: s.parent || "",
                name: s.title,
                startTimeUnixNano: String((trace.started + s.startMs) * 1e6),
                endTimeUnixNano: String((trace.started + s.endMs) * 1e6),
                status: { code: s.status === "error" || s.status === "failed" ? 2 : 1 },
                attributes: Object.entries(s.detail || {}).map(([k, v]) => ({
                  key: k,
                  value: { stringValue: String(v) },
                })),
              })),
            },
          ],
        },
      ],
    },
    null,
    2,
  );
}

export function getComponentHealthSummary(state: D7State): { ready: number; total: number; hasDegraded: boolean } {
  const active = state.diag.components.filter((c) => c.st !== "unconfigured");
  const ready = active.filter((c) => c.st === "ready").length;
  const hasDegraded = active.some((c) => c.st === "degraded") || state.qqHealth === "degraded";
  return { ready, total: active.length || 9, hasDegraded };
}

function getIdentityMeta(id: string, state: D7State): { name: string; badge: string; tone: "green" | "amber" | "red" | "muted" } {
  const qqB = state.qqHealth === "degraded" ? "1006" : state.qqHealth === "unconfigured" ? "未配置" : "28ms";
  const qqTone = state.qqHealth === "degraded" ? "red" : state.qqHealth === "unconfigured" ? "muted" : "green";
  const compHealth = getComponentHealthSummary(state);
  const compOk = `${compHealth.ready}/${compHealth.total}`;
  const curThread = state.chat.threads.find((t) => t.key === state.chat.activeThread);
  const map: Record<string, { name: string; badge: string; tone: "green" | "amber" | "red" | "muted" }> = {
    chat: {
      name: state.chat.viewingSubagentId ? `子任务 · ${state.chat.viewingSubagentId.slice(0, 8)}` : (curThread?.name || "对话"),
      badge: state.chat.viewingSubagentId ? "只读" : state.liveConnected ? "LIVE" : "轮询",
      tone: state.chat.turnRunning || state.chat.compacting || state.chat.switchCompacting ? "amber" : "green",
    },
    model: { name: "模型", badge: `r${state.model.revNum}`, tone: "green" },
    usage: { name: "用量", badge: "", tone: "green" },
    qq: { name: "IM", badge: qqB, tone: qqTone },
    memory: {
      name: "记忆",
      badge: String(state.memory.overview.counts.memories || state.memory.items.filter((m) => m.status === "active").length),
      tone: "green",
    },
    events: { name: "事件源", badge: "", tone: "green" },
    cron: { name: "定时任务", badge: `${state.cron.schedules.filter((s) => s.enabled).length}/${state.cron.schedules.length}`, tone: "green" },
    sandbox: { name: "沙箱", badge: `${state.sandbox.resources.length}/256`, tone: "green" },
    mcp: { name: "MCP", badge: "", tone: "green" },
    proposals: (() => {
      const pendingProps = state.proposals.items.length
        ? state.proposals.items.filter((p) => p.status === "pending").length
        : state.memory.overview.counts.proposalsPending;
      const unreadInbox = state.proposals.inbox.length
        ? state.proposals.inbox.filter((i) => i.status === "unread").length
        : state.memory.overview.counts.inboxUnread;
      const actionable = pendingProps + unreadInbox;
      return {
        name: "提案",
        badge: String(actionable),
        tone: actionable > 0 ? ("amber" as const) : ("green" as const),
      };
    })(),
    diag: { name: "诊断", badge: compOk, tone: compHealth.hasDegraded ? "red" : "green" },
  };
  return map[id] ?? { name: id, badge: "", tone: "green" };
}

export function stageHeaderHTML(id: string, state: D7State, rightHTML = "", tabsHTML = ""): string {
  const m = getIdentityMeta(id, state);
  const cls = m.tone === "red" ? "red" : m.tone === "amber" ? "amber" : m.tone === "muted" ? "muted" : "";
  return `
    <header class="m-head m-stagger" style="--row-i:0">
      <div class="m-head-left">
        <div class="stage-head-slot" data-head-slot="left">
          <div class="stage-port-dock px-frame" data-port-dock="${id}" title="收起模块">
            <canvas class="m-sprite-lg" data-mini-sprite="${id}" width="40" height="40" aria-hidden="true"></canvas>
          </div>
        </div>
        <div class="m-title-row">
          <h1 class="m-title" style="margin:0">${escapeHtml(m.name)}</h1>
          <span class="p-pip ${cls}"></span>
          ${m.badge ? `<span class="m-head-badge">${escapeHtml(m.badge)}</span>` : ""}
        </div>
        ${tabsHTML}
      </div>
      <div class="m-head-right">
        ${rightHTML ? `<div class="m-row-right">${rightHTML}</div>` : ""}
      </div>
    </header>`;
}

export function subtabsHTML(tabs: readonly [string, string][], active: string, attr: string): string {
  return `<nav class="m-tabs">${tabs
    .map(([k, lbl]) => `<button type="button" class="m-tab ${active === k ? "is-on" : ""}" ${attr}="${k}">${lbl}</button>`)
    .join("")}</nav>`;
}

export function pagerHTML(prefix: string, page: number, total: number, pageSize = PAGE_SIZE): string {
  if (total <= pageSize) return "";
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return `<div class="m-pager">
    <span class="mono muted" style="font-size:11px">${page} / ${pages} · ${total}</span>
    <div class="m-row-right">
      <button type="button" class="px-btn sm" ${page <= 1 ? "disabled" : ""} id="${prefix}-prev">‹</button>
      <button type="button" class="px-btn sm" ${page >= pages ? "disabled" : ""} id="${prefix}-next">›</button>
    </div>
  </div>`;
}

export function stageJouleFootHTML(id: string, chips: JouleChipSpec[], replies: Record<string, string>, placeholder = "指令…"): string {
  const shownReply = replies[id];
  return `
    <footer class="stage-joule-foot m-stagger" style="--row-i:5">
      <div class="stage-joule-main">
        ${shownReply ? `<div class="stage-joule-reply"><span class="p-pip"></span><span>${escapeHtml(shownReply)}</span></div>` : ""}
        <form class="stage-joule-form" data-joule-form="${id}">
          <div class="stage-joule-left-col">
            <div class="stage-joule-in-wrap">
              <span class="stage-joule-caret">&gt;</span>
              <input type="text" class="stage-joule-input" placeholder="${escapeHtml(placeholder)}" autocomplete="off" spellcheck="false">
            </div>
          </div>
          <div class="stage-pocket-spacer" data-pocket-spacer="bottom-center"></div>
          <div class="stage-joule-act-wrap">
            <div class="stage-joule-chips">
              ${chips
                .map(
                  (c) =>
                    `<button type="button" class="stage-joule-chip" data-ask-prompt="${escapeHtml(c.prompt)}" data-ask-reply="${escapeHtml(c.reply)}" data-ask-action="${escapeHtml(c.action || "")}">${escapeHtml(c.label)}</button>`,
                )
                .join("")}
            </div>
            <button type="submit" class="px-btn sm" aria-label="发送">→</button>
          </div>
        </form>
      </div>
    </footer>`;
}

export function formatMdLite(text: string): string {
  const parts = String(text || "").split(/```[\w-]*\n([\s\S]*?)```/g);
  return parts
    .map((chunk, idx) => {
      if (idx % 2 === 1) return `<pre class="chat-code"><code>${escapeHtml(chunk.trimEnd())}</code></pre>`;
      return escapeHtml(chunk)
        .replace(/`([^`\n]+)`/g, `<code class="chat-inline-code">$1</code>`)
        .replace(/\n/g, "<br>");
    })
    .join("");
}

export function hwMeterHTML(ratio: number, segs = 12, tone = "on"): string {
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  const lit = r > 0 ? Math.max(1, Math.round(r * segs)) : 0;
  return `<div class="hw-meter" aria-hidden="true">${Array.from(
    { length: segs },
    (_, i) => `<span class="hw-meter-seg ${i < lit ? tone : ""}"></span>`,
  ).join("")}</div>`;
}

export function fmtSec(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function kvGridHTML(items: readonly [string, string, ("accent" | "amber" | "err")?][]): string {
  return `<div class="hw-kv-grid">${items
    .map(
      ([lbl, val, tone]) =>
        `<div class="hw-kv-cell"><span class="hw-kpi-lbl">${escapeHtml(lbl)}</span><span class="hw-kv-val ${tone || ""}" title="${escapeHtml(val)}">${escapeHtml(val)}</span></div>`,
    )
    .join("")}</div>`;
}

export interface RibbonStatItem {
  label: string;
  value: string;
  tone?: "accent" | "amber" | "err";
  meter?: number;
  meterTone?: string;
  title?: string;
}

export function hdRibbonHTML(stats: readonly RibbonStatItem[], rightHTML = "", extraCls = ""): string {
  const cells = stats
    .map((s) => {
      const meter = s.meter !== undefined ? `<span class="hd-mini-meter">${hwMeterHTML(s.meter, 6, s.meterTone || "on")}</span>` : "";
      const titleAttr = s.title ? ` title="${escapeHtml(s.title)}"` : "";
      return `<div class="hd-stat"${titleAttr}><span class="hd-stat-k">${escapeHtml(s.label)}</span><span class="hd-stat-v ${s.tone || ""}">${escapeHtml(s.value)}</span>${meter}</div>`;
    })
    .join("");
  return `<div class="hd-ribbon ${extraCls}"><div class="hd-ribbon-cells">${cells}</div>${rightHTML ? `<div class="hd-ribbon-right">${rightHTML}</div>` : ""}</div>`;
}

export function specGridHTML(items: readonly [string, string, ("accent" | "amber" | "err")?][]): string {
  return `<div class="hd-spec-grid">${items
    .map(
      ([lbl, val, tone]) =>
        `<div class="hd-spec-row"><span class="hd-spec-k">${escapeHtml(lbl)}</span><span class="hd-spec-v ${tone || ""}${val.length > 28 ? " is-wrap" : ""}" title="${escapeHtml(val)}">${escapeHtml(val)}</span></div>`,
    )
    .join("")}</div>`;
}

export function fsHeroMetricHTML(
  label: string,
  value: string,
  sub = "",
  tone: "accent" | "amber" | "err" | "" = "",
): string {
  return `<div class="fs-hero-metric">
    <span class="fs-stat-lbl">${escapeHtml(label)}</span>
    <span class="fs-stat-big ${tone}" title="${escapeHtml(value)}">${escapeHtml(value)}</span>
    ${sub ? `<span class="fs-stat-sub">${escapeHtml(sub)}</span>` : ""}
  </div>`;
}

export function emptyPlateHTML(code: string, title: string, meta = ""): string {
  return `<div class="hw-empty-plate"><span class="hw-empty-code">${escapeHtml(code)}</span><span class="hw-empty-title">${escapeHtml(title)}</span>${meta ? `<span class="hw-empty-meta">${escapeHtml(meta)}</span>` : ""}</div>`;
}

export function parseJsonKvPairs(raw: string): [string, string][] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return Object.entries(parsed as Record<string, unknown>)
      .slice(0, 8)
      .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
  } catch {
    return [];
  }
}

const WEEKDAY_ZH: Record<string, string> = {
  MO: "一",
  TU: "二",
  WE: "三",
  TH: "四",
  FR: "五",
  SA: "六",
  SU: "日",
};

export function humanizeRrule(rrule: string): string {
  const raw = String(rrule || "").trim();
  if (!raw) return "未定义";
  if (!raw.toUpperCase().includes("FREQ=")) return raw;
  const parts: Record<string, string> = {};
  for (const seg of raw.split(";")) {
    const [k, v] = seg.split("=");
    if (k && v) parts[k.toUpperCase()] = v.toUpperCase();
  }
  const hh = String(parts.BYHOUR ?? "0").padStart(2, "0");
  const mm = String(parts.BYMINUTE ?? "0").padStart(2, "0");
  const freq = parts.FREQ;
  if (freq === "MINUTELY") return `每 ${parts.INTERVAL || "1"} 分钟`;
  if (freq === "HOURLY") return `每 ${parts.INTERVAL || "1"} 小时`;
  if (freq === "DAILY") return `每日 ${hh}:${mm}`;
  if (freq === "WEEKLY") {
    const day = parts.BYDAY ? WEEKDAY_ZH[parts.BYDAY] || parts.BYDAY : "五";
    return `每周${day} ${hh}:${mm}`;
  }
  if (freq === "MONTHLY") return `每月 ${parts.BYMONTHDAY || "1"} 日 ${hh}:${mm}`;
  return raw;
}

export function formatSubagentWorkspaceTag(ws: SubagentSummaryItem["workspace"]): string {
  if (!ws) return "";
  const modeLabel = ws.mode === "branch" ? "分支" : ws.mode === "snapshot" ? "快照" : ws.mode === "isolated" ? "隔离" : "共享";
  const parts = [`${modeLabel}(${ws.placement === "isolated" ? "独" : "共"})`];
  if (ws.branch) parts.push(ws.branch);
  if (ws.mode === "branch" && ws.mergeStatus !== "none") parts.push(ws.mergeStatus);
  if (ws.reclaimStatus !== "active") parts.push(ws.reclaimStatus);
  return parts.join(" · ");
}

const CHAT_BOTTOM_THRESHOLD = 8;

interface ChatStreamTrack {
  pinnedTop: number;
  scrollHeight: number;
  clientHeight: number;
  ignoreNextPinScroll: boolean;
}

const chatStreamTracks = new WeakMap<Element, ChatStreamTrack>();

/** Return true when the chat stream has no overflow or is within threshold of the bottom. */
export function isChatStreamNearBottom(stream: Element, threshold = CHAT_BOTTOM_THRESHOLD): boolean {
  const maxScroll = Math.max(0, stream.scrollHeight - stream.clientHeight);
  if (maxScroll <= 2) return true;
  return stream.scrollTop + stream.clientHeight >= stream.scrollHeight - threshold;
}

/** Scroll a chat stream container to the bottom and record tracking metadata for resize/scroll reconciliation. */
export function pinChatStreamToBottom(stream: HTMLElement, chat: D7State["chat"]): void {
  const prevTop = stream.scrollTop;
  const scrollHeight = stream.scrollHeight;
  const clientHeight = stream.clientHeight;
  stream.scrollTop = scrollHeight;
  const nextTop = stream.scrollTop;
  chat._followBottom = true;
  chatStreamTracks.set(stream, {
    pinnedTop: nextTop,
    scrollHeight,
    clientHeight,
    ignoreNextPinScroll: Math.abs(nextTop - prevTop) > 1,
  });
}

/** Update sticky-bottom follow state on scroll events while ignoring our own programmatic scroll-to-bottom event. */
export function syncChatStreamScrollOnEvent(stream: HTMLElement, chat: D7State["chat"]): void {
  const track = chatStreamTracks.get(stream);
  if (track?.ignoreNextPinScroll && Math.abs(stream.scrollTop - track.pinnedTop) <= 2 && chat._followBottom !== false) {
    track.ignoreNextPinScroll = false;
    return;
  }
  chat._followBottom = isChatStreamNearBottom(stream);
  chatStreamTracks.set(stream, {
    pinnedTop: stream.scrollTop,
    scrollHeight: stream.scrollHeight,
    clientHeight: stream.clientHeight,
    ignoreNextPinScroll: false,
  });
}

/** Re-align a pinned chat stream to the bottom when layout height changes, unless the user already scrolled up. */
export function alignChatStreamAfterResize(stream: HTMLElement, chat: D7State["chat"]): void {
  if (chat._followBottom === false) return;
  const track = chatStreamTracks.get(stream);
  if (track) {
    const prevMaxScroll = Math.max(0, track.scrollHeight - track.clientHeight);
    const userMovedUp =
      !isChatStreamNearBottom(stream) &&
      prevMaxScroll > 2 &&
      stream.scrollTop < prevMaxScroll - CHAT_BOTTOM_THRESHOLD &&
      stream.scrollTop < track.pinnedTop - 2;
    if (userMovedUp) {
      chat._followBottom = false;
      chatStreamTracks.set(stream, {
        pinnedTop: stream.scrollTop,
        scrollHeight: stream.scrollHeight,
        clientHeight: stream.clientHeight,
        ignoreNextPinScroll: false,
      });
      return;
    }
  }
  pinChatStreamToBottom(stream, chat);
}
