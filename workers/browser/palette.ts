import { syncFilterBadges } from "./disclosure";
import { el } from "./dom";
import { runtimeHooks, state } from "./state";
import { threadLabel } from "./utils";

type PaletteCmd = {
  group: string;
  title: string;
  hint: string;
  run(): void;
};

const GROUP_ORDER = ["子页", "跳转", "设置", "筛选", "操作", "对话", "问 Joule"] as const;
const GROUP_RANK = new Map<string, number>(GROUP_ORDER.map((g, i) => [g, i]));

let bound = false;
let prevFocus: HTMLElement | null = null;
let commandMovedFocus = false;
let commands: PaletteCmd[] = [];
let visibleCmds: PaletteCmd[] = [];
let optionEls: HTMLElement[] = [];
let activeIdx = 0;

function isNodeVisible(node: Element): boolean {
  const fn = (node as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
  if (typeof fn === "function") return fn.call(node);
  return !(node as HTMLElement).hidden;
}

function whenVisible(node: Element, cb: () => void, framesLeft = 30): void {
  if (isNodeVisible(node)) {
    cb();
    return;
  }
  if (framesLeft <= 0) return;
  requestAnimationFrame(() => whenVisible(node, cb, framesLeft - 1));
}

function where(node: Element): { view: string; subtab?: string; hint: string } {
  const manage = node.closest<HTMLElement>("[data-management]");
  if (manage) {
    const view = manage.dataset.management || "";
    const panel = node.closest("ui-tabs-panel");
    const subtab = panel?.getAttribute("value") || undefined;
    const h1 = manage.querySelector("h1")?.textContent?.trim() || "";
    let tabText = "";
    if (subtab) {
      const tab = manage.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`);
      tabText = tab?.textContent?.trim() || "";
    }
    return { view, subtab, hint: tabText ? `${h1} › ${tabText}` : h1 };
  }
  if (node.closest("#view-requests")) return { view: "usage", hint: "用量与请求" };
  if (node.closest("#view-chat")) return { view: "chat", hint: "与 Joule 对话" };
  return { view: "", hint: "" };
}

function goTo(node: Element): void {
  const loc = where(node);
  if (loc.view) runtimeHooks.consoleView?.(loc.view, loc.subtab);
}

function directLabelText(label: HTMLLabelElement): string {
  let out = "";
  for (const child of label.childNodes) {
    if (child.nodeType === 3) out += child.textContent || "";
  }
  return out.trim();
}

function buildCommands(): PaletteCmd[] {
  const list: PaletteCmd[] = [];

  for (const page of document.querySelectorAll<HTMLElement>("[data-management]")) {
    const view = page.dataset.management || "";
    const h1 = page.querySelector("h1")?.textContent?.trim() || "";
    for (const tab of page.querySelectorAll("ui-tabs-tab[value]")) {
      const value = tab.getAttribute("value") || "";
      const title = tab.textContent?.trim() || "";
      if (!view || !value || !title) continue;
      list.push({
        group: "子页",
        title,
        hint: h1,
        run: () => runtimeHooks.consoleView?.(view, value),
      });
    }
  }

  for (const btn of document.querySelectorAll<HTMLElement>(".nav-btn[data-view]")) {
    const view = btn.dataset.view || "";
    const title = (btn.querySelector(".nav-label")?.textContent || btn.textContent || "").trim();
    if (!view || !title) continue;
    list.push({
      group: "跳转",
      title,
      hint: "主视图",
      run: () => runtimeHooks.consoleView?.(view),
    });
  }

  const manageRoot = document.getElementById("view-manage");
  if (manageRoot) {
    for (const label of manageRoot.querySelectorAll<HTMLLabelElement>("label[for]")) {
      const targetId = label.getAttribute("for");
      if (!targetId) continue;
      const ctrl = document.getElementById(targetId);
      if (!ctrl || !manageRoot.contains(ctrl)) continue;
      if (ctrl.closest(".filter-panel")) continue;
      const title = label.textContent?.trim() || "";
      if (!title) continue;
      const loc = where(ctrl);
      list.push({
        group: "设置",
        title,
        hint: loc.hint,
        run: () => {
          goTo(ctrl);
          let p: HTMLElement | null = ctrl.parentElement;
          while (p) {
            if (p.localName === "details") (p as HTMLDetailsElement).open = true;
            p = p.parentElement;
          }
          whenVisible(ctrl, () => {
            ctrl.scrollIntoView({ block: "center" });
            ctrl.focus();
            ctrl.classList.remove("fx-flash");
            void ctrl.offsetWidth;
            ctrl.classList.add("fx-flash");
            setTimeout(() => ctrl.classList.remove("fx-flash"), 1200);
          });
        },
      });
    }
  }

  for (const select of document.querySelectorAll<HTMLSelectElement>(".filter-panel select")) {
    if (select.options.length > 30) continue;
    const label = select.closest("label");
    const field = label ? directLabelText(label) : (select.getAttribute("aria-label") || "").trim();
    if (!field) continue;
    const loc = where(select);
    for (const opt of select.options) {
      const text = opt.textContent?.trim() || "";
      if (!text) continue;
      const value = opt.value;
      list.push({
        group: "筛选",
        title: `${field}：${text}`,
        hint: loc.hint,
        run: () => {
          goTo(select);
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
          syncFilterBadges();
        },
      });
    }
  }

  for (const node of document.querySelectorAll<HTMLElement>("[data-cmd]")) {
    const title = node.dataset.cmd?.trim() || "";
    if (!title) continue;
    const loc = where(node);
    list.push({
      group: "操作",
      title,
      hint: loc.hint || "快捷操作",
      run: () => {
        goTo(node);
        whenVisible(node, () => node.click());
      },
    });
  }

  const builtins: Array<[string, string]> = [
    ["切换明暗主题", "admin-theme-toggle"],
    ["快捷键说明", "shortcuts-btn"],
    ["登出", "logout"],
  ];
  for (const [title, id] of builtins) {
    const node = document.getElementById(id);
    if (!node) continue;
    list.push({
      group: "操作",
      title,
      hint: "全局",
      run: () => node.click(),
    });
  }

  for (const t of state.overview?.threads ?? []) {
    const key = t.key;
    const title = t.name || threadLabel(key);
    list.push({
      group: "对话",
      title,
      hint: "与 Joule 对话",
      run: () => {
        runtimeHooks.consoleView?.("chat");
        runtimeHooks.chooseChat?.(key);
      },
    });
  }

  return list;
}

function isSubsequence(text: string, token: string): boolean {
  let ti = 0;
  for (let i = 0; i < text.length && ti < token.length; i++) {
    if (text[i] === token[ti]) ti++;
  }
  return ti === token.length;
}

function scoreCommand(cmd: PaletteCmd, tokens: string[]): number {
  const titleLower = cmd.title.toLowerCase();
  const hintLower = cmd.hint.toLowerCase();
  let total = 0;
  for (const tok of tokens) {
    const tIdx = titleLower.indexOf(tok);
    if (tIdx >= 0) {
      total += 100 - tIdx;
      continue;
    }
    const hIdx = hintLower.indexOf(tok);
    if (hIdx >= 0) {
      total += 40 - hIdx;
      continue;
    }
    if (isSubsequence(titleLower, tok)) {
      total += 20;
      continue;
    }
    return -1;
  }
  return total;
}

function setActive(index: number): void {
  if (!optionEls.length) {
    activeIdx = 0;
    document.getElementById("palette-input")?.removeAttribute("aria-activedescendant");
    return;
  }
  activeIdx = ((index % optionEls.length) + optionEls.length) % optionEls.length;
  for (let i = 0; i < optionEls.length; i++) {
    optionEls[i]!.setAttribute("aria-selected", i === activeIdx ? "true" : "false");
  }
  const activeEl = optionEls[activeIdx]!;
  document.getElementById("palette-input")?.setAttribute("aria-activedescendant", activeEl.id);
  activeEl.scrollIntoView({ block: "nearest" });
}

function runCommand(cmd: PaletteCmd): void {
  const dialog = document.getElementById("palette") as HTMLDialogElement | null;
  commandMovedFocus = true;
  dialog?.close();
  cmd.run();
}

function render(): void {
  const input = document.getElementById("palette-input") as HTMLInputElement | null;
  const listEl = document.getElementById("palette-list");
  const countEl = document.getElementById("palette-count");
  if (!input || !listEl || !countEl) return;

  const q = input.value.trim();
  const tokens = q ? q.toLowerCase().split(/\s+/).filter(Boolean) : [];
  let matched: PaletteCmd[] = [];

  if (!tokens.length) {
    matched = commands
      .filter(c => c.group === "子页" || c.group === "跳转" || c.group === "操作")
      .sort((a, b) => (GROUP_RANK.get(a.group) ?? 99) - (GROUP_RANK.get(b.group) ?? 99))
      .slice(0, 40);
  } else {
    const scored: Array<{ cmd: PaletteCmd; score: number }> = [];
    for (const cmd of commands) {
      const s = scoreCommand(cmd, tokens);
      if (s >= 0) scored.push({ cmd, score: s });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (GROUP_RANK.get(a.cmd.group) ?? 99) - (GROUP_RANK.get(b.cmd.group) ?? 99);
    });
    matched = scored.slice(0, 60).map(x => x.cmd);
  }

  const askFallback: PaletteCmd | null = q
    ? {
        group: "问 Joule",
        title: `问 Joule：${q}`,
        hint: "填入主会话输入框",
        run: () => {
          runtimeHooks.consoleView?.("chat");
          void Promise.resolve(runtimeHooks.chooseChat?.("owner")).then(() => {
            const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement | null;
            if (chatInput) {
              whenVisible(chatInput, () => {
                chatInput.value = q;
                chatInput.dispatchEvent(new Event("input", { bubbles: true }));
                chatInput.focus();
              });
            }
          });
        },
      }
    : null;

  const noRegularMatches = Boolean(q) && matched.length === 0;
  visibleCmds = askFallback ? [...matched, askFallback] : matched;
  optionEls = [];

  const nodes: HTMLElement[] = [];
  let lastGroup = "";
  let optIdx = 0;

  for (const cmd of visibleCmds) {
    if (noRegularMatches && cmd === askFallback) {
      nodes.push(el("div", { className: "palette-empty muted small", role: "presentation", text: "没有匹配，回车问 Joule" }));
    }
    if (cmd.group !== lastGroup) {
      lastGroup = cmd.group;
      nodes.push(el("div", { className: "palette-group", role: "presentation", text: cmd.group }));
    }
    const idx = optIdx++;
    const item = el("div", {
      className: "palette-item",
      role: "option",
      id: `palette-opt-${idx}`,
      "aria-selected": "false",
      onclick: () => runCommand(cmd),
    }, [
      el("span", { className: "palette-title", text: cmd.title }),
      el("span", { className: "palette-hint", text: cmd.hint }),
      el("kbd", { text: cmd.group }),
    ]);
    item.addEventListener("mousemove", () => {
      if (activeIdx !== idx) setActive(idx);
    });
    optionEls.push(item);
    nodes.push(item);
  }

  listEl.replaceChildren(...nodes);
  countEl.textContent = `${visibleCmds.length} 项`;
  setActive(0);
}

function bindEvents(): void {
  if (bound) return;
  bound = true;
  const dialog = document.getElementById("palette") as HTMLDialogElement | null;
  const input = document.getElementById("palette-input") as HTMLInputElement | null;
  if (!dialog || !input) return;

  input.addEventListener("input", render);
  input.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(activeIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(activeIdx - 1);
    } else if (e.key === "Enter") {
      const cmd = visibleCmds[activeIdx];
      if (!cmd) return;
      e.preventDefault();
      runCommand(cmd);
    }
  });
  dialog.addEventListener("click", e => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    if (!commandMovedFocus && prevFocus?.isConnected) prevFocus.focus();
  });
}

export function openPalette(): void {
  const dialog = document.getElementById("palette") as HTMLDialogElement | null;
  const input = document.getElementById("palette-input") as HTMLInputElement | null;
  if (!dialog || !input) return;
  bindEvents();
  prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  commandMovedFocus = false;
  commands = buildCommands();
  input.value = "";
  activeIdx = 0;
  render();
  if (!dialog.open) dialog.showModal();
  input.focus();
}
