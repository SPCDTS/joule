import type {
  D7State,
  TraceSpanDetailEntry,
  TraceSpanModelDetail,
  TraceSpanToolDetail,
  TurnSpanItem,
  TurnTraceItem,
} from "../d7-state";
import { escapeHtml } from "./shared";

function formatTokens(raw: number): string {
  const n = Math.max(0, Number(raw) || 0);
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatDuration(ms: number): string {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

function formatCost(usd: number): string {
  const n = Math.max(0, Number(usd) || 0);
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function shortId(id: string, len = 10): string {
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

const DETAIL_UUID_RE = /^[0-9a-f-]{36}$/;

const PURPOSE_LABELS: Record<string, string> = {
  conversation: "对话",
  background: "后台",
  subagent: "子任务",
  compaction: "压缩",
};

export function isSpanDetailFetchable(span: TurnSpanItem | null): span is TurnSpanItem & { kind: "model" | "tool" } {
  return Boolean(span && (span.kind === "model" || span.kind === "tool") && DETAIL_UUID_RE.test(span.id));
}

export function isSpanIssue(span: TurnSpanItem): boolean {
  if (span.status === "error" || span.status === "failed") return true;
  if (!span.detail || typeof span.detail !== "object" || Array.isArray(span.detail)) return false;
  if (!("cancellation" in span.detail)) return false;
  const cancel = span.detail.cancellation;
  if (!cancel || typeof cancel !== "object" || Array.isArray(cancel)) return false;
  const confirmation = "confirmation" in cancel ? cancel.confirmation : undefined;
  const mayHaveSideEffects = "mayHaveSideEffects" in cancel ? cancel.mayHaveSideEffects : undefined;
  return confirmation === "unknown" || mayHaveSideEffects === true;
}

export function resolveSelectedSpan(trace: TurnTraceItem, ch: D7State["chat"]): TurnSpanItem | null {
  const visibleSpans = ch.traceIssuesOnly ? trace.spans.filter(isSpanIssue) : trace.spans;
  return trace.spans.find((s) => s.id === ch.selectedSpanId) || visibleSpans[0] || null;
}

function spanDepth(span: TurnSpanItem): number {
  if (span.parent) return 2;
  if (span.kind === "agent") return 0;
  return 1;
}

function spanKindLabel(kind: TurnSpanItem["kind"]): string {
  if (kind === "model") return "LLM 请求";
  if (kind === "tool") return "工具调用";
  return "回合";
}

function spanKindBadge(kind: TurnSpanItem["kind"]): string {
  if (kind === "model") return "LLM";
  if (kind === "tool") return "TOOL";
  return "TURN";
}

function fmtMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return formatDuration(ms);
}

function fmtCount(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US");
}

function tryFormatJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function extractCodemodeArgs(raw: string): { code: string; restJson: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.code !== "string" || !rec.code.trim()) return null;
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k !== "code") rest[k] = v;
    }
    return {
      code: rec.code,
      restJson: Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "",
    };
  } catch {
    return null;
  }
}

function renderSpanTree(trace: TurnTraceItem, ch: D7State["chat"], selSpan: TurnSpanItem | null): string {
  const visibleSpans = ch.traceIssuesOnly ? trace.spans.filter(isSpanIssue) : trace.spans;
  const dur = Math.max(1, trace.durationMs);
  return `
    <div class="trace-tree" id="trace-tree" data-scroll-key="trace-tree">
      ${
        visibleSpans
          .map((s) => {
            const leftPct = Math.max(0, Math.min(96, (s.startMs / dur) * 100)).toFixed(1);
            const widthPct = Math.max(5, Math.min(100, ((s.endMs - s.startMs) / dur) * 100)).toFixed(1);
            const isErr = isSpanIssue(s);
            const barCls = isErr ? "err" : s.status === "running" || s.status === "aborted" ? "warn" : "";
            const padLeft = spanDepth(s) === 2 ? 20 : spanDepth(s) === 1 ? 12 : 6;
            const kindCls = s.kind === "model" ? "is-model" : s.kind === "tool" ? "is-tool" : "is-turn";
            return `
              <button type="button" class="m-tree-item trace-node-btn execution-node ${selSpan?.id === s.id ? "is-on" : ""}" style="padding-left:${padLeft}px" data-trace-node="${escapeHtml(s.id)}">
                <span class="p-pip ${isErr ? "red" : s.status === "running" || s.status === "aborted" ? "amber" : ""}"></span>
                <span class="trace-node-kind ${kindCls}">${spanKindBadge(s.kind)}</span>
                <span class="trace-node-title ${isErr ? "is-err" : ""}">${escapeHtml(s.title)}</span>
                <span class="trace-bar-track"><span class="trace-bar-fill ${barCls}" style="left:${leftPct}%;width:${widthPct}%"></span></span>
                <span class="trace-node-dur">${s.endMs - s.startMs}ms</span>
              </button>`;
          })
          .join("") || `<div class="muted trace-empty-line">当前筛选无异常 Span</div>`
      }
    </div>`;
}

function renderTraceMetrics(trace: TurnTraceItem): string {
  return `
    <div class="chat-trace-metrics">
      <div class="chat-trace-stat">
        <span class="hw-kpi-lbl">耗时</span>
        <span class="mono ${trace.failures > 0 ? "is-err" : ""}">${formatDuration(trace.durationMs)}</span>
      </div>
      <div class="chat-trace-stat">
        <span class="hw-kpi-lbl">请求 / 工具</span>
        <span class="mono">${trace.requests} / ${trace.tools}</span>
      </div>
      <div class="chat-trace-stat">
        <span class="hw-kpi-lbl">IN / OUT</span>
        <span class="mono">${formatTokens(trace.inTok)} / ${formatTokens(trace.outTok)}</span>
      </div>
      <div class="chat-trace-stat">
        <span class="hw-kpi-lbl">缓存 / 成本</span>
        <span class="mono">${formatTokens(trace.cachedTok)} · ${formatCost(trace.costUsd)}</span>
      </div>
    </div>`;
}

function renderTokenBreakdown(d: TraceSpanModelDetail): string {
  const inTok = d.inputTokens ?? 0;
  const cacheRead = d.cacheRead ?? 0;
  const outTok = d.outputTokens ?? 0;
  const uncachedIn = Math.max(0, inTok - cacheRead);
  const totalTok = Math.max(1, uncachedIn + cacheRead + outTok);
  const inPct = ((uncachedIn / totalTok) * 100).toFixed(1);
  const cachePct = ((cacheRead / totalTok) * 100).toFixed(1);
  const outPct = ((outTok / totalTok) * 100).toFixed(1);

  return `
    <div class="trace-tok-card">
      <div class="trace-tok-bar" aria-hidden="true">
        ${uncachedIn > 0 ? `<span class="trace-tok-seg is-in" style="width:${inPct}%"></span>` : ""}
        ${cacheRead > 0 ? `<span class="trace-tok-seg is-cache" style="width:${cachePct}%"></span>` : ""}
        ${outTok > 0 ? `<span class="trace-tok-seg is-out" style="width:${outPct}%"></span>` : ""}
      </div>
      <div class="trace-tok-legend">
        <span><i class="trace-dot is-in"></i>净输入 ${fmtCount(uncachedIn)}</span>
        <span><i class="trace-dot is-cache"></i>缓存读 ${fmtCount(cacheRead)}</span>
        <span><i class="trace-dot is-out"></i>输出 ${fmtCount(outTok)}</span>
        ${d.cacheWrite ? `<span>缓存写 ${fmtCount(d.cacheWrite)}</span>` : ""}
        ${d.reasoningTokens ? `<span>推理 ${fmtCount(d.reasoningTokens)}</span>` : ""}
      </div>
    </div>`;
}

function renderToolJumpChips(
  tools: TraceSpanModelDetail["tools"],
  traceSpans: readonly TurnSpanItem[],
): string {
  if (!tools.length) return "";
  const spanIds = new Set(traceSpans.map((s) => s.id));
  return `
    <div class="trace-tool-chips">
      ${tools
        .map((t) => {
          const isErr = t.status === "error" || t.status === "failed";
          const cls = `trace-tool-chip ${isErr ? "is-err" : ""}`;
          if (spanIds.has(t.id)) {
            return `<button type="button" class="${cls} is-clickable" data-trace-jump-span="${escapeHtml(t.id)}">${escapeHtml(t.name)} · ${escapeHtml(t.status)} →</button>`;
          }
          return `<span class="${cls}">${escapeHtml(t.name)} · ${escapeHtml(t.status)}</span>`;
        })
        .join("")}
    </div>`;
}

function renderResponseSections(d: TraceSpanModelDetail, spanId: string): string {
  if (!d.responseText.trim()) {
    return `<div class="muted trace-empty-note">${d.responseAvailable ? "本次响应正文为空" : "未保留本次响应正文"}</div>`;
  }
  const blocks = d.responseBlocks.filter(
    (b) => typeof b.start === "number" && typeof b.end === "number" && b.end > b.start && b.start >= 0 && b.end <= d.responseText.length,
  );
  if (!blocks.length) {
    return `<pre class="trace-code-block">${escapeHtml(d.responseText)}</pre>`;
  }
  return `
    <div class="trace-resp-blocks">
      ${blocks
        .map((b, idx) => {
          const chunk = d.responseText.slice(b.start, b.end).trim();
          if (!chunk) return "";
          if (b.kind === "thinking") {
            const openAttr = chunk.length <= 500 ? "open" : "";
            return `
              <details class="px-fold trace-ctx-fold" id="trace-resp-think-${escapeHtml(spanId)}-${idx}" ${openAttr}>
                <summary><span>思考过程</span><span class="mono muted">${chunk.length} 字符</span></summary>
                <pre class="trace-code-block is-thinking">${escapeHtml(chunk)}</pre>
              </details>`;
          }
          if (b.kind === "toolCall") {
            const formatted = tryFormatJson(chunk);
            return `
              <div class="trace-resp-block is-toolcall">
                <div class="trace-resp-block-head">
                  <span class="trace-node-kind is-tool">TOOL CALL</span>
                  <span class="mono">${escapeHtml(b.name || "tool")}</span>
                  ${b.id ? `<span class="mono muted">${escapeHtml(shortId(b.id, 14))}</span>` : ""}
                </div>
                <pre class="trace-code-block">${escapeHtml(formatted)}</pre>
              </div>`;
          }
          return `
            <div class="trace-resp-block is-text">
              <div class="trace-resp-block-head">
                <span class="trace-node-kind is-model">${b.kind === "image" ? "IMAGE" : "输出正文"}</span>
              </div>
              <pre class="trace-code-block">${escapeHtml(chunk)}</pre>
            </div>`;
        })
        .join("")}
    </div>`;
}

function renderCancellationCard(cancel: Record<string, unknown>): string {
  const message = typeof cancel.message === "string" ? cancel.message : "";
  const stage = typeof cancel.stage === "string" ? cancel.stage : "";
  const status = typeof cancel.status === "string" ? cancel.status : "";
  const confirmation = typeof cancel.confirmation === "string" ? cancel.confirmation : "";
  const sideEffects = cancel.mayHaveSideEffects === true;
  return `
    <div class="trace-alert-box is-warn">
      <div class="trace-alert-title">取消状态：${escapeHtml(status || "aborted")}${stage ? ` · ${escapeHtml(stage)}` : ""}</div>
      ${message ? `<div class="trace-alert-body">${escapeHtml(message)}</div>` : ""}
      <div class="trace-meta-pills">
        ${confirmation ? `<span class="hw-sub-pill mono">confirmation: ${escapeHtml(confirmation)}</span>` : ""}
        ${sideEffects ? `<span class="hw-sub-pill mono is-warn">mayHaveSideEffects: true</span>` : ""}
      </div>
    </div>`;
}

function renderInlineModelSummary(
  span: TurnSpanItem,
  d: TraceSpanModelDetail,
  traceSpans: readonly TurnSpanItem[],
): string {
  const preview = d.responseText.trim();
  const shortPreview = preview.length > 360 ? `${preview.slice(0, 360)}…` : preview;
  return `
    ${renderTokenBreakdown(d)}
    <div class="trace-meta-pills">
      <span class="hw-sub-pill mono">TTFT ${fmtMs(d.ttftMs)}</span>
      <span class="hw-sub-pill mono">耗时 ${fmtMs(d.durationMs)}</span>
      ${d.alarmWaitMs ? `<span class="hw-sub-pill mono">等待 ${fmtMs(d.alarmWaitMs)}</span>` : ""}
      <span class="hw-sub-pill mono">${d.costUsd === null ? "未定价" : formatCost(d.costUsd)}</span>
      ${d.stopReason ? `<span class="hw-sub-pill mono">${escapeHtml(d.stopReason)}</span>` : ""}
    </div>
    ${d.error ? `<div class="trace-alert-box is-err"><div class="trace-alert-title">请求异常</div><div class="trace-alert-body">${escapeHtml(d.error)}</div></div>` : ""}
    ${renderToolJumpChips(d.tools, traceSpans)}
    ${
      shortPreview
        ? `<div class="trace-inline-block"><div class="trace-inline-lbl">模型输出</div><pre class="trace-preview-box">${escapeHtml(shortPreview)}</pre></div>`
        : ""
    }
    <div class="trace-inline-foot">
      <span class="mono muted">System ${fmtCount(d.systemChars)} 字符 · ${d.messageCount} 条上下文${d.detailAvailable ? "" : " · 快照已裁剪"}</span>
      <button type="button" class="px-btn sm accent" data-trace-expand="1">展开大页查看详情 →</button>
    </div>
    <details class="px-fold trace-raw-fold" id="trace-raw-inline-${escapeHtml(span.id)}">
      <summary>原始元数据</summary>
      <pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(span.detail, null, 2))}</pre>
    </details>`;
}

function renderInlineToolSummary(span: TurnSpanItem, d: TraceSpanToolDetail): string {
  const argsFormatted = tryFormatJson(d.argumentsText.trim());
  const argsShort = argsFormatted.length > 260 ? `${argsFormatted.slice(0, 260)}…` : argsFormatted;
  const resText = (d.resultText || d.structuredResultText).trim();
  const resShort = resText.length > 320 ? `${resText.slice(0, 320)}…` : resText;
  const shownResultChars = d.resultText.trim() ? d.resultChars : d.structuredResultChars;
  return `
    <div class="trace-meta-pills">
      <span class="hw-sub-pill mono">${escapeHtml(d.statusText)}</span>
      <span class="hw-sub-pill mono">耗时 ${fmtMs(d.durationMs)}</span>
      <span class="hw-sub-pill mono">${escapeHtml(d.actor)}</span>
      ${d.dispatchActor ? `<span class="hw-sub-pill mono">委派 ${escapeHtml(d.dispatchActor)}</span>` : ""}
    </div>
    ${d.cancellation ? renderCancellationCard(d.cancellation) : ""}
    ${
      !d.detailAvailable
        ? `<div class="muted trace-empty-note">该工具调用详情已过保留期，仅保留基础元数据</div>`
        : ""
    }
    ${
      argsShort
        ? `<div class="trace-inline-block"><div class="trace-inline-lbl">输入参数</div><pre class="trace-preview-box">${escapeHtml(argsShort)}</pre></div>`
        : ""
    }
    ${
      resShort
        ? `<div class="trace-inline-block"><div class="trace-inline-lbl">返回结果</div><pre class="trace-preview-box">${escapeHtml(resShort)}</pre></div>`
        : ""
    }
    <div class="trace-inline-foot">
      <span class="mono muted">入参 ${fmtCount(d.argumentsChars)} 字符 · 结果 ${fmtCount(shownResultChars)} 字符</span>
      <button type="button" class="px-btn sm accent" data-trace-expand="1">展开大页查看详情 →</button>
    </div>
    <details class="px-fold trace-raw-fold" id="trace-raw-inline-${escapeHtml(span.id)}">
      <summary>原始元数据</summary>
      <pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(span.detail, null, 2))}</pre>
    </details>`;
}

function renderInlineDetailPane(
  trace: TurnTraceItem,
  selSpan: TurnSpanItem | null,
  entry: TraceSpanDetailEntry | undefined,
): string {
  if (!selSpan) {
    return `<div class="m-inline-detail trace-detail-pane" data-scroll-key="trace-detail-inline"><span class="muted">无可选 Span 节点</span></div>`;
  }
  const fetchable = isSpanDetailFetchable(selSpan);
  const kindCls = selSpan.kind === "model" ? "is-model" : selSpan.kind === "tool" ? "is-tool" : "is-turn";
  let bodyHTML = "";
  if (fetchable && (!entry || entry.status === "loading")) {
    bodyHTML = `
      <div class="trace-loading-inline"><span class="hw-pulse-dot"></span><span class="mono">正在加载详情…</span></div>
      <pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(selSpan.detail, null, 2))}</pre>`;
  } else if (fetchable && entry?.status === "error") {
    bodyHTML = `
      <div class="trace-alert-box is-err">
        <div class="trace-alert-title">详情加载失败</div>
        <div class="trace-alert-body">${escapeHtml(entry.error)}</div>
        <button type="button" class="px-btn sm" data-trace-detail-retry="${escapeHtml(selSpan.id)}" data-trace-detail-kind="${escapeHtml(selSpan.kind)}">重试</button>
      </div>
      <pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(selSpan.detail, null, 2))}</pre>`;
  } else if (entry?.status === "loaded" && entry.kind === "model") {
    bodyHTML = renderInlineModelSummary(selSpan, entry, trace.spans);
  } else if (entry?.status === "loaded" && entry.kind === "tool") {
    bodyHTML = renderInlineToolSummary(selSpan, entry);
  } else {
    const cancel =
      selSpan.detail && typeof selSpan.detail.cancellation === "object" && selSpan.detail.cancellation !== null && !Array.isArray(selSpan.detail.cancellation)
        ? (selSpan.detail.cancellation as Record<string, unknown>)
        : null;
    bodyHTML = `
      ${cancel ? renderCancellationCard(cancel) : ""}
      <pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(selSpan.detail, null, 2))}</pre>`;
  }

  return `
    <div class="m-inline-detail trace-detail-pane" data-scroll-key="trace-detail-inline">
      <div class="trace-detail-head">
        <div class="trace-detail-ident">
          <span class="trace-node-kind ${kindCls}">${spanKindBadge(selSpan.kind)}</span>
          <span class="trace-detail-title">${escapeHtml(selSpan.title)}</span>
        </div>
        <div class="trace-detail-acts">
          <span class="mono muted">${escapeHtml(selSpan.status)} · ${selSpan.endMs - selSpan.startMs}ms</span>
          <button type="button" class="px-btn sm" data-trace-expand="1">大页</button>
        </div>
      </div>
      ${bodyHTML}
    </div>`;
}

export function renderTraceDrawer(trace: TurnTraceItem, ch: D7State["chat"]): string {
  const selSpan = resolveSelectedSpan(trace, ch);
  const entry = selSpan ? ch.traceSpanDetails[selSpan.id] : undefined;
  return `
    <aside class="chat-trace-drawer" aria-label="OTLP 回合轨迹">
      <div class="chat-trace-head">
        <div class="chat-trace-title">
          <span class="p-pip ${trace.failures > 0 ? "red" : ""}"></span>
          <span>轨迹 · ${escapeHtml(shortId(trace.turnId, 14))}</span>
        </div>
        <div class="m-row-right">
          <button type="button" class="px-btn sm ${ch.traceIssuesOnly ? "danger" : ""}" id="trace-issues">异常</button>
          <button type="button" class="px-btn sm" id="trace-expand-open">展开大页</button>
          <button type="button" class="px-btn sm accent" id="trace-otlp">↓ OTLP</button>
          <button type="button" class="px-btn sm" id="trace-close" aria-label="关闭轨迹">×</button>
        </div>
      </div>
      ${renderTraceMetrics(trace)}
      ${renderSpanTree(trace, ch, selSpan)}
      ${renderInlineDetailPane(trace, selSpan, entry)}
    </aside>`;
}

function renderFullModelBody(
  span: TurnSpanItem,
  d: TraceSpanModelDetail,
  trace: TurnTraceItem,
  contextLimit: number,
): string {
  const purposeLabel = PURPOSE_LABELS[d.purpose] ?? d.purpose;
  const totalCaptured = d.messages.length;
  const sliceStart = Math.max(0, totalCaptured - contextLimit);
  const visibleMsgs = d.messages.slice(sliceStart);
  const hiddenCaptured = sliceStart;

  const msgListHTML = visibleMsgs
    .map((m, idx) => {
      const roleLabel = `${m.role}${m.toolName ? `:${m.toolName}` : ""}`.toUpperCase();
      const roleCls =
        m.role === "user"
          ? "is-user"
          : m.role === "assistant"
            ? "is-assistant"
            : m.role === "tool" || m.role === "toolResult"
              ? "is-tool"
              : "is-system";
      const text = m.text.trim();
      const isLong = text.length > 1800;
      const bodyHTML = !text
        ? `<div class="trace-ctx-msg-body muted">${m.chars ? `（内容已随预算省略 · 原长 ${fmtCount(m.chars)} 字符）` : "（空消息）"}</div>`
        : isLong
          ? `<pre class="trace-code-block">${escapeHtml(text.slice(0, 1800))}…</pre>
             <details class="px-fold trace-ctx-subfold" id="trace-ctx-full-${escapeHtml(span.id)}-${sliceStart + idx}">
               <summary>展开完整消息（${fmtCount(text.length)} 字符）</summary>
               <pre class="trace-code-block">${escapeHtml(text)}</pre>
             </details>`
          : `<pre class="trace-code-block">${escapeHtml(text)}</pre>`;
      return `
        <div class="trace-ctx-msg ${roleCls}${m.isError ? " is-err" : ""}">
          <div class="trace-ctx-msg-head">
            <span class="trace-ctx-role">#${sliceStart + idx + 1} · ${escapeHtml(roleLabel)}</span>
            <div class="trace-ctx-badges">
              ${m.isError ? `<span class="px-badge red">ERROR</span>` : ""}
              ${m.truncated ? `<span class="hw-sub-pill mono">已截断</span>` : ""}
              ${m.chars ? `<span class="mono muted">${fmtCount(m.chars)} 字符</span>` : ""}
            </div>
          </div>
          ${bodyHTML}
        </div>`;
    })
    .join("");

  return `
    <div class="trace-full-kpis">
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">用途 / 执行体</span><span class="mono">${escapeHtml(purposeLabel)} · ${escapeHtml(d.thread)}/${escapeHtml(d.actor)}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">耗时 / TTFT</span><span class="mono">${fmtMs(d.durationMs)} · TTFT ${fmtMs(d.ttftMs)}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">首事件 / Alarm 等待</span><span class="mono">${fmtMs(d.firstEventMs)} / ${fmtMs(d.alarmWaitMs)}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">成本 / 结束原因</span><span class="mono">${d.costUsd === null ? "未定价" : formatCost(d.costUsd)} · ${escapeHtml(d.stopReason || d.statusText)}</span></div>
    </div>
    ${renderTokenBreakdown(d)}
    ${d.error ? `<div class="trace-alert-box is-err"><div class="trace-alert-title">请求错误</div><div class="trace-alert-body">${escapeHtml(d.error)}</div></div>` : ""}
    ${
      d.tools.length
        ? `<section class="trace-sec">
            <div class="trace-sec-head"><span>本次发起的工具调用</span><span class="mono muted">${d.tools.length} 项</span></div>
            ${renderToolJumpChips(d.tools, trace.spans)}
          </section>`
        : ""
    }
    <section class="trace-sec">
      <div class="trace-sec-head">
        <span>模型输出</span>
        <span class="mono muted">${fmtCount(d.responseChars)} 字符${d.responseTruncated ? " · 已截断" : ""}</span>
      </div>
      ${renderResponseSections(d, span.id)}
    </section>
    <section class="trace-sec">
      <div class="trace-sec-head">
        <span>上下文快照</span>
        <span class="mono muted">共 ${d.messageCount} 条消息${d.omittedMessages > 0 ? ` · 省略早期 ${d.omittedMessages} 条` : ""}${d.contextTruncated ? " · 已截断" : ""}</span>
      </div>
      ${
        !d.detailAvailable
          ? `<div class="trace-alert-box is-warn"><div class="trace-alert-title">详情快照不可用</div><div class="trace-alert-body">该请求的完整上下文快照已超过保留期或因空间上限被回收，当前仅保留统计元数据。</div></div>`
          : `
            <details class="px-fold trace-ctx-fold" id="trace-sys-fold-${escapeHtml(span.id)}" ${d.system ? "open" : ""}>
              <summary><span>System Prompt</span><span class="mono muted">${fmtCount(d.systemChars)} 字符${d.systemTruncated ? " · 快照已截断" : ""}</span></summary>
              ${
                d.system
                  ? `<pre class="trace-code-block is-system">${escapeHtml(d.system)}</pre>${
                      d.systemTruncated
                        ? `<div class="trace-trunc-note">仅观测快照截断：当前保留 ${fmtCount(d.system.length)} / ${fmtCount(d.systemChars)} 字符，不影响实际发给模型的完整 System Prompt。</div>`
                        : ""
                    }`
                  : `<div class="muted trace-empty-note">未捕获 System Prompt</div>`
              }
            </details>
            ${
              totalCaptured > 0
                ? `<div class="trace-ctx-bar">
                    <span class="mono muted">已捕获最近 ${totalCaptured} 条 · 当前显示 ${visibleMsgs.length} 条</span>
                    ${hiddenCaptured > 0 ? `<button type="button" class="px-btn sm" id="trace-ctx-more">显示更早消息 (+${Math.min(30, hiddenCaptured)})</button>` : ""}
                  </div>
                  <div class="trace-ctx-list">${msgListHTML}</div>`
                : `<div class="muted trace-empty-note">${d.messageCount > 0 ? `共 ${d.messageCount} 条消息，快照正文已裁剪` : "无上下文消息"}</div>`
            }
            ${
              d.declaredTools.length
                ? `<details class="px-fold trace-ctx-fold" id="trace-decl-tools-${escapeHtml(span.id)}">
                    <summary><span>声明给模型的工具定义</span><span class="mono muted">${d.declaredTools.length} 个工具</span></summary>
                    <div class="trace-decl-list">
                      ${d.declaredTools
                        .map(
                          (dt) => `
                            <div class="trace-decl-item">
                              <div class="trace-decl-head"><span class="mono">${escapeHtml(dt.name)}</span><span class="mono muted">${fmtCount(dt.chars ?? dt.text.length)} 字符</span></div>
                              ${dt.text ? `<pre class="trace-code-block">${escapeHtml(tryFormatJson(dt.text))}</pre>` : ""}
                            </div>`,
                        )
                        .join("")}
                    </div>
                  </details>`
                : ""
            }`
      }
    </section>
    <details class="px-fold trace-ctx-fold" id="trace-raw-full-${escapeHtml(span.id)}">
      <summary>原始 Span 元数据</summary>
      <pre class="trace-code-block">${escapeHtml(JSON.stringify(span.detail, null, 2))}</pre>
    </details>`;
}

function renderFullToolBody(span: TurnSpanItem, d: TraceSpanToolDetail): string {
  const codemode = extractCodemodeArgs(d.argumentsText);
  const formattedArgs = tryFormatJson(d.argumentsText);
  const formattedRes = tryFormatJson(d.resultText);
  const formattedStruct = tryFormatJson(d.structuredResultText);
  const showStructured = Boolean(formattedStruct.trim() && formattedStruct.trim() !== formattedRes.trim());

  return `
    <div class="trace-full-kpis">
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">工具名 / 状态</span><span class="mono">${escapeHtml(d.name)} · ${escapeHtml(d.statusText)}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">执行体 / Call ID</span><span class="mono">${escapeHtml(d.actor)}${d.callId ? ` · ${escapeHtml(shortId(d.callId, 16))}` : ""}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">开始时间 / 耗时</span><span class="mono">${escapeHtml(d.startedAt)} · ${fmtMs(d.durationMs)}</span></div>
      <div class="trace-full-kpi"><span class="hw-kpi-lbl">关联派发</span><span class="mono">${d.dispatchActor ? escapeHtml(d.dispatchActor) : "无"}</span></div>
    </div>
    ${d.cancellation ? renderCancellationCard(d.cancellation) : ""}
    ${
      !d.detailAvailable
        ? `<div class="trace-alert-box is-warn"><div class="trace-alert-title">工具详情已裁剪</div><div class="trace-alert-body">该工具调用的入参与返回快照已超过保留期或被回收，当前仅展示元数据。</div></div>`
        : ""
    }
    <section class="trace-sec">
      <div class="trace-sec-head">
        <span>${codemode ? "执行脚本（code）" : "输入参数"}</span>
        <span class="mono muted">${fmtCount(d.argumentsChars)} 字符${d.argumentsTruncated ? " · 已截断" : ""}</span>
      </div>
      ${
        codemode
          ? `<pre class="trace-code-block">${escapeHtml(codemode.code)}</pre>${
              codemode.restJson
                ? `<div class="trace-inline-lbl">其余参数</div><pre class="trace-code-block">${escapeHtml(codemode.restJson)}</pre>`
                : ""
            }`
          : formattedArgs.trim()
            ? `<pre class="trace-code-block">${escapeHtml(formattedArgs)}</pre>`
            : `<div class="muted trace-empty-note">无输入参数</div>`
      }
    </section>
    <section class="trace-sec">
      <div class="trace-sec-head">
        <span>返回结果</span>
        <span class="mono muted">${fmtCount(d.resultChars)} 字符${d.resultTruncated ? " · 已截断" : ""}</span>
      </div>
      ${formattedRes.trim() ? `<pre class="trace-code-block">${escapeHtml(formattedRes)}</pre>` : `<div class="muted trace-empty-note">无文本返回结果</div>`}
    </section>
    ${
      showStructured
        ? `<section class="trace-sec">
            <div class="trace-sec-head">
              <span>结构化结果</span>
              <span class="mono muted">${fmtCount(d.structuredResultChars)} 字符${d.structuredResultTruncated ? " · 已截断" : ""}</span>
            </div>
            <pre class="trace-code-block">${escapeHtml(formattedStruct)}</pre>
          </section>`
        : ""
    }
    <details class="px-fold trace-ctx-fold" id="trace-raw-full-${escapeHtml(span.id)}">
      <summary>原始 Span 元数据</summary>
      <pre class="trace-code-block">${escapeHtml(JSON.stringify(span.detail, null, 2))}</pre>
    </details>`;
}

function renderFullFallbackBody(span: TurnSpanItem): string {
  const timing =
    span.detail && typeof span.detail.timing === "object" && span.detail.timing !== null && !Array.isArray(span.detail.timing)
      ? (span.detail.timing as Record<string, unknown>)
      : null;
  const cancel =
    span.detail && typeof span.detail.cancellation === "object" && span.detail.cancellation !== null && !Array.isArray(span.detail.cancellation)
      ? (span.detail.cancellation as Record<string, unknown>)
      : null;

  return `
    ${
      timing
        ? `<div class="trace-full-kpis">
            <div class="trace-full-kpi"><span class="hw-kpi-lbl">排队等待</span><span class="mono">${fmtMs(typeof timing.queue === "number" ? timing.queue : null)}</span></div>
            <div class="trace-full-kpi"><span class="hw-kpi-lbl">首条可见</span><span class="mono">${fmtMs(typeof timing.firstVisible === "number" ? timing.firstVisible : null)}</span></div>
            <div class="trace-full-kpi"><span class="hw-kpi-lbl">投递耗时</span><span class="mono">${fmtMs(typeof timing.delivery === "number" ? timing.delivery : null)}</span></div>
            <div class="trace-full-kpi"><span class="hw-kpi-lbl">总耗时</span><span class="mono">${fmtMs(span.endMs - span.startMs)}</span></div>
          </div>`
        : ""
    }
    ${cancel ? renderCancellationCard(cancel) : ""}
    <section class="trace-sec">
      <div class="trace-sec-head"><span>节点元数据</span><span class="mono muted">${escapeHtml(span.id)}</span></div>
      <pre class="trace-code-block">${escapeHtml(JSON.stringify(span.detail, null, 2))}</pre>
    </section>`;
}

export function renderTraceFullInspector(trace: TurnTraceItem, ch: D7State["chat"]): string {
  const selSpan = resolveSelectedSpan(trace, ch);
  const entry = selSpan ? ch.traceSpanDetails[selSpan.id] : undefined;
  const fetchable = isSpanDetailFetchable(selSpan);
  const kindCls = selSpan?.kind === "model" ? "is-model" : selSpan?.kind === "tool" ? "is-tool" : "is-turn";

  let mainBodyHTML = `<div class="muted trace-empty-note">请从左侧选择一个轨迹节点查看详情</div>`;
  if (selSpan) {
    if (fetchable && (!entry || entry.status === "loading")) {
      mainBodyHTML = `
        <div class="trace-loading-inline"><span class="hw-pulse-dot"></span><span class="mono">正在拉取完整详情…</span></div>
        ${renderFullFallbackBody(selSpan)}`;
    } else if (fetchable && entry?.status === "error") {
      mainBodyHTML = `
        <div class="trace-alert-box is-err">
          <div class="trace-alert-title">详情加载失败</div>
          <div class="trace-alert-body">${escapeHtml(entry.error)}</div>
          <button type="button" class="px-btn sm" data-trace-detail-retry="${escapeHtml(selSpan.id)}" data-trace-detail-kind="${escapeHtml(selSpan.kind)}">重试</button>
        </div>
        ${renderFullFallbackBody(selSpan)}`;
    } else if (entry?.status === "loaded" && entry.kind === "model") {
      mainBodyHTML = renderFullModelBody(selSpan, entry, trace, ch.traceDetailContextLimit);
    } else if (entry?.status === "loaded" && entry.kind === "tool") {
      mainBodyHTML = renderFullToolBody(selSpan, entry);
    } else {
      mainBodyHTML = renderFullFallbackBody(selSpan);
    }
  }

  return `
    <div class="trace-full-view" id="trace-full-inspector" aria-label="轨迹详情大页">
      <aside class="trace-full-rail">
        <div class="chat-trace-head">
          <div class="chat-trace-title">
            <span class="p-pip ${trace.failures > 0 ? "red" : ""}"></span>
            <span>轨迹 · ${escapeHtml(shortId(trace.turnId, 14))}</span>
          </div>
          <div class="m-row-right">
            <button type="button" class="px-btn sm ${ch.traceIssuesOnly ? "danger" : ""}" id="trace-issues">异常</button>
            <button type="button" class="px-btn sm accent" id="trace-otlp">↓ OTLP</button>
          </div>
        </div>
        ${renderTraceMetrics(trace)}
        ${renderSpanTree(trace, ch, selSpan)}
      </aside>
      <section class="trace-full-main">
        <header class="trace-full-head">
          <div class="trace-full-ident">
            ${selSpan ? `<span class="trace-node-kind ${kindCls}">${spanKindLabel(selSpan.kind)}</span>` : ""}
            <h3 class="trace-full-title">${escapeHtml(selSpan ? selSpan.title : "轨迹详情")}</h3>
            ${selSpan ? `<span class="px-badge ${isSpanIssue(selSpan) ? "red" : selSpan.status === "running" || selSpan.status === "aborted" ? "warn" : "ok"}">${escapeHtml(selSpan.status)}</span>` : ""}
            ${selSpan ? `<span class="mono muted">${selSpan.endMs - selSpan.startMs}ms · ${escapeHtml(shortId(selSpan.id, 18))}</span>` : ""}
          </div>
          <div class="m-row-right">
            ${fetchable ? `<button type="button" class="px-btn sm" data-trace-detail-retry="${escapeHtml(selSpan.id)}" data-trace-detail-kind="${escapeHtml(selSpan.kind)}">刷新</button>` : ""}
            <button type="button" class="px-btn sm" id="trace-expand-close">返回分栏</button>
            <button type="button" class="px-btn sm" id="trace-close">关闭轨迹</button>
          </div>
        </header>
        <div class="trace-full-body" data-scroll-key="trace-detail-full">
          ${mainBodyHTML}
        </div>
      </section>
    </div>`;
}
