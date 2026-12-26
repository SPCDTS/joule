import { STRICT_EXTERNAL_CAPS } from "../d7-state";
import type { D7State, DiagAlertView } from "../d7-state";
import {
  PAGE_SIZE,
  emptyPlateHTML,
  escapeHtml,
  fsHeroMetricHTML,
  getComponentHealthSummary,
  pagerHTML,
  setHtml,
  specGridHTML,
  stageHeaderHTML,
  stageJouleFootHTML,
  subtabsHTML,
  type ModCtx,
} from "./shared";

let alertStatusFilter: "all" | "unacked" | "acked" | "resolved" = "all";

function alertStatusBadge(status: string): string {
  if (status === "unacked") return `<span class="px-badge err">未确认</span>`;
  if (status === "acked") return `<span class="px-badge warn">已确认</span>`;
  return `<span class="px-badge">已关闭</span>`;
}

function renderHealthTab(state: D7State): string {
  const dg = state.diag;
  const items = dg.components;
  const logs = dg.logs.filter((l) => {
    if (dg.logLevel !== "ALL" && l.level.toUpperCase() !== dg.logLevel) return false;
    if (dg.logSub && l.sub !== dg.logSub) return false;
    if (dg.logQuery && !`${l.code} ${l.msg} ${l.callsite} ${l.fp}`.toLowerCase().includes(dg.logQuery.toLowerCase())) {
      return false;
    }
    return true;
  });
  const pages = Math.max(1, Math.ceil(logs.length / PAGE_SIZE));
  if (dg.logPage > pages) dg.logPage = pages;
  const pageLogs = logs.slice((dg.logPage - 1) * PAGE_SIZE, dg.logPage * PAGE_SIZE);
  const health = getComponentHealthSummary(state);

  const pager = pagerHTML("diag-pg", dg.logPage, logs.length);

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="diag-core-grid">
        ${items
          .map((c, idx) => {
            const beaconCls = c.st === "degraded" ? "is-err" : c.st === "unconfigured" ? "is-warn" : "is-ok";
            const statusText = c.st === "degraded" ? "降级" : c.st === "unconfigured" ? "未配置" : "就绪";
            const selected = dg.logSub === c.key;
            const sweeping = dg.sweepIdx === idx;
            return `
          <button type="button" class="diag-core-tile ${beaconCls} ${selected ? "is-selected" : ""} ${sweeping ? "is-sweeping" : ""}" data-diag-sub="${escapeHtml(c.key)}" title="${escapeHtml(c.name)} · ${escapeHtml(c.note)}">
            <div class="diag-core-top">
              <span class="diag-core-name">${escapeHtml(c.name)}</span>
              <span class="diag-core-top-right">
                <span class="diag-core-state">${statusText}</span>
                <span class="diag-beacon ${beaconCls}" aria-label="${statusText}"></span>
              </span>
            </div>
            <div class="diag-core-foot">
              <span class="diag-core-note">${escapeHtml(c.note)}</span>
            </div>
          </button>`;
          })
          .join("")}
      </div>
      <section class="fs-card diag-logs-card">
        <div class="fs-card-head diag-logs-head">
          <div class="m-row-main">
            <span class="fs-card-title">ops_logs 日志流</span>
            <span class="hw-sub-pill">${health.ready}/${health.total} 就绪</span>
            <span class="mono muted" style="font-size:11.5px">${logs.length}/${dg.logs.length} 条</span>
            ${dg.logSub ? `<button type="button" class="m-tag" id="diag-clr-sub"><span>${escapeHtml(dg.logSub)}</span><span>×</span></button>` : ""}
          </div>
          <div class="m-row-right">
            <div class="px-seg">${([["ALL", "ALL"], ["ERROR", "ERR"], ["WARN", "WARN"]] as const).map(([lv, lbl]) => `<button type="button" class="px-seg-btn ${dg.logLevel === lv ? "is-on" : ""}" data-log-lv="${lv}">${lbl}</button>`).join("")}</div>
            <input type="search" class="px-input diag-log-search" id="diag-log-q" value="${escapeHtml(dg.logQuery)}" placeholder="code / msg…">
          </div>
        </div>
        <div class="fs-stream diag-log-stream">
          ${
            pageLogs.length > 0
              ? pageLogs
                  .map((l) => {
                    const lvUpper = l.level.toUpperCase();
                    const lvCls = lvUpper === "ERROR" ? "err" : lvUpper === "WARN" ? "warn" : "ok";
                    const lvText = lvUpper === "ERROR" ? "ERR" : lvUpper === "WARN" ? "WARN" : lvUpper;
                    return `
                <div class="diag-log-line ${lvUpper === "ERROR" ? "is-err" : lvUpper === "WARN" ? "is-warn" : ""}">
                  <div class="diag-log-left">
                    <span class="px-badge ${lvCls}">${escapeHtml(lvText)}</span>
                    <span class="hw-sub-pill">${escapeHtml(l.sub)}</span>
                    <span class="mono diag-log-code">${escapeHtml(l.code)}</span>
                    <span class="diag-log-msg" title="${escapeHtml(l.msg)}">${escapeHtml(l.msg)}</span>
                  </div>
                  <div class="diag-log-right">
                    <span class="mono muted diag-log-site" title="${escapeHtml(l.callsite)}">${escapeHtml(l.callsite)}</span>
                    ${l.fp && l.fp !== "—" ? `<span class="hw-sub-pill diag-log-fp" title="fingerprint">${escapeHtml(l.fp)}</span>` : ""}
                    ${l.count > 1 ? `<span class="mono diag-log-cnt">×${l.count}</span>` : ""}
                    <span class="mono muted diag-log-at">${escapeHtml(l.at)}</span>
                  </div>
                </div>`;
                  })
                  .join("")
              : emptyPlateHTML("OPS_LOGS", "暂无匹配诊断日志", dg.logSub || dg.logQuery || dg.logLevel !== "ALL" ? "再次点击高亮组件或调整筛选条件" : "当前系统运行平稳")
          }
        </div>
        ${pager ? `<div class="diag-logs-pager">${pager}</div>` : ""}
      </section>
    </div>`;
}

function renderPolicyTab(state: D7State): string {
  const dg = state.diag;
  const pol = dg.policy;
  const bgCatalog = dg.policyCatalog.filter((c) => !c.bgLocked);
  const extCatalog = dg.policyCatalog.filter((c) => !c.extLocked);
  const matchesFilter = (c: (typeof dg.policyCatalog)[number]) => {
    if (pol.category !== "all" && c.category !== pol.category) return false;
    if (pol.query && !`${c.label} ${c.id}`.toLowerCase().includes(pol.query.toLowerCase())) return false;
    return true;
  };
  const bgCaps = bgCatalog.filter(matchesFilter);
  const extCaps = extCatalog.filter(matchesFilter);
  const dirtyBg = new Set(bgCatalog.filter((c) => pol.saved.background.includes(c.id) !== pol.draft.background.includes(c.id)).map((c) => c.id));
  const dirtyExt = new Set(extCatalog.filter((c) => pol.saved.external.includes(c.id) !== pol.draft.external.includes(c.id)).map((c) => c.id));
  const dirtyCount = dirtyBg.size + dirtyExt.size;
  const bgCnt = bgCatalog.filter((c) => pol.draft.background.includes(c.id)).length;
  const extCnt = extCatalog.filter((c) => pol.draft.external.includes(c.id)).length;
  const catLabelMap = new Map(dg.policyCategories.map((cat) => [cat.id, cat.label]));

  const maxSlots = Math.max(1, bgCatalog.length + extCatalog.length);
  const enabledSlots = bgCnt + extCnt;
  const enabledPct = Math.round((enabledSlots / maxSlots) * 100);
  const restrictedPct = 100 - enabledPct;

  const renderScopeCard = (
    title: string,
    hint: string,
    scope: "bg" | "ext",
    slice: typeof bgCaps,
    selected: string[],
    dirtySet: Set<string>,
    lockedCount: number,
  ) => `
    <div class="fs-card diag-pol-col">
      <div class="policy-head"><span>${escapeHtml(title)} · ${slice.length}（${escapeHtml(hint)}）</span><span>状态</span></div>
      <div class="diag-pol-rows">
        ${
          slice.length === 0
            ? emptyPlateHTML("FILTER", "无匹配能力项", "请调整类别或清空搜索词")
            : slice
                .map((c) => {
                  const on = selected.includes(c.id);
                  const catLabel = catLabelMap.get(c.category) ?? c.category;
                  const extraBadge =
                    scope === "bg" && c.tier2InBackground
                      ? `<span class="px-badge warn">Tier 2 IM 审批</span>`
                      : scope === "ext" && c.externalIsolated
                        ? `<span class="hw-sub-pill">隔离空间</span>`
                        : "";
                  return `
          <div class="policy-row ${dirtySet.has(c.id) ? "is-dirty" : ""}" data-cap-row="${escapeHtml(scope)}:${escapeHtml(c.id)}">
            <div class="diag-pol-cap" title="${escapeHtml(c.id)}${c.description ? ` · ${escapeHtml(c.description)}` : ""}">
              <span class="diag-pol-lbl">${escapeHtml(c.label)}</span>
              <span class="hw-sub-pill diag-cat-chip">${escapeHtml(catLabel)}</span>
              ${extraBadge}
            </div>
            <button type="button" class="policy-cell ${on ? "is-on" : ""}" data-pol="${scope}" data-pol-id="${escapeHtml(c.id)}" aria-label="${escapeHtml(c.label)}">${on ? "■" : "·"}</button>
          </div>`;
                })
                .join("")
        }
      </div>
      <div class="muted mono" style="font-size:10.5px;padding-top:6px">已硬锁定 ${lockedCount} 项高风险能力</div>
    </div>`;

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="fs-hero diag-pol-hero">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("规则放行覆盖", `${enabledSlots}/${maxSlots}`, `启用 ${enabledPct}% · 受限 ${restrictedPct}%`, dirtyCount > 0 ? "amber" : "accent")}
          ${fsHeroMetricHTML("后台自主", `${bgCnt}/${bgCatalog.length}`, "定时任务与 trusted Agent")}
          ${fsHeroMetricHTML("外部通道", `${extCnt}/${extCatalog.length}`, dirtyCount > 0 ? `${dirtyCount} 项待保存` : "QQ 与 sandboxed Agent", dirtyCount > 0 ? "amber" : "")}
        </div>
        <div class="diag-pol-bar-ctrl">
          <div class="diag-cov-track" aria-label="规则覆盖率">
            <span class="diag-cov-seg is-enabled" style="width:${enabledPct}%"></span>
            <span class="diag-cov-seg is-restricted" style="width:${restrictedPct}%"></span>
          </div>
          <div class="diag-pol-actions">
            <select class="px-select" id="pol-cat"><option value="all">全部类别</option>${dg.policyCategories.map((c) => `<option value="${escapeHtml(c.id)}" ${pol.category === c.id ? "selected" : ""}>${escapeHtml(c.label)}</option>`).join("")}</select>
            <input type="search" class="px-input diag-pol-search" id="pol-q" value="${escapeHtml(pol.query)}" placeholder="搜索能力…">
            <button type="button" class="px-btn sm" id="pol-preset-default">默认</button>
            <button type="button" class="px-btn sm" id="pol-preset-strict">严格</button>
            ${dirtyCount > 0 ? `<button type="button" class="px-btn sm accent" id="pol-save">保存 (${dirtyCount})</button>` : ""}
          </div>
        </div>
      </div>
      <div class="fs-split is-equal is-fill diag-pol-board policy-matrix">
        ${renderScopeCard("后台自主能力", "定时任务 / trusted Agent", "bg", bgCaps, pol.draft.background, dirtyBg, dg.policyCatalog.length - bgCatalog.length)}
        ${renderScopeCard("外部通道能力", "QQ / sandboxed Agent", "ext", extCaps, pol.draft.external, dirtyExt, dg.policyCatalog.length - extCatalog.length)}
      </div>
    </div>`;
}

function renderAlertsTab(state: D7State): string {
  const dg = state.diag;
  const ops = dg.opsSettings;
  const unack = dg.alerts.filter((a) => a.status === "unacked").length;
  const acked = dg.alerts.filter((a) => a.status === "acked").length;
  const resolvedCnt = dg.alerts.filter((a) => a.status === "resolved").length;

  const filteredAlerts = dg.alerts.filter((a) => alertStatusFilter === "all" || a.status === alertStatusFilter);
  const activeAlert: DiagAlertView | null =
    filteredAlerts.find((a) => a.id === dg.selectedAlertId) ||
    filteredAlerts[0] ||
    dg.alerts.find((a) => a.id === dg.selectedAlertId) ||
    dg.alerts[0] ||
    null;

  const hasThreadTarget = activeAlert ? state.chat.threads.some((t) => t.key === activeAlert.thread) : false;

  const displayAlertId = (() => {
    const raw = activeAlert?.id ?? "";
    if (!raw.startsWith("[")) return raw;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String).join(" · ") : raw;
    } catch {
      return raw;
    }
  })();

  const dossierHTML = activeAlert
    ? `
      <div class="fs-card-head">
        <div class="m-row-main">
          <span class="${activeAlert.status === "unacked" ? "hw-pulse-dot red" : activeAlert.status === "acked" ? "p-pip amber" : "p-pip muted"}"></span>
          <span class="fs-card-title">事件详单</span>
        </div>
        ${alertStatusBadge(activeAlert.status)}
      </div>
      ${specGridHTML([
        ["告警 ID", displayAlertId],
        ["来源通道", activeAlert.origin || activeAlert.source],
        ["作用域", activeAlert.thread],
        ["累计次数", `×${activeAlert.occurrences ?? 1}`, (activeAlert.occurrences ?? 1) > 1 ? "amber" : undefined],
        ["最近触发", activeAlert.at],
        ["主人通知", ops.alertOwner ? "开启推送" : "已静默", ops.alertOwner ? "accent" : "amber"],
      ])}
      <div class="diag-incident-body ${activeAlert.status === "unacked" ? "is-err" : activeAlert.status === "acked" ? "is-warn" : ""}">${escapeHtml(activeAlert.msg)}</div>
      <div class="diag-dossier-foot">
        <span class="mono muted" style="font-size:11.5px">告警节流 ${ops.alertThrottleMinutes}m · 主人提醒节流 ${ops.ownerAlertThrottleMinutes}m · 单聊熔断 ${ops.chatBreakerMinutes}m</span>
        <div class="m-row-right">
          ${activeAlert.status === "unacked" ? `<button type="button" class="px-btn sm accent" data-al-act="ack" data-al-id="${escapeHtml(activeAlert.id)}">确认</button>` : ""}
          ${activeAlert.status !== "resolved" ? `<button type="button" class="px-btn sm" data-al-act="resolve" data-al-id="${escapeHtml(activeAlert.id)}">关闭</button>` : ""}
          <button type="button" class="px-btn sm ${ops.alertOwner ? "" : "accent"}" id="diag-al-mute">${ops.alertOwner ? "静默主人推送" : "恢复主人推送"}</button>
          ${hasThreadTarget || activeAlert.thread === "owner" ? `<button type="button" class="px-btn sm" data-al-nav="${escapeHtml(activeAlert.thread)}">定位会话 →</button>` : ""}
        </div>
      </div>`
    : `
      <div class="fs-card-head">
        <span class="fs-card-title">事件详单</span>
        <span class="px-badge ok">待命</span>
      </div>
      ${emptyPlateHTML("INCIDENT_DOSSIER", "当前无选中告警", "出站限频、熔断器与外部通道均运行正常")}
      ${specGridHTML([
        ["主人通知", ops.alertOwner ? "开启推送" : "已静默", ops.alertOwner ? "accent" : "amber"],
        ["系统告警节流", `${ops.alertThrottleMinutes}m`],
        ["主人提醒节流", `${ops.ownerAlertThrottleMinutes}m`],
        ["单聊熔断窗口", `${ops.chatBreakerMinutes}m`],
      ])}`;

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="fs-split is-fill diag-alerts-split">
        <section class="fs-card diag-alerts-list-card">
          <div class="fs-card-head">
            <span class="fs-card-title">告警事件 · ${filteredAlerts.length}/${dg.alerts.length}</span>
            <div class="px-seg">
              ${([
                ["all", `全部`],
                ["unacked", `未确认 ${unack}`],
                ["acked", `已确认 ${acked}`],
                ["resolved", `已关 ${resolvedCnt}`],
              ] as const)
                .map(([k, lbl]) => `<button type="button" class="px-seg-btn ${alertStatusFilter === k ? "is-on" : ""}" data-al-filter="${k}">${lbl}</button>`)
                .join("")}
            </div>
          </div>
          <div class="fs-stream">
            ${
              filteredAlerts.length > 0
                ? filteredAlerts
                    .map(
                      (a) => `
                <button type="button" class="diag-alert-card ${activeAlert?.id === a.id ? "is-selected" : ""} ${a.status === "unacked" ? "is-err" : a.status === "acked" ? "is-warn" : ""}" data-al-sel="${escapeHtml(a.id)}">
                  <div class="diag-alert-card-top">
                    <span class="m-row-main">
                      <span class="${a.status === "unacked" ? "hw-pulse-dot red" : a.status === "acked" ? "p-pip amber" : "p-pip muted"}"></span>
                      <span class="hw-sub-pill">${escapeHtml(a.source)} · ${escapeHtml(a.thread)}</span>
                    </span>
                    ${alertStatusBadge(a.status)}
                  </div>
                  <div class="diag-alert-card-msg">${escapeHtml(a.msg)}</div>
                  <div class="diag-alert-card-foot">
                    <span class="mono muted">×${a.occurrences ?? 1}</span>
                    <span class="mono muted">${escapeHtml(a.at)}</span>
                  </div>
                </button>`,
                    )
                    .join("")
                : emptyPlateHTML("ALERTS_CLEAR", "暂无匹配告警", "系统限频与熔断状态正常")
            }
          </div>
        </section>
        <section class="fs-card diag-dossier-card">
          ${dossierHTML}
        </section>
      </div>
    </div>`;
}

function renderOpsTab(state: D7State): string {
  const ops = state.diag.opsSettings;
  const threadEntries = Object.entries(ops.threads);

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <form id="ops-set-form" class="diag-ops-form">
        <div class="fs-split is-equal is-fill diag-ops-split">
          <section class="fs-card diag-ops-card">
            <div class="fs-card-head">
              <span class="fs-card-title">出站限流与告警熔断</span>
              <span class="hw-sub-pill">sendLimits · r${ops.revNum}</span>
            </div>
            <div class="diag-ops-rows">
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>每会话限频（分）</span><span class="diag-ops-hint">perChatMinute</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-pcm" value="${ops.perChatMinute}"><span class="diag-ops-unit">msg/min</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>每会话限频（时）</span><span class="diag-ops-hint">perChatHour</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-pch" value="${ops.perChatHour}"><span class="diag-ops-unit">msg/hr</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>单聊熔断窗口</span><span class="diag-ops-hint">chatBreakerMinutes</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-cbm" value="${ops.chatBreakerMinutes}"><span class="diag-ops-unit">min</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>全局限频（分）</span><span class="diag-ops-hint">globalMinute</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-gm" value="${ops.globalMinute}"><span class="diag-ops-unit">req/min</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>全局熔断窗口</span><span class="diag-ops-hint">globalBreakerMinutes</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-gbm" value="${ops.globalBreakerMinutes}"><span class="diag-ops-unit">min</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>系统告警节流</span><span class="diag-ops-hint">alertThrottleMinutes</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-atm" value="${ops.alertThrottleMinutes}"><span class="diag-ops-unit">min</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>主人提醒节流</span><span class="diag-ops-hint">ownerAlertThrottleMinutes</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-oatm" value="${ops.ownerAlertThrottleMinutes}"><span class="diag-ops-unit">min</span></div>
              </label>
              <div class="diag-ops-row">
                <div class="diag-ops-label"><span>推送主人告警</span><span class="diag-ops-hint">alertOwner · 异常触发时通知主人</span></div>
                <div class="diag-ops-ctrl"><button type="button" class="px-switch ${ops.alertOwner ? "is-on" : ""}" id="ops-al-owner-tog" aria-label="推送主人告警"></button></div>
              </div>
            </div>
          </section>
          <section class="fs-card diag-ops-card">
            <div class="fs-card-head">
              <span class="fs-card-title">夜间整理管线与数据保留</span>
              <span class="hw-sub-pill">UTC 19:30 / 北京 03:30</span>
            </div>
            <div class="diag-ops-rows">
              <div class="diag-ops-row">
                <div class="diag-ops-label"><span>夜间自动整理记忆</span><span class="diag-ops-hint">consolidate · 每日 03:30 执行</span></div>
                <div class="diag-ops-ctrl"><button type="button" class="px-switch ${ops.consolidateNightly ? "is-on" : ""}" id="ops-cons-tog" aria-label="夜间自动整理记忆"></button></div>
              </div>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>原文保留天数</span><span class="diag-ops-hint">rawDays · 硬上限 ${ops.rawHardMaxDays}d</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" max="${ops.rawHardMaxDays}" id="ops-rd" value="${ops.rawDays}"><span class="diag-ops-unit">days</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>原文硬上限</span><span class="diag-ops-hint">rawHardMaxDays</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-rhm" value="${ops.rawHardMaxDays}"><span class="diag-ops-unit">days</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>摘要保留天数</span><span class="diag-ops-hint">summaryDays</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-sd" value="${ops.summaryDays}"><span class="diag-ops-unit">days</span></div>
              </label>
              <label class="diag-ops-row">
                <div class="diag-ops-label"><span>审计日志保留</span><span class="diag-ops-hint">eventsDays</span></div>
                <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" id="ops-ed" value="${ops.eventsDays}"><span class="diag-ops-unit">days</span></div>
              </label>
            </div>
            <div class="diag-pipeline ${ops.consolidateNightly ? "" : "is-paused"}">
              <div class="diag-pipe-step"><span class="diag-pipe-idx">01</span><span class="diag-pipe-name">摘要归档</span><span class="diag-pipe-meta">&gt;${ops.rawDays}d</span></div>
              <div class="diag-pipe-step"><span class="diag-pipe-idx">02</span><span class="diag-pipe-name">精确去重</span><span class="diag-pipe-meta">幂等归一</span></div>
              <div class="diag-pipe-step"><span class="diag-pipe-idx">03</span><span class="diag-pipe-name">语义合并</span><span class="diag-pipe-meta">夜间聚类</span></div>
              <div class="diag-pipe-step"><span class="diag-pipe-idx">04</span><span class="diag-pipe-name">审计清理</span><span class="diag-pipe-meta">&gt;${ops.eventsDays}d</span></div>
            </div>
            ${
              threadEntries.length > 0
                ? `<div class="diag-thread-overrides">
                    <span class="mono muted" style="font-size:11px">会话独立覆盖 (${threadEntries.length})</span>
                    <div class="diag-thread-pills">
                      ${threadEntries
                        .map(
                          ([tKey, cfg]) =>
                            `<span class="hw-sub-pill">${escapeHtml(tKey)}: 原文 ${cfg.rawDays ?? ops.rawDays}d / 摘要 ${cfg.summaryDays ?? ops.summaryDays}d · ${cfg.consolidate === undefined ? "继承" : cfg.consolidate ? "整理" : "静默"}</span>`,
                        )
                        .join("")}
                    </div>
                  </div>`
                : `<div class="mono muted" style="font-size:11.5px">会话覆盖：暂无独立规则（所有会话继承全局保留策略）</div>`
            }
          </section>
        </div>
        <section class="fs-card diag-ops-card" style="margin-top:12px">
          <div class="fs-card-head">
            <span class="fs-card-title">沙箱保温与预启动（默认关闭，保留 3m 基线对照）</span>
            <span class="hw-sub-pill">sandbox lifecycle</span>
          </div>
          <div class="diag-ops-rows">
            <div class="diag-ops-row">
              <div class="diag-ops-label"><span>活动窗口延长保温</span><span class="diag-ops-hint">keepalive.enabled · 按近期工作区操作延长空闲停机</span></div>
              <div class="diag-ops-ctrl"><button type="button" class="px-switch ${ops.keepaliveEnabled ? "is-on" : ""}" id="ops-ka-tog" aria-label="活动窗口延长保温"></button></div>
            </div>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>保温空闲阈值</span><span class="diag-ops-hint">keepalive.idleMs（默认 10m，对照组 3m）</span></div>
              <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="3" max="30" id="ops-ka-idle" value="${ops.keepaliveIdleMin}"><span class="diag-ops-unit">min</span></div>
            </label>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>活跃判定窗口 / 最少操作</span><span class="diag-ops-hint">activeWindowMs · minRecentOps</span></div>
              <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" max="60" id="ops-ka-win" value="${ops.keepaliveWindowMin}"><span class="diag-ops-unit">min</span><input class="px-input diag-ops-num" type="number" min="1" max="20" id="ops-ka-ops" value="${ops.keepaliveMinOps}"><span class="diag-ops-unit">ops</span></div>
            </label>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>单次上限与额外时长预算</span><span class="diag-ops-hint">maxConsecutiveExtensions · maxExtraRuntimeMs</span></div>
              <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" max="20" id="ops-ka-ext" value="${ops.keepaliveMaxExt}"><span class="diag-ops-unit">次</span><input class="px-input diag-ops-num" type="number" min="1" max="120" id="ops-ka-bud" value="${ops.keepaliveBudgetMin}"><span class="diag-ops-unit">min</span></div>
            </label>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>保温适用存储</span><span class="diag-ops-hint">keepalive.storageScope</span></div>
              <div class="diag-ops-ctrl"><select class="px-select" id="ops-ka-scope"><option value="all" ${ops.keepaliveScope === "all" ? "selected" : ""}>all</option><option value="layerfs" ${ops.keepaliveScope === "layerfs" ? "selected" : ""}>layerfs</option></select></div>
            </label>
            <div class="diag-ops-row">
              <div class="diag-ops-label"><span>推理期定向预启动</span><span class="diag-ops-hint">prewarm.enabled · 仅对已授权目标非阻塞启动</span></div>
              <div class="diag-ops-ctrl"><button type="button" class="px-switch ${ops.prewarmEnabled ? "is-on" : ""}" id="ops-pw-tog" aria-label="推理期定向预启动"></button></div>
            </div>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>预热保持与凭据 TTL</span><span class="diag-ops-hint">prewarm.idleMs · credentialTtlMs</span></div>
              <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="30" max="300" id="ops-pw-idle" value="${ops.prewarmIdleSec}"><span class="diag-ops-unit">s</span><input class="px-input diag-ops-num" type="number" min="3" max="120" id="ops-pw-ttl" value="${ops.prewarmTtlMin}"><span class="diag-ops-unit">min</span></div>
            </label>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>并发上限、冷却与预算</span><span class="diag-ops-hint">maxConcurrency · cooldownMs · maxExtraRuntimeMs</span></div>
              <div class="diag-ops-ctrl"><input class="px-input diag-ops-num" type="number" min="1" max="4" id="ops-pw-conc" value="${ops.prewarmConcurrency}"><span class="diag-ops-unit">并发</span><input class="px-input diag-ops-num" type="number" min="5" max="900" id="ops-pw-cd" value="${ops.prewarmCooldownSec}"><span class="diag-ops-unit">s</span><input class="px-input diag-ops-num" type="number" min="1" max="60" id="ops-pw-bud" value="${ops.prewarmBudgetMin}"><span class="diag-ops-unit">min</span></div>
            </label>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>预启动适用存储</span><span class="diag-ops-hint">prewarm.storageScope</span></div>
              <div class="diag-ops-ctrl"><select class="px-select" id="ops-pw-scope"><option value="all" ${ops.prewarmScope === "all" ? "selected" : ""}>all</option><option value="layerfs" ${ops.prewarmScope === "layerfs" ? "selected" : ""}>layerfs</option></select></div>
            </label>
            <div class="diag-ops-row">
              <div class="diag-ops-label"><span>Bash 单次内联提交（exec+commit）</span><span class="diag-ops-hint">sandbox.inlineCommit · 关闭可切回双调用以便实验对照</span></div>
              <div class="diag-ops-ctrl"><button type="button" class="px-switch ${ops.inlineCommit ? "is-on" : ""}" id="ops-inline-commit-tog" aria-label="Bash 单次内联提交"></button></div>
            </div>
            <label class="diag-ops-row">
              <div class="diag-ops-label"><span>scratch 容器规格（下一次冷启动生效）</span><span class="diag-ops-hint">sandbox.scratchInstance · 切换前请先停止当前容器或新建工作区</span></div>
              <div class="diag-ops-ctrl"><select class="px-select" id="ops-scratch-inst"><option value="lite" ${ops.scratchInstance === "lite" ? "selected" : ""}>lite (256 MiB)</option><option value="basic" ${ops.scratchInstance === "basic" ? "selected" : ""}>basic (1 GiB)</option></select></div>
            </label>
          </div>
        </section>
        <div class="diag-ops-bar">
          <span class="mono muted" style="font-size:12px">配额修订 r${ops.revNum} · 覆盖 ${threadEntries.length} 个会话</span>
          <button type="submit" class="px-btn accent" id="ops-save-btn">保存配置</button>
        </div>
      </form>
    </div>`;
}

export function renderDiag(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  const dg = state.diag;
  const bodyHTML =
    dg.subtab === "health"
      ? renderHealthTab(state)
      : dg.subtab === "policy"
        ? renderPolicyTab(state)
        : dg.subtab === "alerts"
          ? renderAlertsTab(state)
          : renderOpsTab(state);

  const probeBtn = dg.subtab === "health" ? `<button type="button" class="px-btn sm accent" id="diag-probe">${dg.probing ? "…" : "巡检"}</button>` : "";
  setHtml(
    el,
    `
    ${stageHeaderHTML("diag", state, probeBtn, subtabsHTML([["health", "健康"], ["policy", "权限"], ["alerts", "告警"], ["ops", "配额"]], dg.subtab, "data-dtab"))}
    ${bodyHTML}
    ${stageJouleFootHTML("diag", [{ label: "异常聚合", prompt: "ops_logs 聚合", reply: `${dg.logs.filter((l) => l.level === "ERROR").length} 条 ERROR · ${dg.alerts.filter((a) => a.status === "unacked").length} 未确认告警` }], ctx.replies)}`,
  );

  el.querySelectorAll<HTMLElement>("[data-dtab]").forEach((tabEl) =>
    tabEl.addEventListener("click", () => ctx.setSubtab("diag", tabEl.dataset.dtab!)),
  );

  if (dg.subtab === "health") {
    el.querySelectorAll<HTMLElement>("[data-diag-sub]").forEach((subEl) =>
      subEl.addEventListener("click", () => {
        const nextSub = subEl.dataset.diagSub ?? "";
        dg.logSub = nextSub === "" ? "" : dg.logSub === nextSub ? "" : nextSub;
        dg.selectedCompKey = dg.logSub || null;
        dg.logPage = 1;
        ctx.refresh();
      }),
    );
    el.querySelector("#diag-clr-sub")?.addEventListener("click", () => {
      dg.logSub = "";
      dg.selectedCompKey = null;
      dg.logPage = 1;
      ctx.refresh();
    });
    el.querySelector<HTMLInputElement>("#diag-log-q")?.addEventListener("input", (e) => {
      dg.logQuery = (e.target as HTMLInputElement).value;
      dg.logPage = 1;
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-log-lv]").forEach((lvEl) =>
      lvEl.addEventListener("click", () => {
        dg.logLevel = lvEl.dataset.logLv as D7State["diag"]["logLevel"];
        dg.logPage = 1;
        void ctx.sync.loadLogs();
      }),
    );
    el.querySelector("#diag-pg-prev")?.addEventListener("click", () => {
      dg.logPage = Math.max(1, dg.logPage - 1);
      ctx.refresh();
    });
    el.querySelector("#diag-pg-next")?.addEventListener("click", () => {
      dg.logPage += 1;
      ctx.refresh();
    });
    el.querySelector("#diag-probe")?.addEventListener("click", () => {
      if (dg.probing) return;
      dg.probing = true;
      dg.sweepIdx = 0;
      ctx.refresh();
      const step = () => {
        if (!ctx.isModuleActive("diag")) {
          dg.probing = false;
          dg.sweepIdx = -1;
          return;
        }
        dg.sweepIdx += 1;
        if (dg.sweepIdx < 9) {
          ctx.refresh();
          setTimeout(step, 55);
        } else {
          dg.probing = false;
          dg.sweepIdx = -1;
          ctx.pulseCore();
          void ctx.sync.probeHealth();
        }
      };
      setTimeout(step, 55);
    });
  } else if (dg.subtab === "policy") {
    const pol = dg.policy;
    el.querySelector<HTMLSelectElement>("#pol-cat")?.addEventListener("change", (e) => {
      pol.category = (e.target as HTMLSelectElement).value;
      ctx.refresh();
    });
    el.querySelector<HTMLInputElement>("#pol-q")?.addEventListener("input", (e) => {
      pol.query = (e.target as HTMLInputElement).value;
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-pol]").forEach((polEl) =>
      polEl.addEventListener("click", () => {
        const scope = polEl.dataset.pol;
        const id = polEl.dataset.polId;
        if (!id || (scope !== "bg" && scope !== "ext")) return;
        const arr = scope === "bg" ? pol.draft.background : pol.draft.external;
        const next = arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id];
        if (scope === "bg") pol.draft.background = next;
        else pol.draft.external = next;
        ctx.refresh();
      }),
    );
    el.querySelector("#pol-preset-default")?.addEventListener("click", () => {
      pol.draft.background = dg.policyCatalog.filter((c) => !c.bgLocked && c.defaultBg).map((c) => c.id);
      pol.draft.external = dg.policyCatalog.filter((c) => !c.extLocked && c.defaultExt).map((c) => c.id);
      ctx.refresh();
    });
    el.querySelector("#pol-preset-strict")?.addEventListener("click", () => {
      pol.draft.background = [];
      pol.draft.external = [...STRICT_EXTERNAL_CAPS];
      ctx.refresh();
    });
    el.querySelector("#pol-save")?.addEventListener("click", (e) => {
      ctx.burst(e.currentTarget as Element);
      void ctx.sync.saveToolPolicy();
    });
  } else if (dg.subtab === "alerts") {
    el.querySelectorAll<HTMLElement>("[data-al-filter]").forEach((fEl) =>
      fEl.addEventListener("click", () => {
        alertStatusFilter = (fEl.dataset.alFilter as typeof alertStatusFilter) || "all";
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-al-sel]").forEach((cardEl) =>
      cardEl.addEventListener("click", () => {
        dg.selectedAlertId = cardEl.dataset.alSel!;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-al-act]").forEach((actEl) =>
      actEl.addEventListener("click", (e) => {
        e.stopPropagation();
        const dec = actEl.dataset.alAct;
        const id = actEl.dataset.alId;
        if (id && (dec === "ack" || dec === "resolve")) void ctx.sync.decideAlert(id, dec);
      }),
    );
    el.querySelector("#diag-al-mute")?.addEventListener("click", () => {
      dg.opsSettings.alertOwner = !dg.opsSettings.alertOwner;
      void ctx.sync.saveOpsSettings();
    });
    el.querySelectorAll<HTMLElement>("[data-al-nav]").forEach((navEl) =>
      navEl.addEventListener("click", () => {
        const threadKey = navEl.dataset.alNav || "owner";
        ctx.navigate("chat", null, { thread: threadKey });
      }),
    );
  } else {
    el.querySelector("#ops-cons-tog")?.addEventListener("click", () => {
      dg.opsSettings.consolidateNightly = !dg.opsSettings.consolidateNightly;
      ctx.refresh();
    });
    el.querySelector("#ops-al-owner-tog")?.addEventListener("click", () => {
      dg.opsSettings.alertOwner = !dg.opsSettings.alertOwner;
      ctx.refresh();
    });
    el.querySelector("#ops-ka-tog")?.addEventListener("click", () => {
      dg.opsSettings.keepaliveEnabled = !dg.opsSettings.keepaliveEnabled;
      ctx.refresh();
    });
    el.querySelector("#ops-pw-tog")?.addEventListener("click", () => {
      dg.opsSettings.prewarmEnabled = !dg.opsSettings.prewarmEnabled;
      ctx.refresh();
    });
    el.querySelector("#ops-inline-commit-tog")?.addEventListener("click", () => {
      dg.opsSettings.inlineCommit = !dg.opsSettings.inlineCommit;
      ctx.refresh();
    });
    el.querySelector("#ops-set-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const ops = dg.opsSettings;
      ops.perChatMinute = Number(el.querySelector<HTMLInputElement>("#ops-pcm")?.value) || ops.perChatMinute;
      ops.perChatHour = Number(el.querySelector<HTMLInputElement>("#ops-pch")?.value) || ops.perChatHour;
      ops.chatBreakerMinutes = Number(el.querySelector<HTMLInputElement>("#ops-cbm")?.value) || ops.chatBreakerMinutes;
      ops.globalMinute = Number(el.querySelector<HTMLInputElement>("#ops-gm")?.value) || ops.globalMinute;
      ops.globalBreakerMinutes = Number(el.querySelector<HTMLInputElement>("#ops-gbm")?.value) || ops.globalBreakerMinutes;
      ops.alertThrottleMinutes = Number(el.querySelector<HTMLInputElement>("#ops-atm")?.value) || ops.alertThrottleMinutes;
      ops.ownerAlertThrottleMinutes = Number(el.querySelector<HTMLInputElement>("#ops-oatm")?.value) || ops.ownerAlertThrottleMinutes;
      ops.rawDays = Number(el.querySelector<HTMLInputElement>("#ops-rd")?.value) || ops.rawDays;
      ops.rawHardMaxDays = Number(el.querySelector<HTMLInputElement>("#ops-rhm")?.value) || ops.rawHardMaxDays;
      ops.summaryDays = Number(el.querySelector<HTMLInputElement>("#ops-sd")?.value) || ops.summaryDays;
      ops.eventsDays = Number(el.querySelector<HTMLInputElement>("#ops-ed")?.value) || ops.eventsDays;
      ops.keepaliveIdleMin = Number(el.querySelector<HTMLInputElement>("#ops-ka-idle")?.value) || ops.keepaliveIdleMin;
      ops.keepaliveWindowMin = Number(el.querySelector<HTMLInputElement>("#ops-ka-win")?.value) || ops.keepaliveWindowMin;
      ops.keepaliveMinOps = Number(el.querySelector<HTMLInputElement>("#ops-ka-ops")?.value) || ops.keepaliveMinOps;
      ops.keepaliveMaxExt = Number(el.querySelector<HTMLInputElement>("#ops-ka-ext")?.value) || ops.keepaliveMaxExt;
      ops.keepaliveBudgetMin = Number(el.querySelector<HTMLInputElement>("#ops-ka-bud")?.value) || ops.keepaliveBudgetMin;
      ops.keepaliveScope = el.querySelector<HTMLSelectElement>("#ops-ka-scope")?.value === "layerfs" ? "layerfs" : "all";
      ops.prewarmIdleSec = Number(el.querySelector<HTMLInputElement>("#ops-pw-idle")?.value) || ops.prewarmIdleSec;
      ops.prewarmTtlMin = Number(el.querySelector<HTMLInputElement>("#ops-pw-ttl")?.value) || ops.prewarmTtlMin;
      ops.prewarmConcurrency = Number(el.querySelector<HTMLInputElement>("#ops-pw-conc")?.value) || ops.prewarmConcurrency;
      ops.prewarmCooldownSec = Number(el.querySelector<HTMLInputElement>("#ops-pw-cd")?.value) || ops.prewarmCooldownSec;
      ops.prewarmBudgetMin = Number(el.querySelector<HTMLInputElement>("#ops-pw-bud")?.value) || ops.prewarmBudgetMin;
      ops.prewarmScope = el.querySelector<HTMLSelectElement>("#ops-pw-scope")?.value === "layerfs" ? "layerfs" : "all";
      ops.scratchInstance = el.querySelector<HTMLSelectElement>("#ops-scratch-inst")?.value === "basic" ? "basic" : "lite";
      void ctx.sync.saveOpsSettings();
    });
  }
}
