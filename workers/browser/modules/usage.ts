import type { D7State, RequestItem, TraceViewMode, UsageBucketBar, UsageModelStat } from "../d7-state";
import {
  PAGE_SIZE,
  downloadBlob,
  emptyPlateHTML,
  escapeHtml,
  fsHeroMetricHTML,
  pagerHTML,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";
import {
  bindTraceFormatInteractions,
  renderContextMessageView,
  renderSystemPromptView,
  renderViewModeToggle,
} from "./trace-format";

const SEG_COLORS = ["#07bbd1", "#a8feff", "#fcdf00", "#e0489a", "#6b7a94"] as const;
const TOOL_DISPLAY_LIMIT = 8;
const isSelectableModel = (model: string) => !!model && model !== "—";

const PURPOSE_META: Record<string, { label: string; tone: string }> = {
  conversation: { label: "主会话", tone: "conv" },
  subagent: { label: "子任务", tone: "sub" },
  background: { label: "后台", tone: "bg" },
  compaction: { label: "压缩", tone: "cmp" },
};

function fmtCompact(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
  return String(Math.round(val));
}

function fmtLatency(ms: number): string {
  if (ms <= 0) return "<1ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function fmtCost(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return "—";
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function deriveModels(requests: readonly RequestItem[]): UsageModelStat[] {
  const grouped = new Map<string, UsageModelStat>();
  for (const r of requests) {
    const cur = grouped.get(r.model) ?? { model: r.model, requests: 0, inputTokens: 0, outputTokens: 0, costUsd: null, costMeasured: 0 };
    cur.requests += 1;
    cur.inputTokens += r.inTok;
    cur.outputTokens += r.outTok;
    if (r.costUsd !== null && Number.isFinite(r.costUsd)) {
      cur.costUsd = (cur.costUsd ?? 0) + r.costUsd;
      cur.costMeasured = (cur.costMeasured ?? 0) + 1;
    }
    grouped.set(r.model, cur);
  }
  return [...grouped.values()];
}

function buildSteppedWaveformSvg(bars: readonly UsageBucketBar[], selectedBucket: string | null): string {
  const width = 800;
  const height = 74;
  const padTop = 8;
  const padBottom = 6;
  const plotH = height - padTop - padBottom;
  const count = Math.max(1, bars.length);
  const stepW = width / count;
  const maxVal = Math.max(1, ...bars.map((b) => b.inT + b.outT));

  const points: string[] = [];
  const areaPoints: string[] = [`0,${height}`];
  const markers: string[] = [];

  bars.forEach((b, idx) => {
    const tok = b.inT + b.outT;
    const ratio = tok > 0 ? Math.max(0.08, tok / maxVal) : b.v > 0 ? b.v / 8 : 0.02;
    const y = Number((padTop + plotH * (1 - ratio)).toFixed(1));
    const x0 = Number((idx * stepW).toFixed(1));
    const x1 = Number(((idx + 1) * stepW).toFixed(1));
    const cx = Number(((x0 + x1) / 2).toFixed(1));

    points.push(`${x0},${y}`, `${x1},${y}`);
    areaPoints.push(`${x0},${y}`, `${x1},${y}`);

    if (tok > 0 || b.v > 0) {
      const isSelected = selectedBucket === b.l;
      const fill = isSelected ? "#a8feff" : ratio >= 0.75 ? "#fcdf00" : "#07bbd1";
      markers.push(`<rect x="${(cx - 2.5).toFixed(1)}" y="${(y - 2.5).toFixed(1)}" width="5" height="5" fill="${fill}"></rect>`);
    }
  });

  areaPoints.push(`${width},${height}`);

  const gridLines = [0.25, 0.5, 0.75]
    .map((g) => {
      const gy = (padTop + plotH * g).toFixed(1);
      return `<line x1="0" y1="${gy}" x2="${width}" y2="${gy}" stroke="rgba(136,148,170,0.12)" stroke-width="1" stroke-dasharray="4 4"></line>`;
    })
    .join("");

  return `<svg class="u-wave-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
    ${gridLines}
    <polygon points="${areaPoints.join(" ")}" fill="rgba(7,187,209,0.14)"></polygon>
    <polyline points="${points.join(" ")}" fill="none" stroke="#07bbd1" stroke-width="2" stroke-linejoin="miter"></polyline>
    ${markers.join("")}
  </svg>`;
}

function buildTranscriptHTML(ioText: string): string {
  const raw = String(ioText || "").trim();
  if (!raw) return `<div class="u-turn-msg"><div class="u-turn-text muted">（无输入输出文本）</div></div>`;

  const lines = raw.split("\n");
  const blocks: { role: string; lines: string[] }[] = [];
  for (const line of lines) {
    const match = /^\[([a-zA-Z0-9_:-]+)\]\s*(.*)$/.exec(line);
    if (match) {
      blocks.push({ role: match[1]!.toLowerCase(), lines: [match[2] ?? ""] });
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1]!.lines.push(line);
    } else {
      blocks.push({ role: "trace", lines: [line] });
    }
  }

  return blocks
    .map((blk) => {
      const baseRole = blk.role.split(":")[0] || blk.role;
      const roleCls = baseRole === "user" ? "is-user" : baseRole === "assistant" ? "is-assistant" : "";
      const roleLabel = blk.role === "trace" ? "摘要" : blk.role.toUpperCase();
      const bodyText = blk.lines.join("\n").trim();
      return `<div class="u-turn-msg ${roleCls}"><span class="u-turn-role">${escapeHtml(roleLabel)}</span><div class="u-turn-text${bodyText ? "" : " muted"}">${escapeHtml(bodyText || "（仅结构化调用 / 无文本正文）")}</div></div>`;
    })
    .join("");
}

function buildContextSnapshotHTML(
  item: RequestItem,
  snapshotOpen: boolean,
  snapshotLimit: number,
  viewMode: TraceViewMode,
): string {
  const msgs = item.contextMessages ?? [];
  const totalMsgs = Math.max(item.rawMessages, msgs.length);
  const limit = Math.max(20, snapshotLimit || 40);
  const sliceStart = Math.max(0, msgs.length - limit);
  const sliced = msgs.slice(sliceStart);
  const hiddenCaptured = sliceStart;
  const omittedCapture = Math.max(0, item.rawMessages - msgs.length);

  const listHTML = sliced
    .map((m, idx) => {
      const roleLabel = `${m.role}${m.toolName ? `:${m.toolName}` : ""}`.toUpperCase();
      const roleCls = m.role === "user" ? "is-user" : m.role === "assistant" ? "is-assistant" : "";
      const bodyHTML = renderContextMessageView(m, `usage-ctx-${item.id}-${sliceStart + idx}`, viewMode, 600);
      return `<div class="u-ctx-msg ${roleCls}">
        <div class="u-ctx-msg-head"><span class="u-turn-role">#${sliceStart + idx + 1} · ${escapeHtml(roleLabel)}</span>${m.chars ? `<span class="mono muted" style="font-size:10px">${m.chars} chars</span>` : ""}</div>
        ${bodyHTML}
      </div>`;
    })
    .join("");

  const sysChars = item.systemChars ?? item.system.length;
  return `
    <details class="fs-drawer" id="u-ctx-drawer" ${snapshotOpen ? "open" : ""}>
      <summary>上下文快照 · ${totalMsgs} 消息</summary>
      <div class="fs-drawer-body">
        <div class="u-ctx-sec-head">
          <span class="u-ctx-sec-lbl">SYSTEM PROMPT · ${sysChars.toLocaleString("en-US")} 字符</span>
          ${renderViewModeToggle(viewMode, "data-usage-snap-mode")}
        </div>
        ${renderSystemPromptView({
          idPrefix: `usage-sys-${item.id}`,
          text: item.system,
          chars: sysChars,
          truncated: Boolean(item.systemTruncated),
          sections: item.systemSections,
          mode: viewMode,
          compact: true,
        })}
        ${
          msgs.length > 0
            ? `<div class="u-ctx-meta">
                <span>已捕获最近 ${msgs.length} 条${omittedCapture > 0 ? `（另有 ${omittedCapture} 条更早消息未入快照）` : ""} · 当前展示 ${sliced.length} 条</span>
                ${hiddenCaptured > 0 ? `<button type="button" class="px-btn sm" id="u-ctx-more">加载更早消息 (+${Math.min(40, hiddenCaptured)})</button>` : ""}
              </div>
              <div class="u-ctx-list">${listHTML}</div>`
            : item.rawMessages > 0
              ? `<div class="mono muted" style="font-size:11.5px">共 ${item.rawMessages} 条消息；当前详情为精简元数据视图</div>`
              : ""
        }
      </div>
    </details>`;
}

function buildReaderHTML(
  item: RequestItem | null,
  snapshotOpen: boolean,
  snapshotLimit: number,
  viewMode: TraceViewMode,
  expandedToolsReqId: string | null,
): string {
  if (!item) {
    return emptyPlateHTML("EMPTY", "无匹配请求", "调整周期或筛选条件以查看对话转录与令牌分布");
  }
  const isErr = item.status === "error" || item.status === "failed";
  const pMeta = PURPOSE_META[item.purpose] ?? { label: item.purpose, tone: "bg" };
  const uncachedIn = Math.max(0, item.inTok - item.cacheRead);
  const totalTok = Math.max(1, uncachedIn + item.cacheRead + item.outTok);
  const inPct = ((uncachedIn / totalTok) * 100).toFixed(1);
  const cachePct = ((item.cacheRead / totalTok) * 100).toFixed(1);
  const outPct = ((item.outTok / totalTok) * 100).toFixed(1);
  const toolCounts = new Map<string, number>();
  for (const tool of item.tools) toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1);
  const toolEntries = [...toolCounts.entries()];
  const toolsOpen = expandedToolsReqId === item.id;
  const visibleTools = toolsOpen ? toolEntries : toolEntries.slice(0, TOOL_DISPLAY_LIMIT);
  const toolsSection = item.tools.length
    ? `<section class="u-tools-section">
        <div class="u-tools-head">
          <span class="u-ctx-sec-lbl">本请求调用工具</span>
          ${toolEntries.length > TOOL_DISPLAY_LIMIT ? `<button type="button" class="px-btn sm" data-usage-tools-toggle aria-expanded="${toolsOpen ? "true" : "false"}">${toolsOpen ? "收起" : `展开其余 ${toolEntries.length - TOOL_DISPLAY_LIMIT} 项`}</button>` : ""}
        </div>
        <div class="hw-chip-list" data-usage-tools-list>${visibleTools.map(([name, count]) => `<span class="hw-sub-pill">${escapeHtml(count > 1 ? `${name} ×${count}` : name)}</span>`).join("")}</div>
      </section>`
    : "";

  return `
    <div class="fs-card-head">
      <div class="u-reader-head-left">
        <span class="p-pip ${item.status === "done" ? "" : item.status === "aborted" ? "amber" : "red"}"></span>
        <span class="u-reader-model">${escapeHtml(item.model)}</span>
        <span class="u-purpose-tag is-${pMeta.tone}">${escapeHtml(pMeta.label)}</span>
        <span class="mono muted" style="font-size:11.5px">${escapeHtml(item.at)} · ${escapeHtml(item.thread)}${item.actor !== "thread" ? `/${escapeHtml(item.actor)}` : ""}</span>
      </div>
      <div class="u-reader-actions">
        ${!item.detailLoaded ? `<button type="button" class="px-btn sm" data-req-load="${escapeHtml(item.id)}">拉取详情</button>` : ""}
        ${item.turnId ? `<button type="button" class="px-btn sm" data-req-locate data-req-locate-thread="${escapeHtml(item.thread)}" data-req-locate-turn="${escapeHtml(item.turnId)}">定位对话 →</button>` : ""}
        <button type="button" class="px-btn sm accent" data-req-otlp="${escapeHtml(item.id)}">↓ OTLP</button>
      </div>
    </div>
    <div class="u-breakdown">
      <div class="u-breakdown-bar" aria-hidden="true">
        ${uncachedIn > 0 ? `<span class="u-breakdown-seg is-in" style="width:${inPct}%"></span>` : ""}
        ${item.cacheRead > 0 ? `<span class="u-breakdown-seg is-cache" style="width:${cachePct}%"></span>` : ""}
        ${item.outTok > 0 ? `<span class="u-breakdown-seg is-out" style="width:${outPct}%"></span>` : ""}
      </div>
      <div class="u-breakdown-meta">
        <div class="u-breakdown-items">
          <span><i class="u-dot-in"></i>净输入 ${uncachedIn.toLocaleString("en-US")}</span>
          <span><i class="u-dot-cache"></i>缓存读 ${item.cacheRead.toLocaleString("en-US")}</span>
          <span><i class="u-dot-out"></i>输出 ${item.outTok.toLocaleString("en-US")}</span>
        </div>
        <span class="${isErr ? "u-req-status is-err" : ""}">TTFT ${fmtLatency(item.ttftMs)} · 耗时 ${fmtLatency(item.durMs)} · ${isErr ? escapeHtml(item.status) : item.costUsd === null ? "未定价" : fmtCost(item.costUsd)}</span>
      </div>
    </div>
    ${toolsSection}
    <div class="u-transcript">${buildTranscriptHTML(item.io)}</div>
    ${buildContextSnapshotHTML(item, snapshotOpen, snapshotLimit, viewMode)}`;
}

export function renderUsage(
  el: HTMLElement,
  state: D7State,
  ctx: ModCtx,
  prev: { totalIn: number; totalOut: number } | null = null,
): ModuleCommandMutator {
  const u = state.usage;
  const period = u.period;
  const bars = u.bars.length ? u.bars : [{ l: "当前", v: 0, inT: u.totalIn, outT: u.totalOut }];
  const activeBar = u.selectedBucket ? bars.find((b) => b.l === u.selectedBucket) : null;
  const f = u.filters;
  const filtered = u.requests.filter((r) => {
    if (f.errorsOnly && r.status !== "error" && r.status !== "aborted" && r.status !== "failed") return false;
    if (f.thread && r.thread !== f.thread) return false;
    if (f.model && r.model !== f.model) return false;
    if (f.purpose && r.purpose !== f.purpose) return false;
    if (f.status && r.status !== f.status) return false;
    if (u.selectedBucket && r.bucket !== u.selectedBucket && activeBar) return false;
    return true;
  });

  const rawIn = filtered.reduce((acc, r) => acc + r.inTok, 0);
  const rawOut = filtered.reduce((acc, r) => acc + r.outTok, 0);
  const totalIn = activeBar ? activeBar.inT : u.totalIn || rawIn;
  const totalOut = activeBar ? activeBar.outT : u.totalOut || rawOut;
  const cacheRead = activeBar
    ? filtered.reduce((acc, r) => acc + r.cacheRead, 0)
    : u.cacheReadTokens || filtered.reduce((acc, r) => acc + r.cacheRead, 0);
  const cacheDenom = activeBar ? rawIn : totalIn;
  const cacheRatio = !activeBar && u.cacheRatio > 0 ? u.cacheRatio : cacheDenom > 0 ? cacheRead / cacheDenom : 0;
  const cachePct =
    !activeBar && u.cachePct !== "—"
      ? u.cachePct
      : cacheDenom > 0
        ? `${(cacheRatio * 100).toFixed(1)}%`
        : "—";

  const bucketErrors = filtered.filter((r) => r.status === "error" || r.status === "failed").length;
  const failedCount = activeBar ? bucketErrors : u.failedCount || bucketErrors;
  const modelSource = activeBar || u.models.length === 0 ? deriveModels(filtered) : u.models;
  const sortedModels = [...modelSource].sort(
    (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
  );
  const modelReqSum = sortedModels.reduce((acc, m) => acc + m.requests, 0);
  const totalReqCount = activeBar ? filtered.length : modelReqSum || filtered.length;
  const totalModelTokens = Math.max(
    1,
    sortedModels.reduce((acc, m) => acc + m.inputTokens + m.outputTokens, 0),
  );
  let { costValue, costMeasured } = u;
  const costTotal = activeBar ? filtered.length : u.costRequests || totalReqCount;
  if (activeBar) {
    costValue = null;
    costMeasured = 0;
    for (const r of filtered) {
      if (r.costUsd === null || !Number.isFinite(r.costUsd)) continue;
      costValue = (costValue ?? 0) + r.costUsd;
      costMeasured += 1;
    }
  }
  const modelCount = `${sortedModels.length} 个模型`;
  let cost = "—";
  let costSub = modelCount;
  if (costTotal > 0) {
    if (costMeasured === 0 || costValue === null) {
      costSub = `未定价 · ${modelCount}`;
    } else {
      cost = fmtCost(costValue);
      if (costMeasured < costTotal) costSub = `仅已定价 ${costMeasured}/${costTotal} · ${modelCount}`;
    }
  }

  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (u.page > pages) u.page = pages;
  const pageItems = filtered.slice((u.page - 1) * PAGE_SIZE, u.page * PAGE_SIZE);
  const selectedReq = (u.expandedReqId ? filtered.find((r) => r.id === u.expandedReqId) : null) ?? pageItems[0] ?? null;

  const threadKeys = [
    ...new Set([
      "owner",
      ...state.chat.threads.map((t) => t.key),
      ...u.requests.map((r) => r.thread),
      ...(f.thread ? [f.thread] : []),
    ]),
  ];
  const uniqueModels = [
    ...new Set([
      ...u.choices,
      ...u.models.map((m) => m.model),
      ...u.requests.map((r) => r.model),
      f.model,
    ]),
  ].filter(isSelectableModel);

  const waveHitsHTML = bars
    .map((b) => {
      const isSelected = u.selectedBucket === b.l;
      const isDim = Boolean(u.selectedBucket && !isSelected);
      const titleText = `${b.l} · IN ${b.inT.toLocaleString("en-US")} / OUT ${b.outT.toLocaleString("en-US")}`;
      return `<button type="button" class="u-wave-hit ${isSelected ? "is-selected" : ""} ${isDim ? "is-dim" : ""}" data-usage-bar="${escapeHtml(b.l)}" title="${escapeHtml(titleText)}" aria-label="${escapeHtml(titleText)}"></button>`;
    })
    .join("");

  const waveAxisHTML = bars
    .map((b, idx) => {
      const isOn = u.selectedBucket === b.l || idx === bars.length - 1;
      return `<span class="u-wave-tick ${isOn ? "is-on" : ""}">${escapeHtml(b.l)}</span>`;
    })
    .join("");

  const segSlicesHTML =
    sortedModels.length === 0
      ? ""
      : sortedModels
          .map((m, idx) => {
            const mTok = m.inputTokens + m.outputTokens;
            const pct = Math.max(2, (mTok / totalModelTokens) * 100);
            const color = SEG_COLORS[idx % SEG_COLORS.length]!;
            return `<span class="u-seg-slice" style="width:${pct.toFixed(1)}%;--seg-c:${color}" title="${escapeHtml(m.model)} · ${fmtCompact(mTok)}"></span>`;
          })
          .join("");

  const segLegendHTML =
    sortedModels.length === 0
      ? `<span class="muted">暂无模型分布数据</span>`
      : sortedModels
          .slice(0, 5)
          .map((m, idx) => {
            const mTok = m.inputTokens + m.outputTokens;
            const sharePct = Math.round((mTok / totalModelTokens) * 100);
            const color = SEG_COLORS[idx % SEG_COLORS.length]!;
            const pick = isSelectableModel(m.model) ? `data-model-pick="${escapeHtml(m.model)}"` : "disabled";
            return `<button type="button" class="u-seg-item ${f.model && f.model === m.model ? "is-on" : ""}" ${pick} style="--seg-c:${color}">
              <span class="u-seg-swatch"></span>
              <span class="u-seg-name">${escapeHtml(m.model || "—")}</span>
              <span>${sharePct}% · ${fmtCompact(mTok)}</span>
            </button>`;
          })
          .join("");

  const peakBucketTok = Math.max(0, ...bars.map((b) => b.inT + b.outT));
  const waveStatus = activeBar
    ? `${escapeHtml(activeBar.l)} · ${fmtCompact(activeBar.inT)} IN / ${fmtCompact(activeBar.outT)} OUT`
    : `${period.toUpperCase()} 脉冲峰值 ${fmtCompact(peakBucketTok)}`;

  const listItemsHTML =
    pageItems.length === 0
      ? `<div class="u-req-item"><span class="muted" style="grid-column:1/-1">无匹配记录</span></div>`
      : pageItems
          .map((r) => {
            const isSelected = selectedReq?.id === r.id;
            const isErr = r.status === "error" || r.status === "failed";
            const totalReqTok = r.inTok + r.outTok;
            const statusHtml = !isErr && r.costUsd === null
              ? '<span title="未定价">—</span>'
              : `<span>${isErr ? escapeHtml(r.status) : fmtCost(r.costUsd)}</span>`;
            return `<button type="button" class="u-req-item ${isSelected ? "is-selected" : ""} ${isErr ? "is-err" : ""}" data-req-id="${escapeHtml(r.id)}">
              <span class="u-req-time">${escapeHtml(r.at)}</span>
              <span class="u-req-model" title="${escapeHtml(r.model)}">${escapeHtml(r.model)}</span>
              <span class="u-req-tok" title="IN ${r.inTok.toLocaleString("en-US")} / OUT ${r.outTok.toLocaleString("en-US")}">${fmtCompact(totalReqTok)}</span>
              <span class="u-req-status ${isErr ? "is-err" : ""}"><span class="p-pip ${r.status === "done" ? "" : r.status === "aborted" ? "amber" : "red"}"></span>${statusHtml}</span>
            </button>`;
          })
          .join("");

  setHtml(el, `
    ${stageHeaderHTML("usage", state)}
    <div class="fs-top-bar m-stagger" style="--row-i:1">
      <div class="u-top-left">
        <div class="px-seg">${([["24h", "24H"], ["7d", "7D"], ["30d", "30D"]] as const).map(([k, lbl]) => `<button type="button" class="px-seg-btn ${period === k ? "is-on" : ""}" data-per="${k}">${lbl}</button>`).join("")}</div>
        <button type="button" class="px-btn sm ${f.errorsOnly ? "danger" : ""}" id="u-err-only">异常</button>
        ${activeBar ? `<button type="button" class="m-tag" id="u-clr-bar"><span>${escapeHtml(activeBar.l)}</span><span>×</span></button>` : ""}
      </div>
      <div class="u-top-right">
        <select class="px-select" id="u-f-thread" aria-label="会话"><option value="">全部会话</option>${threadKeys.map((k) => `<option value="${escapeHtml(k)}" ${f.thread === k ? "selected" : ""}>${escapeHtml(k)}</option>`).join("")}</select>
        <select class="px-select" id="u-f-model" aria-label="模型"><option value="">全部模型</option>${uniqueModels.map((mod) => `<option value="${escapeHtml(mod)}" ${f.model === mod ? "selected" : ""}>${escapeHtml(mod)}</option>`).join("")}</select>
        <select class="px-select" id="u-f-purpose" aria-label="用途">${[["", "全部用途"], ["conversation", "主会话"], ["subagent", "子任务"], ["background", "后台"], ["compaction", "压缩"]].map(([v, l]) => `<option value="${v}" ${f.purpose === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <select class="px-select" id="u-f-status" aria-label="状态">${[["", "全部状态"], ["done", "完成"], ["error", "错误"], ["aborted", "取消"]].map(([v, l]) => `<option value="${v}" ${f.status === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <button type="button" class="px-btn sm accent" id="u-otlp">↓ OTLP</button>
      </div>
    </div>
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <section class="fs-hero u-osc-hero">
        <div class="u-hero-head">
          <div class="fs-hero-metrics u-hero-metrics">
            ${fsHeroMetricHTML("输入 Tokens", totalIn.toLocaleString("en-US"), `缓存读 ${fmtCompact(cacheRead)} · ${cachePct}`, "accent")}
            ${fsHeroMetricHTML("输出 Tokens", totalOut.toLocaleString("en-US"), `缓存命中 ${cachePct}`)}
            ${fsHeroMetricHTML("估算费用", cost, costSub, "amber")}
            ${fsHeroMetricHTML("请求数", totalReqCount.toLocaleString("en-US"), `失败 ${failedCount}`, failedCount > 0 ? "err" : "")}
          </div>
          <div class="u-hero-aside">${waveStatus}</div>
        </div>
        <div class="u-wave-wrap">
          <div class="u-wave-stage">
            ${buildSteppedWaveformSvg(bars, u.selectedBucket)}
            <div class="u-wave-hits" style="--u-bar-cols:${bars.length}">${waveHitsHTML}</div>
          </div>
          <div class="u-wave-axis" style="--u-bar-cols:${bars.length}">${waveAxisHTML}</div>
        </div>
        <div class="u-share-block">
          <div class="u-seg-bar" aria-label="模型分摊比例">${segSlicesHTML}</div>
          <div class="u-seg-legend">${segLegendHTML}</div>
        </div>
      </section>
      <div class="fs-split is-fill">
        <section class="fs-card u-list-card">
          <div class="fs-card-head">
            <span class="fs-card-title">请求明细</span>
            <span class="mono muted" style="font-size:11px">${total} 条</span>
          </div>
          <div class="u-req-list">${listItemsHTML}</div>
          ${pagerHTML("u-pg", u.page, total)}
        </section>
        <section class="fs-card u-reader-card">
          ${buildReaderHTML(selectedReq, u.snapshotOpen, u.snapshotLimit, u.snapshotViewMode, u.expandedToolsReqId)}
        </section>
      </div>
    </div>
    ${stageJouleFootHTML(
      "usage",
      [
        { label: "定位 429", prompt: "排查异常请求", reply: "已筛出错误状态请求", action: "inspect_err" },
        { label: "今日占比", prompt: "汇总 Token 占比", reply: `累计 In ${totalIn} / Out ${totalOut} · 缓存 ${cachePct}` },
      ],
      ctx.replies,
    )}`);

  const heroBigEls = el.querySelectorAll<HTMLElement>(".u-hero-metrics .fs-stat-big");
  const inCounterEl = heroBigEls[0] ?? null;
  const outCounterEl = heroBigEls[1] ?? null;
  if (inCounterEl) inCounterEl.id = "u-in";
  if (outCounterEl) outCounterEl.id = "u-out";
  ctx.springNum(inCounterEl, totalIn, (v) => Math.round(v).toLocaleString("en-US"), prev ? prev.totalIn : 0);
  ctx.springNum(outCounterEl, totalOut, (v) => Math.round(v).toLocaleString("en-US"), prev ? prev.totalOut : 0);

  el.querySelectorAll("[data-usage-bar]").forEach((barEl) =>
    barEl.addEventListener("click", () => {
      const lbl = barEl.getAttribute("data-usage-bar");
      u.selectedBucket = u.selectedBucket === lbl ? null : lbl;
      u.page = 1;
      renderUsage(el, state, ctx, { totalIn, totalOut });
      ctx.rehydrate("usage");
    }),
  );
  el.querySelector("#u-clr-bar")?.addEventListener("click", () => {
    u.selectedBucket = null;
    ctx.refresh();
  });
  el.querySelector("#u-err-only")?.addEventListener("click", () => {
    f.errorsOnly = !f.errorsOnly;
    u.page = 1;
    void ctx.sync.loadUsage();
  });
  el.querySelectorAll<HTMLElement>("[data-per]").forEach((periodEl) =>
    periodEl.addEventListener("click", () => {
      if (u.period === periodEl.dataset.per) return;
      u.period = periodEl.dataset.per as D7State["usage"]["period"];
      u.selectedBucket = null;
      void ctx.sync.loadUsage();
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-model-pick]").forEach((modelPickEl) =>
    modelPickEl.addEventListener("click", () => {
      const picked = modelPickEl.dataset.modelPick || "";
      f.model = f.model === picked ? "" : picked;
      u.page = 1;
      void ctx.sync.loadUsage();
    }),
  );
  for (const [filterSelector, key] of [
    ["#u-f-thread", "thread"],
    ["#u-f-model", "model"],
    ["#u-f-purpose", "purpose"],
    ["#u-f-status", "status"],
  ] as const) {
    el.querySelector<HTMLSelectElement>(filterSelector)?.addEventListener("change", (e) => {
      f[key] = (e.target as HTMLSelectElement).value;
      u.page = 1;
      void ctx.sync.loadUsage();
    });
  }
  el.querySelector("#u-pg-prev")?.addEventListener("click", () => {
    u.page = Math.max(1, u.page - 1);
    ctx.refresh();
  });
  el.querySelector("#u-pg-next")?.addEventListener("click", () => {
    u.page = Math.min(pages, u.page + 1);
    ctx.refresh();
  });
  el.querySelectorAll<HTMLElement>("[data-req-id], [data-req-load]").forEach((rowEl) =>
    rowEl.addEventListener("click", () => {
      const targetId = rowEl.dataset.reqId || rowEl.dataset.reqLoad;
      if (targetId) void ctx.sync.openRequestDetail(targetId);
    }),
  );
  const ctxDrawer = el.querySelector<HTMLDetailsElement>("#u-ctx-drawer");
  ctxDrawer?.addEventListener("toggle", () => {
    u.snapshotOpen = ctxDrawer.open;
  });
  const toolsToggle = el.querySelector<HTMLButtonElement>("[data-usage-tools-toggle]");
  toolsToggle?.addEventListener("click", () => {
    if (!selectedReq) return;
    u.expandedToolsReqId = u.expandedToolsReqId === selectedReq.id ? null : selectedReq.id;
    renderUsage(el, state, ctx, { totalIn, totalOut });
    ctx.rehydrate("usage");
  });
  el.querySelector("#u-ctx-more")?.addEventListener("click", () => {
    u.snapshotOpen = true;
    u.snapshotLimit = (u.snapshotLimit || 40) + 40;
    renderUsage(el, state, ctx, { totalIn, totalOut });
    ctx.rehydrate("usage");
  });
  el.querySelectorAll<HTMLElement>("[data-usage-snap-mode]").forEach((btn) =>
    btn.addEventListener("click", () => {
      u.snapshotOpen = true;
      u.snapshotViewMode = btn.dataset.usageSnapMode === "raw" ? "raw" : "styled";
      renderUsage(el, state, ctx, { totalIn, totalOut });
      ctx.rehydrate("usage");
    }),
  );
  bindTraceFormatInteractions(el);
  el.querySelectorAll<HTMLElement>("[data-req-locate]").forEach((locateEl) =>
    locateEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const thread = locateEl.dataset.reqLocateThread || "";
      const turnId = locateEl.dataset.reqLocateTurn || "";
      if (turnId) void ctx.sync.openTurnTrace(turnId, thread || undefined);
      ctx.navigate("chat", null, { thread, turnId });
    }),
  );
  el.querySelectorAll("[data-req-otlp], #u-otlp").forEach((exportEl) =>
    exportEl.addEventListener("click", (e) => {
      e.stopPropagation();
      ctx.burst(exportEl);
      ctx.pulseCore();
      const reqId = exportEl.getAttribute("data-req-otlp");
      const targetReq = reqId ? u.requests.find((item) => item.id === reqId) : null;
      const payload = targetReq ? [targetReq] : filtered.slice(0, 5);
      downloadBlob("usage-trace.otlp.json", JSON.stringify(payload, null, 2), "application/json");
      ctx.toast("已导出 OTLP");
    }),
  );

  return (cmd) => {
    if (cmd === "inspect_err" || cmd.includes("429") || cmd.includes("异常")) {
      f.errorsOnly = true;
      u.page = 1;
      const errReq = u.requests.find((r) => r.status === "error" || r.status === "failed");
      if (errReq) void ctx.sync.openRequestDetail(errReq.id);
      else void ctx.sync.loadUsage();
      return errReq ? `已展开 ${errReq.id.slice(0, 8)} (${errReq.status})` : "已筛出错误请求";
    }
    return undefined;
  };
}
