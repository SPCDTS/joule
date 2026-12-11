import { readApi } from "./api";
import { $, el, svgEl } from "./dom";
import { G, type ToolCapabilitySpec, type ToolDomainId, type ToolPolicyConfig, type ToolPolicySnapshot } from "./types";
import { accessRun, fail, show, time } from "./utils";

const STRICT_EXTERNAL_CAPS = ["send_message", "qq_read", "web_page", "external_action"] as const;
const DOMAIN_LIST: readonly ToolDomainId[] = ["owner", "autonomous", "external"];

type PolicyUiState = {
  snapshot: ToolPolicySnapshot | null;
  draft: ToolPolicyConfig | null;
  query: string;
  category: string;
  saving: boolean;
  bound: boolean;
  groupsWrap: HTMLElement | null;
};

const policyState: PolicyUiState = {
  snapshot: null,
  draft: null,
  query: "",
  category: "all",
  saving: false,
  bound: false,
  groupsWrap: null,
};

function lockSvg(): SVGSVGElement {
  return svgEl("svg", { viewBox: "0 0 16 16", "aria-hidden": "true", class: "policy-lock-ico" }, [
    svgEl("rect", { x: 3, y: 7, width: 10, height: 7, rx: 2 }),
    svgEl("path", { d: "M5 7V5a3 3 0 0 1 6 0v2" }),
  ]);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every(item => set.has(item));
}

function changedCount(saved: ToolPolicyConfig, draft: ToolPolicyConfig, catalog: readonly ToolCapabilitySpec[]): number {
  let n = 0;
  for (const cap of catalog) {
    if (!cap.autonomousLocked && saved.autonomous.includes(cap.id) !== draft.autonomous.includes(cap.id)) n++;
    if (!cap.externalLocked && saved.external.includes(cap.id) !== draft.external.includes(cap.id)) n++;
  }
  return n;
}

function isEnabledIn(policy: ToolPolicyConfig, domain: ToolDomainId, cap: ToolCapabilitySpec): boolean {
  if (domain === "owner") return true;
  if (domain === "autonomous") return !cap.autonomousLocked && policy.autonomous.includes(cap.id);
  return !cap.externalLocked && policy.external.includes(cap.id);
}

function setEnabledIn(policy: ToolPolicyConfig, domain: "autonomous" | "external", cap: ToolCapabilitySpec, next: boolean) {
  if ((domain === "autonomous" && cap.autonomousLocked) || (domain === "external" && cap.externalLocked)) return;
  const list = policy[domain];
  const has = list.includes(cap.id);
  if (next && !has) list.push(cap.id);
  else if (!next && has) policy[domain] = list.filter(id => id !== cap.id);
}

function matchesSearch(cap: ToolCapabilitySpec, query: string): boolean {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return cap.label.toLowerCase().includes(q)
    || cap.description.toLowerCase().includes(q)
    || cap.id.toLowerCase().includes(q)
    || cap.tools.some(t => t.toLowerCase().includes(q));
}

function presetButton(label: string, tone: "default" | "strict", active: boolean, onClick: () => void): HTMLButtonElement {
  return el("button", {
    type: "button",
    "data-preset": tone,
    className: "btn compact policy-preset-btn" + (active ? " is-active" : "") + (tone === "strict" ? " is-strict" : ""),
    text: label,
    onclick: onClick,
  });
}

function renderSwitchCell(cap: ToolCapabilitySpec, domain: ToolDomainId, domainLabel: string, saved: ToolPolicyConfig, draft: ToolPolicyConfig): HTMLElement {
  const locked = domain === "owner" || (domain === "autonomous" ? !!cap.autonomousLocked : !!cap.externalLocked);
  const checked = isEnabledIn(draft, domain, cap);
  const dirty = !locked && isEnabledIn(saved, domain, cap) !== checked;
  const cell = el("div", { className: "policy-cell" + (dirty ? " is-dirty" : "") });
  cell.append(el("span", { className: "policy-mobile-domain muted small", text: domainLabel }));
  if (locked) {
    const lockBtn = el("button", {
      type: "button",
      className: "policy-lock-pill" + (domain === "owner" ? " is-owner-on" : ""),
      disabled: true,
      "aria-disabled": "true",
      ...(cap.lockReason ? { title: cap.lockReason } : domain === "owner" ? { title: "主人直连始终拥有全部能力" } : {}),
    });
    lockBtn.append(lockSvg(), el("span", { text: domain === "owner" ? "始终启用" : "已锁定" }));
    cell.append(lockBtn);
    return cell;
  }
  const sw = el("button", {
    type: "button",
    role: "switch",
    "data-domain": domain,
    className: "policy-switch" + (checked ? " is-on" : "") + (dirty ? " is-dirty" : ""),
    "aria-checked": String(checked),
    "aria-label": `${domainLabel} · ${cap.label}`,
    ...(cap.externalNote && domain === "external" ? { title: cap.externalNote } : {}),
    onclick: () => {
      if (!policyState.draft) return;
      setEnabledIn(policyState.draft, domain, cap, !isEnabledIn(policyState.draft, domain, cap));
      renderPolicyView();
    },
  });
  const thumb = el("span", { className: "policy-switch-thumb" });
  sw.append(thumb);
  cell.append(sw);
  return cell;
}

function captureFocusSelector(root: HTMLElement): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  if (active.id) return `#${CSS.escape(active.id)}`;
  const dom = active.dataset.domain, cap = active.closest<HTMLElement>("[data-cap-id]")?.dataset.capId;
  if (dom && cap) return `.policy-row[data-cap-id="${CSS.escape(cap)}"] .policy-switch[data-domain="${CSS.escape(dom)}"]`;
  if (active.dataset.cat) return `.policy-cat-chip[data-cat="${CSS.escape(active.dataset.cat)}"]`;
  if (active.dataset.preset) return `.policy-preset-btn[data-preset="${CSS.escape(active.dataset.preset)}"]`;
  return null;
}

function renderPolicyView() {
  const root = $("policy-root");
  const focusSel = captureFocusSelector(root);
  const snap = policyState.snapshot, draft = policyState.draft;
  if (!snap || !draft) {
    root.replaceChildren(el("div", { className: "card empty-state", text: "正在载入执行域与工具策略…" }));
    return;
  }

  const total = snap.catalog.length;
  const dirty = changedCount(snap.value, draft, snap.catalog);
  const isDefaultPreset = sameSet(draft.autonomous, snap.defaults.autonomous) && sameSet(draft.external, snap.defaults.external);
  const isStrictExternal = sameSet(draft.external, STRICT_EXTERNAL_CAPS);

  // 1. Domain summary cards
  const domainGrid = el("div", { className: "policy-domain-grid" });
  for (const d of snap.domains) {
    const enabledCount = snap.catalog.filter(c => isEnabledIn(draft, d.id, c)).length;
    const pct = total ? Math.round((enabledCount / total) * 100) : 0;
    const card = el("article", { className: `card policy-domain-card is-${d.id}` });
    const head = el("div", { className: "policy-domain-head" }, [
      el("div", { className: "policy-domain-title-row" }, [
        el("h2", { className: "h2", text: d.label }),
        el("span", { className: `pill ${d.id === "owner" ? "ok" : d.id === "autonomous" ? "warn" : "neu"} policy-domain-badge`, text: d.badge }),
      ]),
      el("div", { className: "policy-domain-count mono" }, [
        el("strong", { text: String(enabledCount) }),
        el("span", { className: "muted", text: ` / ${total}` }),
      ]),
    ]);
    const bar = el("div", { className: "policy-meter" }, [
      el("span", { className: "policy-meter-fill", style: `width:${pct}%` }),
    ]);
    card.append(
      head,
      bar,
      el("p", { className: "policy-domain-desc small", text: d.summary }),
      el("div", { className: "policy-domain-iso muted small", text: d.isolation }),
    );
    domainGrid.append(card);
  }

  // 2. Filter & preset toolbar
  const toolbar = el("section", { className: "card policy-toolbar" });
  const topRow = el("div", { className: "policy-toolbar-top" });
  const searchWrap = el("div", { className: "policy-search-wrap" });
  const searchInput = el("input", {
    id: "policy-search",
    type: "search",
    value: policyState.query,
    placeholder: "搜索能力名称、说明或工具 ID（如 subagent、bash、mind_recall）…",
    oninput: e => {
      policyState.query = (e.currentTarget as HTMLInputElement).value;
      renderPolicyGroups();
    },
  });
  searchWrap.append(searchInput);

  const presets = el("div", { className: "policy-presets" }, [
    presetButton("推荐默认", "default", isDefaultPreset, () => {
      policyState.draft = structuredClone(snap.defaults);
      renderPolicyView();
      show("已载入推荐默认配置（未保存）", "info");
    }),
    presetButton("外部最严只读", "strict", isStrictExternal, () => {
      if (!policyState.draft) return;
      policyState.draft.external = [...STRICT_EXTERNAL_CAPS];
      renderPolicyView();
      show("已将外部通道收敛为纯对话与只读模式（未保存）", "info");
    }),
    el("button", {
      type: "button",
      className: "btn compact",
      text: "刷新",
      onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, () => loadToolPolicy()),
    }),
  ]);
  topRow.append(searchWrap, presets);

  const catCounts = new Map<string, number>();
  for (const cap of snap.catalog) catCounts.set(cap.category, (catCounts.get(cap.category) ?? 0) + 1);
  const catBar = el("div", { id: "policy-cats", className: "policy-cat-bar" });
  const makeCatChip = (id: string, label: string, count: number) => el("button", {
    type: "button",
    "data-cat": id,
    className: "btn compact policy-cat-chip" + (policyState.category === id ? " is-active" : ""),
    onclick: () => {
      policyState.category = id;
      renderPolicyView();
    },
  }, [el("span", { text: label }), el("span", { className: "policy-cat-num mono", text: String(count) })]);
  catBar.append(makeCatChip("all", "全部能力", snap.catalog.length));
  for (const cat of snap.categories) catBar.append(makeCatChip(cat.id, cat.label, catCounts.get(cat.id) ?? 0));

  const metaLine = el("div", { className: "policy-meta-row muted small" }, [
    el("span", { className: "mono", text: "修订 " + snap.revision.slice(0, 8) }),
    el("span", { text: snap.updatedAt ? `最近保存 ${time(snap.updatedAt)}` : "当前使用系统默认策略" }),
  ]);
  toolbar.append(topRow, catBar, metaLine);

  // 3. Groups container (updated incrementally on search input without losing focus)
  const groupsWrap = el("div", { className: "policy-groups" });
  policyState.groupsWrap = groupsWrap;

  // 4. Sticky save dock
  const saveDock = el("div", {
    id: "policy-save-dock",
    className: "policy-save-dock" + (dirty > 0 ? " is-visible" : ""),
    hidden: dirty === 0,
  }, [
    el("div", { className: "policy-save-info" }, [
      el("span", { className: "pill warn", text: `${dirty} 项待保存` }),
      el("span", { className: "small muted", text: "修改即时作用于后续工具调用、子任务与上下文提示词。" }),
    ]),
    el("div", { className: "policy-save-actions" }, [
      el("button", {
        type: "button",
        id: "policy-revert",
        className: "btn",
        text: "撤销更改",
        disabled: policyState.saving,
        onclick: () => {
          policyState.draft = structuredClone(snap.value);
          renderPolicyView();
        },
      }),
      el("button", {
        type: "button",
        id: "policy-save",
        className: "btn primary",
        text: policyState.saving ? "保存中…" : "保存权限策略",
        disabled: policyState.saving || dirty === 0,
        onclick: () => void saveToolPolicy().catch(fail),
      }),
    ]),
  ]);

  root.replaceChildren(domainGrid, toolbar, groupsWrap, saveDock);
  renderPolicyGroups();
  if (focusSel) {
    const target = root.querySelector<HTMLElement>(focusSel);
    target?.focus({ preventScroll: true });
  }
}

function renderPolicyGroups() {
  const snap = policyState.snapshot, draft = policyState.draft, wrap = policyState.groupsWrap;
  if (!snap || !draft || !wrap) return;
  const domainMeta = new Map(snap.domains.map(d => [d.id, d]));
  const nodes: HTMLElement[] = [];

  for (const cat of snap.categories) {
    if (policyState.category !== "all" && policyState.category !== cat.id) continue;
    const caps = snap.catalog.filter(c => c.category === cat.id && matchesSearch(c, policyState.query));
    if (!caps.length) continue;

    const section = el("section", { className: "card policy-group" });
    section.append(
      el("div", { className: "section-head policy-group-head" }, [
        el("div", { className: "policy-group-title" }, [
          el("h3", { className: "sub-h3", text: cat.label }),
          el("span", { className: "muted small", text: cat.description }),
        ]),
        el("span", { className: "pill neu mono", text: `${caps.length} 项` }),
      ]),
      el("div", { className: "policy-col-head" }, [
        el("span", { text: "能力项与底层工具" }),
        ...DOMAIN_LIST.map(id => el("span", { className: "policy-col-domain", text: domainMeta.get(id)?.label ?? id })),
      ]),
    );

    const list = el("div", { className: "policy-rows" });
    for (const cap of caps) {
      const rowDirty = (!cap.autonomousLocked && snap.value.autonomous.includes(cap.id) !== draft.autonomous.includes(cap.id))
        || (!cap.externalLocked && snap.value.external.includes(cap.id) !== draft.external.includes(cap.id));
      const row = el("div", { className: "policy-row" + (rowDirty ? " is-dirty" : ""), "data-cap-id": cap.id });

      const titleLine = el("div", { className: "policy-cap-title" }, [
        el("strong", { text: cap.label }),
      ]);
      if (cap.externalIsolated) titleLine.append(el("span", { className: "policy-tag iso", text: "ext:<scope> 隔离", ...(cap.externalNote ? { title: cap.externalNote } : {}) }));
      if (cap.tier2InAutonomous) titleLine.append(el("span", { className: "policy-tag warn", text: "自主 Tier 2 审批" }));
      if (cap.codemode) titleLine.append(el("span", { className: "policy-tag mono", text: "Code Mode" }));

      const toolChips = el("div", { className: "policy-tools-row" }, cap.tools.map(t => el("code", { className: "policy-tool-chip", text: t })));
      const info = el("div", { className: "policy-cap-info" }, [
        titleLine,
        el("p", { className: "muted small policy-cap-desc", text: cap.description }),
        toolChips,
      ]);
      if (cap.externalNote && isEnabledIn(draft, "external", cap)) {
        info.append(el("div", { className: "policy-cap-note small", text: "外部隔离：" + cap.externalNote }));
      } else if (cap.lockReason && (cap.externalLocked || cap.autonomousLocked)) {
        info.append(el("div", { className: "policy-cap-lock small muted", text: cap.lockReason }));
      }

      row.append(
        info,
        ...DOMAIN_LIST.map(id => renderSwitchCell(cap, id, domainMeta.get(id)?.label ?? id, snap.value, draft)),
      );
      list.append(row);
    }
    section.append(list);
    nodes.push(section);
  }

  if (!nodes.length) {
    wrap.replaceChildren(el("div", { className: "card policy-empty muted", text: "没有匹配该筛选条件的能力项，可清空搜索词重试。" }));
    return;
  }
  wrap.replaceChildren(...nodes);
}

async function saveToolPolicy() {
  const snap = policyState.snapshot, draft = policyState.draft;
  if (!snap || !draft || policyState.saving) return;
  policyState.saving = true;
  renderPolicyView();
  try {
    const res = await readApi(G.anyRec, "PUT", "/admin/tool-policy", {
      value: draft,
      expected: snap.revision,
    });
    if (G.toolPolicy(res.current)) {
      policyState.snapshot = res.current;
      policyState.draft = structuredClone(res.current.value);
      show("执行域与工具策略已保存并生效", "info");
    } else {
      await loadToolPolicy();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("409") || msg.includes("conflict")) {
      show("远端策略已被其他会话更新，正在刷新最新版本…", "error");
      await loadToolPolicy();
      return;
    }
    throw err;
  } finally {
    policyState.saving = false;
    renderPolicyView();
  }
}

export async function loadToolPolicy(): Promise<void> {
  if (!policyState.snapshot) renderPolicyView();
  const snap = await readApi(G.toolPolicy, "GET", "/admin/tool-policy");
  policyState.snapshot = snap;
  policyState.draft = structuredClone(snap.value);
  renderPolicyView();
}

export function initToolPolicy() {
  if (policyState.bound) return;
  policyState.bound = true;
  document.addEventListener("joule-logout", () => {
    policyState.snapshot = null;
    policyState.draft = null;
    policyState.query = "";
    policyState.category = "all";
  });
}
