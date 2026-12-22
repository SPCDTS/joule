import type { D7State, MemoryItemView } from "../d7-state";
import { formatValidityInput, parseValidityTimeMs } from "../types";
import {
  PAGE_SIZE,
  emptyPlateHTML,
  escapeHtml,
  formatSubagentWorkspaceTag,
  fsHeroMetricHTML,
  hwMeterHTML,
  pagerHTML,
  setHtml,
  specGridHTML,
  stageHeaderHTML,
  stageJouleFootHTML,
  subtabsHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";

const VIS_LABEL: Record<string, string> = {
  owner_private: "仅主人",
  shared_with_person: "共享联系人",
  public_self: "公开自我",
};

const STATUS_LABEL: Record<string, string> = {
  active: "活跃",
  done: "完成",
  forgotten: "遗忘",
};

const FORGOTTEN_REASON_LABEL: Record<string, string> = {
  manual: "手动遗忘 · 禁重抽",
  superseded: "演进替代",
  merged: "语义合并",
  duplicate: "去重归档",
  expired: "已过期归档",
};

const SELF_PERSONA_BUDGET = 3200;
const OWNER_SUMMARY_BUDGET = 2500;
const MEMORY_TEXT_BUDGET = 2000;
const MEMORY_SUBJECT_BUDGET = 60;

function formatValidityLabel(m: Pick<MemoryItemView, "validFrom" | "validUntil">): string {
  const fromStr = formatValidityInput(m.validFrom, "from");
  const untilStr = formatValidityInput(m.validUntil, "until");
  if (fromStr && untilStr) return `有效 ${fromStr}~${untilStr}`;
  if (untilStr) return `有效至 ${untilStr}`;
  if (fromStr) return `生效自 ${fromStr}`;
  return "";
}

function isExpiredItem(m: Pick<MemoryItemView, "status" | "validUntil">): boolean {
  return m.status === "active" && m.validUntil != null && m.validUntil <= Date.now();
}

const NEW_SKILL_TEMPLATE = `---
name: new-skill
description: 自定义技能说明
---

# new-skill

描述触发条件与执行约束。
`;

let memSearchTimer: ReturnType<typeof setTimeout> | null = null;

function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseBytesLabel(label: string | undefined): number {
  if (!label) return 0;
  const matched = /^([\d.]+)\s*(B|KB|MB)$/i.exec(label.trim());
  if (!matched) return 0;
  const val = Number(matched[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = matched[2]!.toUpperCase();
  return unit === "MB" ? val * 1024 * 1024 : unit === "KB" ? val * 1024 : val;
}

function formatBudgetHint(len: number, max: number, note?: string): string {
  const over = len > max;
  const color = over ? "color:var(--amber)" : "";
  const extra = over ? " · 超出投影上限将截断" : note ? ` · ${note}` : "";
  return `<span class="mono muted" style="font-size:10px;${color}">${len}/${max} 字${escapeHtml(extra)}</span>`;
}

function formatBeijingClock(shiftedMs: number): string {
  const d = new Date(shiftedMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function computePresetDue(preset: string): string {
  const bjNowMs = Date.now() + 8 * 3600_000;
  const bjNow = new Date(bjNowMs);
  if (preset === "3h") {
    return formatBeijingClock(bjNowMs + 3 * 3600_000);
  }
  if (preset === "tomorrow9") {
    const target = new Date(bjNowMs);
    target.setUTCDate(target.getUTCDate() + 1);
    target.setUTCHours(9, 0, 0, 0);
    return formatBeijingClock(target.getTime());
  }
  const dow = bjNow.getUTCDay();
  let daysAhead = (5 - dow + 7) % 7;
  if (daysAhead === 0 && bjNow.getUTCHours() >= 18) daysAhead = 7;
  const target = new Date(bjNowMs);
  target.setUTCDate(target.getUTCDate() + daysAhead);
  target.setUTCHours(18, 0, 0, 0);
  return formatBeijingClock(target.getTime());
}

function formatCommitmentTTL(dueAtStr: string, status: string): {
  label: string;
  tone: "amber" | "err" | "accent" | "";
  overdue: boolean;
  ratio: number;
} {
  if (status === "done") return { label: "已履约", tone: "accent", overdue: false, ratio: 1 };
  if (status === "cancelled") return { label: "已取消", tone: "", overdue: false, ratio: 0 };
  const parsed = /^(?:(\d{4})-)?(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(dueAtStr.trim());
  if (!parsed) return { label: "未设截止", tone: "", overdue: false, ratio: 0.2 };
  const bjNowMs = Date.now() + 8 * 3600_000;
  const bjNow = new Date(bjNowMs);
  const year = parsed[1] ? Number(parsed[1]) : bjNow.getUTCFullYear();
  const targetMs = Date.UTC(
    year,
    Number(parsed[2]) - 1,
    Number(parsed[3]),
    Number(parsed[4]),
    Number(parsed[5]),
    parsed[6] ? Number(parsed[6]) : 0,
  );
  const diffMs = targetMs - bjNowMs;
  if (diffMs <= 0) {
    const overMs = -diffMs;
    const overDays = Math.floor(overMs / 86400_000);
    const overHours = Math.floor((overMs % 86400_000) / 3600_000);
    const overMins = Math.max(1, Math.floor((overMs % 3600_000) / 60_000));
    const overLabel =
      overDays > 0
        ? `逾期 ${overDays}天${overHours}时`
        : overHours > 0
          ? `逾期 ${overHours}时${overMins}分`
          : `逾期 ${overMins}分`;
    return { label: overLabel, tone: "err", overdue: true, ratio: 1 };
  }
  const days = Math.floor(diffMs / 86400_000);
  const hours = Math.floor((diffMs % 86400_000) / 3600_000);
  const mins = Math.max(1, Math.floor((diffMs % 3600_000) / 60_000));
  const label =
    days > 0
      ? `剩余 ${days}天${hours}时`
      : hours > 0
        ? `剩余 ${hours}时${mins}分`
        : `剩余 ${mins}分`;
  const ratio = Math.max(0.14, Math.min(1, 1 - diffMs / (7 * 86400_000)));
  return {
    label,
    tone: diffMs <= 6 * 3600_000 ? "amber" : "accent",
    overdue: false,
    ratio,
  };
}

function parseSkillFrontmatter(md: string): { name: string; desc: string } {
  const match = /^---\r?\n([\s\S]*?)^---/m.exec(md);
  if (!match || match.index !== 0) return { name: "custom-skill", desc: "未声明 frontmatter" };
  const body = match[1] ?? "";
  const nameVal = /^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(body)?.[1]?.trim() || "custom-skill";
  const descVal = /^description:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(body)?.[1]?.trim() || "—";
  return { name: nameVal, desc: descVal };
}

function getDomainCount(state: D7State, domainId: string): number {
  const meta = state.memory.domains.find((d) => d.id === domainId);
  if (meta && (meta.count > 0 || state.memory.overview.counts.memories > 0)) return meta.count;
  return state.memory.items.filter((x) => x.domain === domainId && x.status === "active").length;
}

function getVisibilityCounts(state: D7State): { owner_private: number; shared_with_person: number; public_self: number } {
  const byVis = state.memory.overview.byVisibility;
  const sum = byVis.owner_private + byVis.shared_with_person + byVis.public_self;
  if (sum > 0 || state.memory.overview.counts.memories > 0) return byVis;
  const activeItems = state.memory.items.filter((m) => m.status === "active");
  return {
    owner_private: activeItems.filter((m) => m.visibility === "owner_private").length,
    shared_with_person: activeItems.filter((m) => m.visibility === "shared_with_person").length,
    public_self: activeItems.filter((m) => m.visibility === "public_self").length,
  };
}

function formatMemoryStatusBadge(m: Pick<MemoryItemView, "status" | "forgottenReason" | "validUntil">): string {
  if (m.status === "forgotten" && m.forgottenReason) {
    return FORGOTTEN_REASON_LABEL[m.forgottenReason] || STATUS_LABEL.forgotten!;
  }
  if (isExpiredItem(m)) return "已过期";
  return STATUS_LABEL[m.status] || m.status;
}

export function renderMemory(el: HTMLElement, state: D7State, ctx: ModCtx): ModuleCommandMutator {
  const mem = state.memory;
  const tab = mem.subtab;
  let bodyHTML = "";

  if (tab === "entries") {
    const totalMatching = Math.max(mem.total || 0, mem.items.length);
    const pages = Math.max(1, Math.ceil(totalMatching / PAGE_SIZE));
    if (mem.page > pages) mem.page = pages;
    const pageRows =
      mem.items.length > PAGE_SIZE ? mem.items.slice((mem.page - 1) * PAGE_SIZE, mem.page * PAGE_SIZE) : mem.items;
    const selectedEntry =
      pageRows.find((it) => it.id === mem.selectedEntryId) || pageRows[0] || null;
    if (selectedEntry && mem.selectedEntryId !== selectedEntry.id) {
      mem.selectedEntryId = selectedEntry.id;
    }

    const domainColorMap = new Map(mem.domains.map((d) => [d.id, d.color]));
    const domainNameMap = new Map(mem.domains.map((d) => [d.id, d.name]));
    const domCounts = mem.domains.map((d) => ({
      ...d,
      liveCount: getDomainCount(state, d.id),
    }));
    const domSum = domCounts.reduce((acc, d) => acc + d.liveCount, 0);
    const activeCount = mem.overview.counts.memories || domSum;
    const subjectName = selectedEntry?.subject
      ? mem.people.find((p) => p.id === selectedEntry.subject)?.name || selectedEntry.subject
      : "";
    const isUnverifiedShared = selectedEntry?.trust === "external_unverified";
    const sharedRuleLabel = isUnverifiedShared
      ? `owner 检索可见 · 被动投影屏蔽 · ${subjectName || "同源主体"} ✓`
      : `owner ✓ · auto ✓ · ${subjectName || "绑定联系人"} ✓`;

    const visTiers: [MemoryItemView["visibility"], string, string, string][] = [
      ["owner_private", "仅主人", "owner ✓ · auto ✓ · ext ✕", "is-err"],
      ["shared_with_person", "共享联系人", sharedRuleLabel, "is-warn"],
      ["public_self", "公开自我", "owner ✓ · auto ✓ · ext ✓", "is-on"],
    ];

    const segHTML = domCounts
      .map((d) => {
        const dim = mem.domainFilter && mem.domainFilter !== d.id ? "is-dim" : "";
        const weight = domSum > 0 ? Math.max(d.liveCount > 0 ? 1 : 0, d.liveCount) : 1;
        return `<button type="button" class="mem-spectrum-seg ${dim}" style="flex:${weight} 1 0;--dom-c:${d.color}" data-mdom="${d.id}" title="${escapeHtml(d.name)}: ${d.liveCount}"></button>`;
      })
      .join("");

    const pillsHTML = domCounts
      .map((d) => {
        const isOn = mem.domainFilter === d.id;
        const isDim = mem.domainFilter && !isOn;
        return `<button type="button" class="mem-dom-pill ${isOn ? "is-on" : ""} ${isDim ? "is-dim" : ""}" style="--dom-c:${d.color}" data-mdom="${d.id}">
          <span class="mem-dom-dot"></span>
          <span>${escapeHtml(d.name)}</span>
          <span class="muted">${d.liveCount}</span>
        </button>`;
      })
      .join("");

    const peopleOptionsHTML = (selectedId: string) =>
      `<option value="">— 未绑定联系人 —</option>` +
      mem.people
        .map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === selectedId ? "selected" : ""}>${escapeHtml(p.name)}${p.rel ? ` (${escapeHtml(p.rel)})` : ""}</option>`)
        .join("");

    bodyHTML = `
      <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
        <div class="fs-hero mem-hero-wrap">
          <div class="hw-slot-top" style="flex-wrap:wrap;gap:12px">
            <div class="fs-hero-metrics">
              ${fsHeroMetricHTML("活跃记忆", String(activeCount), `当前匹配 ${totalMatching} 条`, "accent")}
              ${fsHeroMetricHTML("当前视图", String(totalMatching), mem.domainFilter ? `${domainNameMap.get(mem.domainFilter) || mem.domainFilter}域` : "全 6 域")}
              ${fsHeroMetricHTML("联系人图谱", String(mem.people.length || mem.overview.counts.people), mem.overview.counts.inboxUnread > 0 ? `未读收件箱 ${mem.overview.counts.inboxUnread}` : "跨通道身份")}
            </div>
            <div class="mem-hero-controls">
              <input type="search" class="px-input" style="max-width:190px" id="mem-q" value="${escapeHtml(mem.query)}" placeholder="搜正文/主体/联系人…">
              <select class="px-select" id="mem-st">${([["active", "活跃"], ["all", "全部"], ["forgotten", "已遗忘/过期/替代"], ["done", "完成"]] as const).map(([v, l]) => `<option value="${v}" ${mem.statusFilter === v ? "selected" : ""}>${l}</option>`).join("")}</select>
              <select class="px-select" id="mem-vis">${([["", "全部可见性"], ["owner_private", "仅主人"], ["shared_with_person", "共享联系人"], ["public_self", "公开自我"]] as const).map(([v, l]) => `<option value="${v}" ${mem.visFilter === v ? "selected" : ""}>${l}</option>`).join("")}</select>
              <button type="button" class="px-btn sm accent" id="mem-consolidate">去重整理</button>
            </div>
          </div>
          <div class="mem-spectrum-bar" aria-label="6 域分布光谱">${segHTML}</div>
          <div class="mem-spectrum-pills">${pillsHTML}</div>
        </div>
        ${mem.memError ? `<div class="m-inline-detail" role="status" style="border-left-color:var(--danger);color:#ff9c87">${escapeHtml(mem.memError)}</div>` : ""}
        <div class="fs-split is-wide is-fill">
          <div class="fs-stream m-scroll-pane" data-scroll-key="mem-list">
            ${pageRows
              .map((m) => {
                const domColor = domainColorMap.get(m.domain) || "var(--accent)";
                const domName = domainNameMap.get(m.domain) || m.domain;
                const isSelected = selectedEntry?.id === m.id;
                const personLabel = m.subject ? mem.people.find((p) => p.id === m.subject)?.name || m.subject.slice(0, 8) : "";
                const validityLabel = formatValidityLabel(m);
                const expired = isExpiredItem(m);
                return `
              <div class="fs-card mem-card ${isSelected ? "is-on" : ""} ${m.status === "forgotten" || expired ? "is-forgotten" : ""}" style="--dom-c:${domColor}" data-mem-pick="${escapeHtml(m.id)}">
                <div class="fs-card-head">
                  <div class="m-row-main" style="gap:7px;flex-wrap:wrap">
                    <span class="mem-dom-dot" style="background:${domColor}"></span>
                    <span class="fs-card-title">${escapeHtml(domName)}</span>
                    ${m.subjectLabel ? `<span class="hw-sub-pill">${escapeHtml(m.subjectLabel)}</span>` : ""}
                    <span class="hw-sub-pill">${escapeHtml(VIS_LABEL[m.visibility] || m.visibility)}</span>
                    ${validityLabel ? `<span class="hw-sub-pill">${escapeHtml(validityLabel)}</span>` : ""}
                    <span class="px-badge ${m.status === "active" && !expired ? "ok" : ""}">${escapeHtml(formatMemoryStatusBadge(m))}</span>
                  </div>
                  <button type="button" class="px-btn sm" data-mem-tog="${escapeHtml(m.id)}">${m.status === "forgotten" ? "恢复" : expired ? "归档" : "遗忘"}</button>
                </div>
                <div class="mem-card-excerpt">${escapeHtml(m.text)}</div>
                <div class="mem-card-foot">
                  <span>来源 · ${escapeHtml(m.sourceThread || "owner")}</span>
                  <span>写入 · ${escapeHtml(m.author || "explicit")}</span>
                  ${personLabel ? `<span>联系人 · ${escapeHtml(personLabel)}</span>` : ""}
                  ${m.updatedAt ? `<span>更新 · ${escapeHtml(m.updatedAt)}</span>` : ""}
                </div>
              </div>`;
              })
              .join("") || emptyPlateHTML("MEM_EMPTY", "暂无匹配记忆", "调整过滤条件或展开右侧「+ 新建记忆」添加条目")}
            ${pagerHTML("mem-pg", mem.page, totalMatching, PAGE_SIZE)}
          </div>
          <div class="fs-stream m-scroll-pane" data-scroll-key="mem-inspector">
            <div class="fs-card">
              <div class="fs-card-head">
                <span class="fs-card-title">${selectedEntry ? `记忆阅读与编辑 · ${escapeHtml(selectedEntry.id.slice(0, 8))}` : "记忆检视器"}</span>
                ${
                  selectedEntry
                    ? `<div class="m-row-right">
                        <button type="button" class="px-btn sm" data-mem-tog="${escapeHtml(selectedEntry.id)}">${selectedEntry.status === "forgotten" ? "恢复" : isExpiredItem(selectedEntry) ? "归档" : "遗忘"}</button>
                        <button type="button" class="px-btn sm accent" id="mem-edit-save">保存修改</button>
                      </div>`
                    : ""
                }
              </div>
              ${
                selectedEntry
                  ? `<label class="mem-field-lbl">
                      <span class="hw-slot-top"><span>记忆正文</span>${formatBudgetHint(selectedEntry.text.length, MEMORY_TEXT_BUDGET, "投影预览前 360 字")}</span>
                      <textarea class="px-textarea mem-reader-ta" id="mem-edit-txt" maxlength="${MEMORY_TEXT_BUDGET}" placeholder="记忆正文…">${escapeHtml(selectedEntry.text)}</textarea>
                    </label>
                    <div class="hw-grid-2">
                      <label class="mem-field-lbl">所属领域
                        <select class="px-select" id="mem-edit-dom">${mem.domains.map((d) => `<option value="${escapeHtml(d.id)}" ${selectedEntry.domain === d.id ? "selected" : ""}>${escapeHtml(d.name)}</option>`).join("")}</select>
                      </label>
                      <label class="mem-field-lbl">归属主体（可选）
                        <input type="text" class="px-input" id="mem-edit-subject" maxlength="${MEMORY_SUBJECT_BUDGET}" value="${escapeHtml(selectedEntry.subjectLabel)}" placeholder="如 DNF / cs-agent / CS2">
                      </label>
                    </div>
                    <div class="hw-grid-2">
                      <label class="mem-field-lbl">可见隔离级
                        <select class="px-select" id="mem-edit-vis">${([["owner_private", "仅主人"], ["shared_with_person", "共享联系人"], ["public_self", "公开自我"]] as const).map(([v, l]) => `<option value="${v}" ${selectedEntry.visibility === v ? "selected" : ""}>${l}</option>`).join("")}</select>
                      </label>
                      <label class="mem-field-lbl">关联联系人（共享联系人必选）
                        <select class="px-select" id="mem-edit-subj">${peopleOptionsHTML(selectedEntry.subject)}</select>
                      </label>
                    </div>
                    <div class="hw-grid-2">
                      <label class="mem-field-lbl">生效时间（北京时间，可选）
                        <input type="text" class="px-input" id="mem-edit-valid-from" value="${escapeHtml(formatValidityInput(selectedEntry.validFrom, "from"))}" placeholder="YYYY-MM-DD 或 YYYY-MM-DD HH:mm">
                      </label>
                      <label class="mem-field-lbl">截止时间（北京时间，可选）
                        <input type="text" class="px-input" id="mem-edit-valid-until" value="${escapeHtml(formatValidityInput(selectedEntry.validUntil, "until"))}" placeholder="YYYY-MM-DD 或 YYYY-MM-DD HH:mm">
                      </label>
                    </div>
                    ${specGridHTML([
                      ["trust", selectedEntry.trust || "owner_direct"],
                      ["status", formatMemoryStatusBadge(selectedEntry)],
                      ["sourceThread", selectedEntry.sourceThread || "owner"],
                      ["author", selectedEntry.author || "explicit"],
                      ["updatedAt", selectedEntry.updatedAt || "—"],
                      ...(selectedEntry.subjectLabel ? ([["subject", selectedEntry.subjectLabel]] as [string, string][]) : []),
                      ...(formatValidityLabel(selectedEntry) ? ([["validity", formatValidityLabel(selectedEntry)]] as [string, string][]) : []),
                      ...(subjectName ? ([["person", subjectName]] as [string, string][]) : []),
                    ])}
                    <div class="mem-scope-strip">
                      ${visTiers
                        .map(([visKey, title, rule, toneCls]) => {
                          const matched = selectedEntry.visibility === visKey;
                          return `<div class="mem-scope-box ${matched ? toneCls : ""}" style="${matched ? "" : "opacity:0.5"}">
                            <span class="mono" style="font-size:10.5px;font-weight:600">${escapeHtml(title)}${matched ? " · 当前" : ""}</span>
                            <span class="mono muted" style="font-size:10px">${escapeHtml(rule)}</span>
                          </div>`;
                        })
                        .join("")}
                    </div>`
                  : `<div class="mono muted" style="font-size:12px">从左侧点选一条记忆以阅读全文、修改归属主体/有效期或切换隔离等级。</div>`
              }
            </div>
            <details class="fs-drawer" ${mem.items.length === 0 ? "open" : ""}>
              <summary>+ 新建记忆条目（默认写入「${escapeHtml(domainNameMap.get(mem.domainFilter || "owner") || "主人")}」域）</summary>
              <form id="mem-add-form" class="fs-drawer-body">
                <textarea class="px-textarea" id="mem-add-in" rows="2" maxlength="${MEMORY_TEXT_BUDGET}" placeholder="输入记忆正文…"></textarea>
                <div class="hw-grid-2">
                  <select class="px-select" id="mem-add-dom">${mem.domains.map((d) => `<option value="${escapeHtml(d.id)}" ${(mem.domainFilter || "owner") === d.id ? "selected" : ""}>${escapeHtml(d.name)}域</option>`).join("")}</select>
                  <input type="text" class="px-input" id="mem-add-subject" maxlength="${MEMORY_SUBJECT_BUDGET}" placeholder="归属主体（可选，如 DNF / cs-agent）">
                </div>
                <div class="hw-grid-2">
                  <select class="px-select" id="mem-add-vis"><option value="owner_private">仅主人</option><option value="shared_with_person">共享联系人</option><option value="public_self">公开自我</option></select>
                  <select class="px-select" id="mem-add-subj">${peopleOptionsHTML("")}</select>
                </div>
                <div class="hw-grid-2">
                  <input type="text" class="px-input" id="mem-add-valid-from" placeholder="生效时间 YYYY-MM-DD (可选)">
                  <input type="text" class="px-input" id="mem-add-valid-until" placeholder="截止时间 YYYY-MM-DD (可选)">
                </div>
                <div class="m-row-right" style="justify-content:flex-end">
                  <button type="submit" class="px-btn sm accent">添加记忆</button>
                </div>
              </form>
            </details>
          </div>
        </div>
      </div>`;
  } else if (tab === "mind") {
    const ov = mem.overview;
    const domCounts = mem.domains.map((d) => ({
      ...d,
      liveCount: getDomainCount(state, d.id),
    }));
    const maxDom = Math.max(1, ...domCounts.map((d) => d.liveCount));
    const totalDom = domCounts.reduce((acc, d) => acc + d.liveCount, 0);
    const activeTotal = ov.counts.memories || totalDom;

    bodyHTML = `
      <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
        <div class="fs-hero">
          <div class="fs-hero-metrics">
            ${fsHeroMetricHTML("自我主体", ov.selfName || "Joule", ov.selfPersona ? `System Prompt · ${ov.selfPersona.length} 字` : "System Prompt · 默认", "accent")}
            ${fsHeroMetricHTML("记忆索引", String(activeTotal), `6 域合计 ${totalDom} 条`)}
            ${fsHeroMetricHTML("人物档案", String(mem.people.length || ov.counts.people), "MindDO 身份图谱")}
            ${fsHeroMetricHTML("系统人设", (ov.personaRevision || "absent").slice(0, 8), "RegistryDO Persona")}
          </div>
          <div class="m-row-right" style="flex-wrap:wrap;gap:6px">
            <button type="button" class="px-btn sm ${ov.counts.inboxUnread > 0 ? "accent" : ""}" id="mind-jump-inbox">外部收件箱 ${ov.counts.inboxUnread} →</button>
            <button type="button" class="px-btn sm" id="mind-jump-com">活跃承诺 ${ov.counts.commitmentsActive}</button>
            <span class="hw-sub-pill">${ov.counts.conversations} 会话</span>
          </div>
        </div>
        <div class="fs-split is-equal is-fill">
          <div class="fs-stream m-scroll-pane" data-scroll-key="mind-identity">
            <div class="fs-card">
              <div class="fs-card-head">
                <div>
                  <span class="fs-card-title">自我设定 · MindDO Self</span>
                  <div class="mono muted" style="font-size:10.5px">常驻 System Prompt &lt;mind-self&gt;（含最多 3 条公开自我原则；压缩、重置或闲置后同步刷新，请勿填写主人私密资料）</div>
                </div>
                <button type="button" class="px-btn sm accent" id="mind-self-save">保存自我</button>
              </div>
              <label class="mem-field-lbl">名字<input class="px-input" id="mind-self-name" value="${escapeHtml(ov.selfName)}" placeholder="Joule"></label>
              <label class="mem-field-lbl">
                <span class="hw-slot-top"><span>自我设定（统一身份、表达风格与行为边界）</span>${formatBudgetHint(ov.selfPersona.length, SELF_PERSONA_BUDGET)}</span>
                <textarea class="px-textarea mem-mind-ta" id="mind-self-persona" placeholder="Joule 的自我定位、风格与对外隐私边界…">${escapeHtml(ov.selfPersona)}</textarea>
              </label>
            </div>
            <div class="fs-card">
              <div class="fs-card-head">
                <div>
                  <span class="fs-card-title">主人画像 · MindDO Owner</span>
                  <div class="mono muted" style="font-size:10.5px">常驻 System Prompt &lt;mind-owner&gt;（含长期画像与近期未合入新记忆，附外部回合禁透边界；过期/遗忘后自动脱离旧摘要重算）</div>
                </div>
                <button type="button" class="px-btn sm accent" id="mind-owner-save">保存画像</button>
              </div>
              <label class="mem-field-lbl">
                <span class="hw-slot-top"><span>主人摘要（夜间自动合成）</span>${formatBudgetHint(ov.ownerSummary.length, OWNER_SUMMARY_BUDGET)}</span>
                <textarea class="px-textarea mem-mind-ta" id="mind-owner-summary" placeholder="主人长期身份与关注领域摘要…">${escapeHtml(ov.ownerSummary)}</textarea>
              </label>
            </div>
            <div class="fs-card">
              <div class="fs-card-head">
                <div>
                  <span class="fs-card-title">全局系统人设 · RegistryDO (${escapeHtml((ov.personaRevision || "absent").slice(0, 8))})</span>
                  <div class="mono muted" style="font-size:10.5px">静态注入会话 System Prompt persona 段（区别于 MindDO 动态自我认知）</div>
                </div>
                <button type="button" class="px-btn sm accent" id="mind-persona-save">保存人设</button>
              </div>
              <textarea class="px-textarea mem-mind-ta" id="mind-persona-in" placeholder="可选全局 System Prompt 人设指令…">${escapeHtml(ov.persona)}</textarea>
            </div>
          </div>
          <div class="fs-stream m-scroll-pane" data-scroll-key="mind-domains">
            <div class="fs-card">
              <div class="fs-card-head">
                <span class="fs-card-title">记忆域精确分布</span>
                <span class="hw-sub-pill">${totalDom} 条活跃索引</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px">
                ${domCounts
                  .map(
                    (d) => `
                  <div class="mem-dom-summary-row">
                    <span class="m-row-main" style="gap:6px"><span class="mem-dom-dot" style="background:${d.color}"></span><span>${escapeHtml(d.name)}</span></span>
                    ${hwMeterHTML(d.liveCount / maxDom, 12, "on")}
                    <span class="mono muted" style="text-align:right">${d.liveCount}</span>
                  </div>`,
                  )
                  .join("")}
              </div>
            </div>
            <div class="fs-card" style="flex:1 1 auto">
              <div class="fs-card-head">
                <span class="fs-card-title">联系人图谱 · ${mem.people.length}</span>
                <span class="mono muted" style="font-size:10.5px">跨通道绑定 · 解绑 · 合并</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px">
                ${(() => {
                  const editingPerson = mem.editingPersonId ? mem.people.find((p) => p.id === mem.editingPersonId) ?? null : null;
                  const mergeTargets = editingPerson ? mem.people.filter((p) => p.id !== editingPerson.id) : [];
                  return (
                    (mem.people
                      .map((p) => {
                        const ids = p.identities?.length
                          ? p.identities
                          : p.channel || p.extId
                            ? [{ channel: p.channel || "web", externalId: p.extId || "—" }]
                            : [];
                        const isEditing = editingPerson?.id === p.id;
                        const isArmedDel = mem.armedDeletePersonId === p.id;
                        return `
                  <div class="mem-person-card" data-person-id="${escapeHtml(p.id)}">
                    <div class="hw-slot-top" style="flex-wrap:wrap;gap:6px">
                      <strong class="mono" style="font-size:12.5px">${escapeHtml(p.name)}</strong>
                      <div class="m-row-right" style="gap:5px">
                        <span class="hw-sub-pill">${escapeHtml(p.rel || "联系人")}</span>
                        <button type="button" class="px-btn sm" data-person-mem="${escapeHtml(p.name)}">记忆</button>
                        <button type="button" class="px-btn sm" data-person-edit="${escapeHtml(p.id)}">${isEditing ? "编辑中" : "编辑"}</button>
                        <button type="button" class="px-btn sm danger" data-person-del="${escapeHtml(p.id)}">${isArmedDel ? "确认" : "删"}</button>
                      </div>
                    </div>
                    <div class="hw-chip-list">
                      ${ids
                        .map(
                          (id) => `<span class="hw-chip is-on" style="display:inline-flex;align-items:center;gap:5px">
                            <span>${escapeHtml(id.channel)}:${escapeHtml(id.externalId)}</span>
                            ${p.identities?.length ? `<button type="button" class="mono muted" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px" title="解绑该标识" data-person-unlink="${escapeHtml(p.id)}|${escapeHtml(id.channel)}|${escapeHtml(id.externalId)}">×</button>` : ""}
                          </span>`,
                        )
                        .join("") || `<span class="hw-chip">无绑定标识</span>`}
                    </div>
                    ${p.notes ? `<div class="mono muted" style="font-size:11px">${escapeHtml(p.notes)}</div>` : ""}
                  </div>`;
                      })
                      .join("") || emptyPlateHTML("PEOPLE_EMPTY", "暂无联系人", "展开下方抽屉新增人物与通道标识")) +
                    `
              </div>
              <details class="fs-drawer" ${editingPerson ? "open" : ""}>
                <summary>${editingPerson ? `编辑联系人 · ${escapeHtml(editingPerson.name)}` : "+ 新增联系人"}</summary>
                <form id="mind-people-add" class="fs-drawer-body">
                  <div class="hw-grid-2">
                    <input class="px-input" id="mp-name" placeholder="姓名…" value="${escapeHtml(editingPerson?.name ?? "")}">
                    <input class="px-input" id="mp-rel" placeholder="关系（如：朋友 / 同事）…" value="${escapeHtml(editingPerson?.rel ?? "")}">
                  </div>
                  <input class="px-input" id="mp-ext" placeholder="${editingPerson ? "追加绑定通道（可选：email / qq:12345 / github:id）…" : "email / qq:12345 / github:id…"}">
                  <textarea class="px-textarea" id="mp-notes" rows="2" placeholder="人物画像与备注（经凭据脱敏后注入该外部联系人对话上下文）…">${escapeHtml(editingPerson?.notes ?? "")}</textarea>
                  <div class="m-row-right" style="gap:8px;justify-content:flex-start;flex-wrap:wrap">
                    <button type="submit" class="px-btn sm accent">${editingPerson ? "保存联系人" : "+ 添加联系人"}</button>
                    ${editingPerson ? `<button type="button" class="px-btn sm" id="mp-cancel">取消</button>` : ""}
                  </div>
                  ${
                    editingPerson && mergeTargets.length > 0
                      ? `<div class="m-row" style="gap:8px;padding-top:6px;border-top:1px solid var(--line);min-height:0">
                          <select class="px-select" id="mp-merge-target">
                            ${mergeTargets.map((t) => `<option value="${escapeHtml(t.id)}">合并至 · ${escapeHtml(t.name)}</option>`).join("")}
                          </select>
                          <button type="button" class="px-btn sm" id="mp-merge-btn">合并档案</button>
                        </div>`
                      : ""
                  }
                </form>
              </details>`
                  );
                })()}
            </div>
          </div>
        </div>
      </div>`;
  } else if (tab === "commitments") {
    const activeCom = mem.commitments.filter((c) => c.status === "active").length;
    const doneCom = mem.commitments.filter((c) => c.status === "done").length;
    const cancelCom = mem.commitments.filter((c) => c.status === "cancelled").length;
    const comRatio = mem.commitments.length ? doneCom / mem.commitments.length : 0;
    const sortedCommitments = [...mem.commitments].sort((a, b) => {
      if (a.status === "active" && b.status !== "active") return -1;
      if (a.status !== "active" && b.status === "active") return 1;
      return 0;
    });
    const nextActive = sortedCommitments.find((c) => c.status === "active" && c.dueAt !== "—") || sortedCommitments.find((c) => c.status === "active") || null;
    const nextTTL = nextActive ? formatCommitmentTTL(nextActive.dueAt, nextActive.status) : null;
    const draft = mem.commitmentDraft;
    const editingCom = draft.editingId ? mem.commitments.find((c) => c.id === draft.editingId) ?? null : null;
    const hasDraft = Boolean(draft.editingId || draft.title || draft.dueAtRaw || draft.detail);
    const drawerOpen = draft.open ?? (mem.commitments.length === 0 || hasDraft);

    bodyHTML = `
      <div class="fs-canvas is-fill m-stagger" id="mind-commitments-section" style="--row-i:2">
        <div class="fs-hero">
          <div class="fs-hero-metrics">
            ${fsHeroMetricHTML("待履约", String(activeCom), "MindDO 活跃承诺", activeCom ? "amber" : "accent")}
            ${fsHeroMetricHTML("已完成", String(doneCom), `履约率 ${Math.round(comRatio * 100)}%`, "accent")}
            ${fsHeroMetricHTML("已归档", String(cancelCom), "已取消条目")}
            ${fsHeroMetricHTML("最近截止", nextTTL ? nextTTL.label : "空闲", nextActive ? nextActive.title : "无待提醒承诺", nextTTL?.tone === "err" ? "err" : nextTTL?.tone === "amber" ? "amber" : "")}
          </div>
          <span class="hw-sub-pill">owner 私域履约追踪</span>
        </div>
        <details class="fs-drawer" id="com-drawer" ${drawerOpen ? "open" : ""}>
          <summary>${editingCom ? `编辑承诺 · #${escapeHtml(editingCom.id.slice(0, 8))}` : "+ 新建承诺 · 快捷设定截止时间"}</summary>
          <div class="fs-drawer-body">
            <div class="m-row-main" style="gap:6px;flex-wrap:wrap">
              <button type="button" class="px-btn sm${draft.preset === "3h" ? " accent" : ""}" data-com-preset="3h">+3h</button>
              <button type="button" class="px-btn sm${draft.preset === "tomorrow9" ? " accent" : ""}" data-com-preset="tomorrow9">明早 09:00</button>
              <button type="button" class="px-btn sm${draft.preset === "friday18" ? " accent" : ""}" data-com-preset="friday18">本周五 18:00</button>
              ${draft.dueAtRaw ? `<button type="button" class="px-btn sm" id="com-clear-due">清空截止</button>` : ""}
              <span class="mono muted" style="font-size:10.5px">北京时间 (+08:00)</span>
            </div>
            <div class="hw-grid-2">
              <input type="text" class="px-input" id="com-due-in" value="${escapeHtml(draft.dueAtRaw)}" placeholder="YYYY-MM-DD HH:mm (可选)" autocomplete="off">
              <input type="text" class="px-input" id="com-detail-in" value="${escapeHtml(draft.detail)}" placeholder="补充详情 / 交付条件 (可选)" autocomplete="off">
            </div>
            <form id="com-add-form" class="m-row" style="gap:8px;min-height:0;padding:0;border:none">
              <input type="text" class="px-input" id="com-add-in" value="${escapeHtml(draft.title)}" placeholder="输入承诺标题…" autocomplete="off">
              <button type="submit" class="px-btn sm accent" id="com-save-btn">${editingCom ? "保存承诺" : "创建承诺"}</button>
              ${editingCom ? `<button type="button" class="px-btn sm" id="com-cancel-edit">取消</button>` : ""}
            </form>
          </div>
        </details>
        <div class="mem-com-grid fs-stream m-scroll-pane" id="mind-commitments-list" style="flex:1 1 0" data-scroll-key="com-list">
          ${sortedCommitments
            .map((c) => {
              const ttl = formatCommitmentTTL(c.dueAt, c.status);
              const isAct = c.status === "active";
              const cardCls = isAct ? (ttl.overdue ? "is-overdue" : "is-active") : c.status === "done" ? "is-done" : "";
              const statusText = isAct ? (ttl.overdue ? "已逾期" : "待履约") : c.status === "done" ? "已完成" : "已取消";
              return `
            <div class="fs-card mem-com-card ${cardCls}" data-commitment-id="${escapeHtml(c.id)}">
              <div style="display:flex;flex-direction:column;gap:8px">
                <div class="fs-card-head">
                  <div class="m-row-main" style="gap:7px">
                    <span class="${isAct ? (ttl.overdue ? "hw-pulse-dot red" : "hw-pulse-dot amber") : "p-pip"}"></span>
                    <span class="px-badge ${isAct ? (ttl.overdue ? "err" : "warn") : c.status === "done" ? "ok" : ""}">${statusText}</span>
                    <span class="mem-ttl-pill ${ttl.tone}">${escapeHtml(ttl.label)}</span>
                    <span class="mono muted" style="font-size:10.5px">#${escapeHtml(c.id.slice(0, 8))}</span>
                  </div>
                  <div class="m-row-right" style="gap:5px">
                    ${
                      isAct
                        ? `<button type="button" class="px-btn sm" data-com-edit="${escapeHtml(c.id)}">编辑</button>
                           <button type="button" class="px-btn sm accent" data-com-act="done:${escapeHtml(c.id)}">完成</button>
                           <button type="button" class="px-btn sm" data-com-act="cancelled:${escapeHtml(c.id)}">取消</button>`
                        : `<button type="button" class="px-btn sm" data-com-act="reopen:${escapeHtml(c.id)}">重开</button>`
                    }
                  </div>
                </div>
                <div class="mono" style="font-size:14px;font-weight:600;${isAct ? "" : "text-decoration:line-through;color:var(--muted)"}">${escapeHtml(c.title)}</div>
                <div class="mono muted" style="font-size:12px;line-height:1.5">${escapeHtml(c.detail || "无补充说明")}</div>
              </div>
              <div style="display:flex;flex-direction:column;gap:6px">
                ${hwMeterHTML(ttl.ratio, 14, ttl.overdue ? "err" : isAct ? "warn" : c.status === "done" ? "on" : "muted")}
                <div class="hw-slot-top">
                  <span class="mono muted" style="font-size:11px">目标截止 · ${escapeHtml(c.dueAt)}</span>
                  <span class="hw-sub-pill">owner</span>
                </div>
              </div>
            </div>`;
            })
            .join("") || emptyPlateHTML("NO_COMMITMENTS", "暂无承诺记录", "展开上方「+ 新建承诺」创建并设定截止时间")}
        </div>
      </div>`;
  } else if (tab === "skills") {
    const isNewTemplate = mem.editingSkillName === "__new__";
    const editingSkill = isNewTemplate
      ? null
      : mem.skills.find((s) => s.name === mem.editingSkillName) || mem.skills[0] || null;
    const editorMd = editingSkill ? editingSkill.md : NEW_SKILL_TEMPLATE;
    const front = parseSkillFrontmatter(editorMd);
    const activeName = editingSkill?.name || front.name;
    const enabledCount = mem.skills.filter((s) => s.enabled).length;
    const totalRtFiles = mem.skills.reduce((acc, s) => acc + (s.runtimeKeys || s.runtimeFiles?.length || 0), 0);
    const totalRtBytes = mem.skills.reduce((acc, s) => acc + parseBytesLabel(s.runtimeBytes), 0);
    const rtFiles = editingSkill?.runtimeFiles ?? [];

    bodyHTML = `
      <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
        <div class="fs-hero">
          <div class="fs-hero-metrics">
            ${fsHeroMetricHTML("技能目录", String(mem.skills.length), `${enabledCount} 个已启用`, "accent")}
            ${fsHeroMetricHTML("当前编辑", activeName, editingSkill ? (editingSkill.enabled ? "已启用" : "已停用") : "新建模板")}
            ${fsHeroMetricHTML("运行态存储", formatBytesShort(totalRtBytes), `${totalRtFiles} 个状态键`)}
          </div>
          <div class="m-row-right">
            <button type="button" class="px-btn sm" id="sk-new-tpl">+ 新建技能</button>
            ${
              editingSkill
                ? `<button type="button" class="px-switch ${editingSkill.enabled ? "is-on" : ""}" data-sk-tog="${escapeHtml(editingSkill.name)}" aria-label="${escapeHtml(editingSkill.name)}"></button>`
                : ""
            }
          </div>
        </div>
        <div class="fs-split mem-skill-studio-split is-fill">
          <div class="fs-stream m-scroll-pane" data-scroll-key="sk-rack">
            ${mem.skills
              .map((sk) => {
                const isEditing = !isNewTemplate && editingSkill?.name === sk.name;
                return `
              <div class="fs-card mem-skill-card ${isEditing ? "is-on" : ""}" data-sk-edit="${escapeHtml(sk.name)}">
                <div class="fs-card-head">
                  <span class="fs-card-title">${escapeHtml(sk.name)}</span>
                  <button type="button" class="px-switch ${sk.enabled ? "is-on" : ""}" data-sk-tog="${escapeHtml(sk.name)}" aria-label="${escapeHtml(sk.name)}"></button>
                </div>
                <div class="mono muted" style="font-size:11.5px;line-height:1.45">${escapeHtml(sk.desc || "无描述")}</div>
                <div class="hw-slot-top">
                  <span class="mono muted" style="font-size:10.5px">${sk.files} 文件${sk.runtimeKeys ? ` · ${sk.runtimeKeys} 态 (${escapeHtml(sk.runtimeBytes || "0 B")})` : ""}</span>
                  <div class="m-row-right" style="gap:5px">
                    ${sk.runtimeKeys > 0 ? `<button type="button" class="px-btn sm" data-sk-clr="${escapeHtml(sk.name)}">清态</button>` : ""}
                    <button type="button" class="px-btn sm danger" data-sk-del="${escapeHtml(sk.name)}">${mem.armedDeleteSkill === sk.name ? "确认" : "删"}</button>
                  </div>
                </div>
              </div>`;
              })
              .join("") || emptyPlateHTML("NO_SKILLS", "暂无技能", "点击右上角「+ 新建技能」加载模板并保存")}
          </div>
          <div class="fs-card mem-skill-studio">
            <div class="fs-card-head">
              <div class="m-row-main" style="gap:8px">
                <span class="fs-card-title">SKILL.md · <span id="sk-front-name">${escapeHtml(activeName)}</span></span>
                <span class="hw-sub-pill" id="sk-path-preview">skills/${escapeHtml(activeName)}/SKILL.md</span>
              </div>
              <div class="m-row-right" style="gap:8px">
                ${
                  editingSkill
                    ? `<span class="px-badge ${editingSkill.enabled ? "ok" : ""}">${editingSkill.enabled ? "已启用" : "已停用"}</span>
                       <button type="button" class="px-switch ${editingSkill.enabled ? "is-on" : ""}" data-sk-tog="${escapeHtml(editingSkill.name)}" aria-label="${escapeHtml(editingSkill.name)}"></button>`
                    : `<span class="px-badge warn">新建模板</span>`
                }
                <button type="button" class="px-btn sm accent" id="sk-md-save">保存技能</button>
              </div>
            </div>
            <div class="hd-spec-grid">
              <div class="hd-spec-row"><span class="hd-spec-k">name</span><span class="hd-spec-v accent" id="sk-meta-name">${escapeHtml(front.name)}</span></div>
              <div class="hd-spec-row"><span class="hd-spec-k">description</span><span class="hd-spec-v" id="sk-front-desc">${escapeHtml(front.desc)}</span></div>
              <div class="hd-spec-row"><span class="hd-spec-k">runtime</span><span class="hd-spec-v">${escapeHtml(editingSkill?.runtimeBytes || "0 B")} · ${rtFiles.length} 文件</span></div>
            </div>
            <textarea class="px-textarea mem-skill-editor" id="sk-md-in" placeholder="---\nname: my-skill\n---">${escapeHtml(editorMd)}</textarea>
            ${
              rtFiles.length > 0
                ? `<div class="hw-chip-list">
                    ${rtFiles.map((rf) => `<span class="hw-chip is-on">${escapeHtml(rf.path)} · ${escapeHtml(formatBytesShort(rf.bytes))}</span>`).join("")}
                    ${editingSkill ? `<button type="button" class="px-btn sm" data-sk-clr="${escapeHtml(editingSkill.name)}">清空运行态</button>` : ""}
                  </div>`
                : ""
            }
          </div>
        </div>
      </div>`;
  } else {
    const totalDone = state.chat.threads.reduce((a, t) => a + t.done, 0);
    const totalOut = state.chat.threads.reduce((a, t) => a + t.outbound, 0);
    const ownerThread = state.chat.threads.find((t) => t.key === "owner") || state.chat.threads[0];
    const ownerKey = ownerThread?.key || "owner";
    const subagents = ownerThread?.subagents ?? [];
    const visCounts = getVisibilityCounts(state);
    const privateCount = visCounts.owner_private;
    const sharedCount = visCounts.shared_with_person;
    const publicCount = visCounts.public_self;
    const totalMemories = mem.overview.counts.memories || (privateCount + sharedCount + publicCount);
    const ownerProfileBytes = new TextEncoder().encode(mem.overview.ownerSummary || "").byteLength || ownerThread?.profileBytes || 0;
    const enabledSkills = mem.skills.filter((s) => s.enabled).length;
    const ownerCompacting = state.chat.activeThread === ownerKey ? (state.chat.switchCompacting ? "切换模型压缩中" : state.chat.compacting ? "压缩中" : "") : "";
    const ownerStatusText = ownerCompacting || (mem.activeTurnRunning ? "运行中" : "空闲");
    const ownerStatusTone = ownerCompacting || mem.activeTurnRunning ? "amber" : "accent";

    bodyHTML = `
      <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
        <div class="fs-hero">
          <div class="fs-hero-metrics">
            ${fsHeroMetricHTML("主会话", ownerThread?.name || "主人会话", `THREAD_KEY = ${ownerKey}`, "accent")}
            ${fsHeroMetricHTML("对话回合", String(totalDone), `出站投递 ${totalOut}`)}
            ${fsHeroMetricHTML("统一记忆", String(totalMemories), `主人画像 ${formatBytesShort(ownerProfileBytes)}`)}
            ${fsHeroMetricHTML("运行状态", ownerStatusText, `子任务 ${ownerThread?.runningSubagents ?? 0}`, ownerStatusTone)}
          </div>
          <div class="m-row-right">
            <button type="button" class="px-btn sm accent" data-th-enter="${escapeHtml(ownerKey)}">进入对话 →</button>
            <button type="button" class="px-btn sm" data-th-compact="${escapeHtml(ownerKey)}"${ownerCompacting ? " disabled" : ""}>${ownerCompacting ? "压缩中…" : "压缩"}</button>
            <button type="button" class="px-btn sm ${mem.activeTurnRunning ? "danger" : ""}" data-th-stop="${escapeHtml(ownerKey)}">${mem.activeTurnRunning ? "停止" : "闲"}</button>
          </div>
        </div>
        <div class="fs-split is-equal is-fill">
          <div class="fs-card">
            <div class="fs-card-head">
              <span class="fs-card-title">三级信息墙隔离图</span>
              <span class="hw-sub-pill">public_self / shared / owner_private</span>
            </div>
            <div class="mem-ring-wrap">
              <svg viewBox="0 0 440 230" width="100%" style="max-width:460px;display:block" aria-label="MindDO 三级可见性信息墙隔离图">
                <circle cx="130" cy="115" r="98" fill="rgba(158, 107, 255, 0.05)" stroke="#9e6bff" stroke-width="1.5" stroke-dasharray="12 5"></circle>
                <circle cx="130" cy="115" r="68" fill="rgba(56, 189, 248, 0.06)" stroke="#38bdf8" stroke-width="1.5" stroke-dasharray="8 4"></circle>
                <circle cx="130" cy="115" r="38" fill="rgba(7, 187, 209, 0.14)" stroke="#07bbd1" stroke-width="1.75"></circle>
                <circle cx="130" cy="115" r="4" fill="#fcdf00"></circle>
                <text x="130" y="106" text-anchor="middle" fill="#a8feff" font-family="var(--mono)" font-size="10" font-weight="600">OWNER</text>
                <text x="130" y="132" text-anchor="middle" fill="#f2f5f9" font-family="var(--mono)" font-size="11" font-weight="700">${privateCount}</text>
                <line x1="198" y1="45" x2="244" y2="45" stroke="#9e6bff" stroke-width="1"></line>
                <text x="249" y="42" fill="#f2f5f9" font-family="var(--mono)" font-size="10.5" font-weight="600">PUBLIC · ${publicCount}</text>
                <text x="249" y="55" fill="#8894aa" font-family="var(--mono)" font-size="9.5">public_self / ${enabledSkills} 技能</text>
                <line x1="192" y1="115" x2="244" y2="115" stroke="#38bdf8" stroke-width="1"></line>
                <text x="249" y="112" fill="#f2f5f9" font-family="var(--mono)" font-size="10.5" font-weight="600">SHARED · ${sharedCount}</text>
                <text x="249" y="125" fill="#8894aa" font-family="var(--mono)" font-size="9.5">shared_with_person / ${mem.people.length || mem.overview.counts.people} 人</text>
                <line x1="168" y1="115" x2="210" y2="178" stroke="#07bbd1" stroke-width="1"></line>
                <line x1="210" y1="178" x2="244" y2="178" stroke="#07bbd1" stroke-width="1"></line>
                <text x="249" y="175" fill="#a8feff" font-family="var(--mono)" font-size="10.5" font-weight="600">PRIVATE · ${privateCount}</text>
                <text x="249" y="188" fill="#8894aa" font-family="var(--mono)" font-size="9.5">owner_private / 主人专享</text>
              </svg>
            </div>
            <div class="mem-ring-legend">
              <div class="mem-ring-row">
                <span class="m-row-main" style="gap:7px"><span class="mem-dom-dot" style="background:#9e6bff"></span><span>Public · 公开自述 (public_self)</span></span>
                <span class="hw-sub-pill">${publicCount} 条 · 全通道可读</span>
              </div>
              <div class="mem-ring-row">
                <span class="m-row-main" style="gap:7px"><span class="mem-dom-dot" style="background:#38bdf8"></span><span>Shared · 联系人共享 (shared_with_person)</span></span>
                <span class="hw-sub-pill">${sharedCount} 条 · ${mem.people.length || mem.overview.counts.people} 联系人</span>
              </div>
              <div class="mem-ring-row" style="border-color:var(--accent-line)">
                <span class="m-row-main" style="gap:7px"><span class="mem-dom-dot" style="background:#07bbd1"></span><span>Private · 主人私域 (owner_private)</span></span>
                <span class="hw-sub-pill">${privateCount} 条 · 外部回合禁投影</span>
              </div>
            </div>
          </div>
          <div class="fs-stream m-scroll-pane" data-scroll-key="th-inspector">
            <div class="fs-card">
              <div class="fs-card-head">
                <span class="fs-card-title">会话列表 · ${state.chat.threads.length}</span>
                <span class="hw-sub-pill">最近出站 · ${escapeHtml(ownerThread?.lastSent || "—")}</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px">
                ${state.chat.threads
                  .map(
                    (t) => `
                  <div class="mem-person-card" style="${t.kind === "owner" ? "border-color:var(--accent-line)" : ""}">
                    <div class="hw-slot-top">
                      <div class="m-row-main" style="gap:7px">
                        <span class="${t.kind === "owner" ? (mem.activeTurnRunning ? "hw-pulse-dot amber" : "hw-pulse-dot") : "p-pip"}"></span>
                        <strong class="mono" style="font-size:13px">${escapeHtml(t.name)}</strong>
                        <span class="hw-sub-pill">${escapeHtml(t.key)}</span>
                      </div>
                      <div class="m-row-right">
                        <button type="button" class="px-btn sm" data-th-enter="${escapeHtml(t.key)}">进入 →</button>
                        ${t.kind === "owner" ? `<button type="button" class="px-btn sm" data-th-compact="${escapeHtml(t.key)}">压缩</button>` : ""}
                      </div>
                    </div>
                    ${specGridHTML([
                      ["回合", String(t.done)],
                      ["出站", String(t.outbound)],
                      ["统一记忆", String(t.kind === "owner" ? totalMemories : sharedCount + publicCount), "accent"],
                      ["主人画像", formatBytesShort(t.kind === "owner" ? ownerProfileBytes : 0)],
                    ])}
                  </div>`,
                  )
                  .join("")}
              </div>
            </div>
            <div class="fs-card" style="flex:1 1 auto">
              <div class="fs-card-head">
                <span class="fs-card-title">作用域与子任务检视</span>
                <span class="hw-sub-pill">${subagents.length} 子任务</span>
              </div>
              ${specGridHTML([
                ["私域记忆 (owner_private)", `${privateCount} 条`, "accent"],
                ["共享记忆 (shared_with_person)", `${sharedCount} 条`],
                ["公开自述 (public_self)", `${publicCount} 条`],
                ["活跃承诺 / 未读收件箱", `${mem.overview.counts.commitmentsActive} 项 / ${mem.overview.counts.inboxUnread} 条`, (mem.overview.counts.commitmentsActive || mem.overview.counts.inboxUnread) ? "amber" : undefined],
              ])}
              <div style="display:flex;flex-direction:column;gap:7px">
                ${subagents
                  .map(
                    (sa) => {
                      const wsTag = formatSubagentWorkspaceTag(sa.workspace);
                      return `
                  <div class="mem-person-card">
                    <div class="hw-slot-top">
                      <span class="m-row-main" style="gap:6px"><span class="p-pip ${sa.status === "failed" ? "red" : sa.status === "running" ? "amber" : ""}"></span><strong class="mono">${escapeHtml(sa.id.slice(0, 8))}</strong></span>
                      <span class="hw-sub-pill">${escapeHtml(sa.status)}${wsTag ? ` · ${escapeHtml(wsTag)}` : ""} · ${sa.stepsDone}/${sa.stepsTotal}</span>
                    </div>
                    <div class="mono muted" style="font-size:11px">${escapeHtml(sa.summary)}</div>
                  </div>`;
                    },
                  )
                  .join("") || emptyPlateHTML("THREAD_SCOPE_OK", "主会话边界已隔离", "当前无运行中异步子任务；外部消息经 ExternalInbox 隔离入站")}
              </div>
            </div>
          </div>
        </div>
      </div>`;
  }

  setHtml(
    el,
    `
    ${stageHeaderHTML("memory", state, "", subtabsHTML([["entries", "记忆"], ["mind", "大脑"], ["commitments", "承诺"], ["skills", "技能"], ["threads", "会话"]], tab, "data-mtab"))}
    ${bodyHTML}
    ${stageJouleFootHTML("memory", [{ label: "去重", prompt: "去重记忆", reply: "正在调用 MindDO 整理去重", action: "consolidate" }], ctx.replies)}`,
  );

  el.querySelectorAll<HTMLElement>("[data-mtab]").forEach((node) =>
    node.addEventListener("click", () => ctx.setSubtab("memory", node.dataset.mtab!)),
  );

  if (tab === "entries") {
    el.querySelectorAll<HTMLElement>("[data-mdom]").forEach((node) =>
      node.addEventListener("click", () => {
        mem.domainFilter = mem.domainFilter === node.dataset.mdom ? "" : node.dataset.mdom!;
        mem.page = 1;
        void ctx.sync.loadMemoryEntries();
      }),
    );
    el.querySelector<HTMLInputElement>("#mem-q")?.addEventListener("input", (e) => {
      mem.query = (e.target as HTMLInputElement).value;
      mem.page = 1;
      if (memSearchTimer) clearTimeout(memSearchTimer);
      memSearchTimer = setTimeout(() => {
        memSearchTimer = null;
        void ctx.sync.loadMemoryEntries();
      }, 220);
    });
    el.querySelector<HTMLSelectElement>("#mem-st")?.addEventListener("change", (e) => {
      mem.statusFilter = (e.target as HTMLSelectElement).value;
      mem.page = 1;
      void ctx.sync.loadMemoryEntries();
    });
    el.querySelector<HTMLSelectElement>("#mem-vis")?.addEventListener("change", (e) => {
      mem.visFilter = (e.target as HTMLSelectElement).value;
      mem.page = 1;
      void ctx.sync.loadMemoryEntries();
    });
    el.querySelector("#mem-pg-prev")?.addEventListener("click", () => {
      const nextPage = Math.max(1, mem.page - 1);
      if (nextPage === mem.page) return;
      mem.page = nextPage;
      void ctx.sync.loadMemoryEntries();
    });
    el.querySelector("#mem-pg-next")?.addEventListener("click", () => {
      const pages = Math.max(1, Math.ceil(Math.max(mem.total || 0, mem.items.length) / PAGE_SIZE));
      const nextPage = Math.min(pages, mem.page + 1);
      if (nextPage === mem.page) return;
      mem.page = nextPage;
      void ctx.sync.loadMemoryEntries();
    });
    el.querySelector("#mem-consolidate")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.consolidateMemory();
    });
    el.querySelectorAll<HTMLElement>("[data-mem-pick]").forEach((card) =>
      card.addEventListener("click", () => {
        mem.selectedEntryId = card.dataset.memPick!;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-mem-tog]").forEach((node) =>
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = mem.items.find((x) => x.id === node.dataset.memTog);
        if (!item) return;
        if (item.status === "forgotten") void ctx.sync.restoreMemoryItem(item.id);
        else void ctx.sync.forgetMemoryItem(item.id);
      }),
    );
    el.querySelector("#mem-edit-save")?.addEventListener("click", (e) => {
      const targetId = mem.selectedEntryId || mem.items[0]?.id;
      const existing = mem.items.find((x) => x.id === targetId);
      if (!existing) return;
      const nextText = el.querySelector<HTMLTextAreaElement>("#mem-edit-txt")?.value.trim() ?? "";
      const nextDom = el.querySelector<HTMLSelectElement>("#mem-edit-dom")?.value || existing.domain;
      const nextSubjectLabel = el.querySelector<HTMLInputElement>("#mem-edit-subject")?.value.trim() ?? "";
      const nextVis = el.querySelector<HTMLSelectElement>("#mem-edit-vis")?.value || existing.visibility;
      const nextSubj = el.querySelector<HTMLSelectElement>("#mem-edit-subj")?.value || "";
      const validFromRaw = el.querySelector<HTMLInputElement>("#mem-edit-valid-from")?.value.trim() ?? "";
      const validUntilRaw = el.querySelector<HTMLInputElement>("#mem-edit-valid-until")?.value.trim() ?? "";
      if (!nextText) {
        ctx.toast("记忆内容不能为空", true);
        return;
      }
      if (nextVis === "shared_with_person" && !nextSubj) {
        ctx.toast("共享联系人记忆需选择关联联系人", true);
        return;
      }
      let validFrom: number | null;
      let validUntil: number | null;
      try {
        validFrom = validFromRaw ? parseValidityTimeMs(validFromRaw, "from", "生效时间") : null;
        validUntil = validUntilRaw ? parseValidityTimeMs(validUntilRaw, "until", "截止时间") : null;
        if (validFrom != null && validUntil != null && validUntil < validFrom) {
          throw new Error("截止时间不能早于生效时间");
        }
      } catch (err) {
        ctx.toast(err instanceof Error ? err.message : "有效期格式无效", true);
        return;
      }
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.saveMemoryItem(
        {
          text: nextText,
          domain: nextDom,
          visibility: nextVis,
          subject: nextSubjectLabel || null,
          subjectPersonId: nextVis === "shared_with_person" ? nextSubj : (nextSubj || null),
          validFrom,
          validUntil,
        },
        existing.id,
      );
    });
    el.querySelector("#mem-add-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = el.querySelector<HTMLTextAreaElement>("#mem-add-in")?.value.trim() ?? "";
      const dom = el.querySelector<HTMLSelectElement>("#mem-add-dom")?.value || mem.domainFilter || "owner";
      const subjectLabel = el.querySelector<HTMLInputElement>("#mem-add-subject")?.value.trim() ?? "";
      const vis = el.querySelector<HTMLSelectElement>("#mem-add-vis")?.value || "owner_private";
      const subj = el.querySelector<HTMLSelectElement>("#mem-add-subj")?.value || "";
      const validFromRaw = el.querySelector<HTMLInputElement>("#mem-add-valid-from")?.value.trim() ?? "";
      const validUntilRaw = el.querySelector<HTMLInputElement>("#mem-add-valid-until")?.value.trim() ?? "";
      if (!txt) return;
      if (vis === "shared_with_person" && !subj) {
        ctx.toast("共享联系人记忆需选择关联联系人", true);
        return;
      }
      let validFrom: number | null;
      let validUntil: number | null;
      try {
        validFrom = validFromRaw ? parseValidityTimeMs(validFromRaw, "from", "生效时间") : null;
        validUntil = validUntilRaw ? parseValidityTimeMs(validUntilRaw, "until", "截止时间") : null;
        if (validFrom != null && validUntil != null && validUntil < validFrom) {
          throw new Error("截止时间不能早于生效时间");
        }
      } catch (err) {
        ctx.toast(err instanceof Error ? err.message : "有效期格式无效", true);
        return;
      }
      void ctx.sync.saveMemoryItem({
        text: txt,
        domain: dom,
        visibility: vis,
        ...(subjectLabel ? { subject: subjectLabel } : {}),
        ...(subj ? { subjectPersonId: subj } : {}),
        ...(validFrom != null ? { validFrom } : {}),
        ...(validUntil != null ? { validUntil } : {}),
      });
    });
  } else if (tab === "mind") {
    el.querySelector("#mind-jump-inbox")?.addEventListener("click", () => {
      ctx.navigate("proposals", "inbox");
    });
    el.querySelector("#mind-jump-com")?.addEventListener("click", () => {
      ctx.setSubtab("memory", "commitments");
    });
    el.querySelector("#mind-self-save")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.saveMindSelf({
        name: el.querySelector<HTMLInputElement>("#mind-self-name")?.value.trim() || "Joule",
        persona: el.querySelector<HTMLTextAreaElement>("#mind-self-persona")?.value || "",
      });
    });
    el.querySelector("#mind-owner-save")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.saveMindOwner({
        summary: el.querySelector<HTMLTextAreaElement>("#mind-owner-summary")?.value || "",
      });
    });
    el.querySelector("#mind-persona-save")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.savePersona(el.querySelector<HTMLTextAreaElement>("#mind-persona-in")?.value || "");
    });
    el.querySelectorAll<HTMLElement>("[data-person-mem]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.dataset.personMem || "";
        mem.query = name;
        mem.domainFilter = "";
        mem.visFilter = "";
        mem.statusFilter = "active";
        mem.page = 1;
        ctx.setSubtab("memory", "entries");
        void ctx.sync.loadMemoryEntries();
      });
    });
    el.querySelectorAll<HTMLElement>("[data-person-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.personEdit || "";
        if (!id) return;
        mem.editingPersonId = mem.editingPersonId === id ? null : id;
        mem.armedDeletePersonId = null;
        ctx.refresh();
      });
    });
    el.querySelectorAll<HTMLElement>("[data-person-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.personDel || "";
        if (!id) return;
        if (mem.armedDeletePersonId !== id) {
          mem.armedDeletePersonId = id;
          ctx.refresh();
          return;
        }
        void ctx.sync.deletePerson(id);
      });
    });
    el.querySelectorAll<HTMLElement>("[data-person-unlink]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const raw = btn.dataset.personUnlink || "";
        const [personId, channel, ...rest] = raw.split("|");
        const externalId = rest.join("|");
        if (!personId || !channel || !externalId) return;
        void ctx.sync.unlinkPersonIdentity(personId, channel, externalId);
      });
    });
    el.querySelector("#mp-cancel")?.addEventListener("click", () => {
      mem.editingPersonId = null;
      ctx.refresh();
    });
    el.querySelector("#mp-merge-btn")?.addEventListener("click", () => {
      const sourceId = mem.editingPersonId;
      const targetId = el.querySelector<HTMLSelectElement>("#mp-merge-target")?.value || "";
      if (!sourceId || !targetId || sourceId === targetId) return;
      void ctx.sync.mergePerson(sourceId, targetId);
    });
    el.querySelector("#mind-people-add")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = el.querySelector<HTMLInputElement>("#mp-name")?.value.trim() ?? "";
      const rel = el.querySelector<HTMLInputElement>("#mp-rel")?.value.trim() ?? "";
      const ext = el.querySelector<HTMLInputElement>("#mp-ext")?.value.trim() ?? "";
      const notes = el.querySelector<HTMLTextAreaElement>("#mp-notes")?.value.trim() ?? "";
      if (!name) return;
      let channel = "";
      let externalId = ext;
      if (ext.includes(":")) {
        const idx = ext.indexOf(":");
        const rawChan = ext.slice(0, idx).trim().toLowerCase();
        channel = rawChan === "im" ? "qq" : rawChan;
        externalId = ext.slice(idx + 1).trim();
      } else if (ext) {
        channel = ext.includes("@") ? "email" : "qq";
      }
      const editingId = mem.editingPersonId && mem.people.some((p) => p.id === mem.editingPersonId) ? mem.editingPersonId : undefined;
      void ctx.sync.addPerson({
        ...(editingId ? { id: editingId } : {}),
        displayName: name,
        ...(editingId ? { relationship: rel, notes } : { ...(rel ? { relationship: rel } : {}), ...(notes ? { notes } : {}) }),
        ...(channel && externalId ? { channel, externalId } : {}),
      });
    });
  } else if (tab === "commitments") {
    const drawerEl = el.querySelector<HTMLDetailsElement>("#com-drawer");
    drawerEl?.addEventListener("toggle", () => {
      mem.commitmentDraft.open = drawerEl.open;
    });
    el.querySelector<HTMLInputElement>("#com-add-in")?.addEventListener("input", (e) => {
      mem.commitmentDraft.title = (e.target as HTMLInputElement).value;
    });
    el.querySelector<HTMLInputElement>("#com-due-in")?.addEventListener("input", (e) => {
      mem.commitmentDraft.dueAtRaw = (e.target as HTMLInputElement).value;
      mem.commitmentDraft.preset = "";
      el.querySelectorAll("[data-com-preset]").forEach((peer) => peer.classList.remove("accent"));
    });
    el.querySelector<HTMLInputElement>("#com-detail-in")?.addEventListener("input", (e) => {
      mem.commitmentDraft.detail = (e.target as HTMLInputElement).value;
    });
    el.querySelector("#com-clear-due")?.addEventListener("click", () => {
      mem.commitmentDraft.dueAtRaw = "";
      mem.commitmentDraft.preset = "";
      ctx.refresh();
    });
    el.querySelector("#com-cancel-edit")?.addEventListener("click", () => {
      mem.commitmentDraft = { open: false, editingId: null, title: "", dueAtRaw: "", detail: "", preset: "" };
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-com-edit]").forEach((node) =>
      node.addEventListener("click", () => {
        const item = mem.commitments.find((c) => c.id === node.dataset.comEdit);
        if (!item) return;
        mem.commitmentDraft = {
          open: true,
          editingId: item.id,
          title: item.title,
          detail: item.detail,
          dueAtRaw: item.dueAt === "—" ? "" : item.dueAt,
          preset: "",
        };
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-com-act]").forEach((node) =>
      node.addEventListener("click", () => {
        const [st, id] = node.dataset.comAct!.split(":");
        if (!id) return;
        if (st === "done") void ctx.sync.completeCommitment(id);
        else if (st === "reopen") void ctx.sync.reopenCommitment(id);
        else void ctx.sync.cancelCommitment(id);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-com-preset]").forEach((node) =>
      node.addEventListener("click", () => {
        const preset = node.dataset.comPreset || "3h";
        const due = computePresetDue(preset);
        mem.commitmentDraft.dueAtRaw = due;
        mem.commitmentDraft.preset = preset;
        const dueField = el.querySelector<HTMLInputElement>("#com-due-in");
        if (dueField) dueField.value = due;
        el.querySelectorAll("[data-com-preset]").forEach((peer) => peer.classList.remove("accent"));
        node.classList.add("accent");
      }),
    );
    el.querySelector("#com-add-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = (el.querySelector<HTMLInputElement>("#com-add-in")?.value ?? mem.commitmentDraft.title).trim();
      const dueRaw = (el.querySelector<HTMLInputElement>("#com-due-in")?.value ?? mem.commitmentDraft.dueAtRaw).trim();
      const detail = (el.querySelector<HTMLInputElement>("#com-detail-in")?.value ?? mem.commitmentDraft.detail).trim();
      if (!txt) return;
      void ctx.sync.saveCommitment(
        {
          title: txt,
          detail,
          dueAtRaw: dueRaw,
        },
        mem.commitmentDraft.editingId ?? undefined,
      );
    });
  } else if (tab === "skills") {
    el.querySelector("#sk-new-tpl")?.addEventListener("click", () => {
      mem.editingSkillName = "__new__";
      mem.armedDeleteSkill = null;
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-sk-tog]").forEach((node) =>
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        const sk = mem.skills.find((x) => x.name === node.dataset.skTog);
        if (sk) void ctx.sync.toggleSkill(sk.name, !sk.enabled);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-sk-clr]").forEach((node) =>
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        void ctx.sync.clearSkillRuntime(node.dataset.skClr!);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-sk-edit]").forEach((node) =>
      node.addEventListener("click", () => void ctx.sync.openSkillDetail(node.dataset.skEdit!)),
    );
    el.querySelectorAll<HTMLElement>("[data-sk-del]").forEach((node) =>
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        if (mem.armedDeleteSkill !== node.dataset.skDel) {
          mem.armedDeleteSkill = node.dataset.skDel!;
          ctx.refresh();
          return;
        }
        void ctx.sync.deleteSkill(node.dataset.skDel!);
      }),
    );
    el.querySelector<HTMLTextAreaElement>("#sk-md-in")?.addEventListener("input", (e) => {
      const mdVal = (e.target as HTMLTextAreaElement).value;
      const parsed = parseSkillFrontmatter(mdVal);
      const nameSpan = el.querySelector("#sk-front-name");
      const metaName = el.querySelector("#sk-meta-name");
      const frontDesc = el.querySelector("#sk-front-desc");
      const pathPreview = el.querySelector("#sk-path-preview");
      if (nameSpan) nameSpan.textContent = parsed.name;
      if (metaName) metaName.textContent = parsed.name;
      if (frontDesc) frontDesc.textContent = parsed.desc;
      if (pathPreview) pathPreview.textContent = `skills/${parsed.name}/SKILL.md`;
    });
    el.querySelector("#sk-md-save")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      const md = el.querySelector<HTMLTextAreaElement>("#sk-md-in")?.value ?? "";
      void ctx.sync.saveSkill(md);
    });
  } else {
    el.querySelectorAll<HTMLElement>("[data-th-enter]").forEach((node) =>
      node.addEventListener("click", () => ctx.navigate("chat", null, { thread: node.dataset.thEnter! })),
    );
    el.querySelectorAll<HTMLElement>("[data-th-compact]").forEach((node) =>
      node.addEventListener("click", () => void ctx.sync.compactChat(node.dataset.thCompact || "owner")),
    );
    el.querySelectorAll("[data-th-stop]").forEach((node) =>
      node.addEventListener("click", () => {
        if (mem.activeTurnRunning) void ctx.sync.stopChat();
      }),
    );
  }

  return (cmd) => {
    if (cmd === "consolidate" || cmd.includes("去重")) {
      void ctx.sync.consolidateMemory();
      return "已向 MindDO 提交去重整理";
    }
    return undefined;
  };
}
