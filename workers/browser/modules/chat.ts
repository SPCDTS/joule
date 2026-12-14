import type {
  ChatMessageItem,
  ChatStepItem,
  D7State,
  SubagentSummaryItem,
  TurnSpanItem,
  TurnTraceItem,
} from "../d7-state";
import {
  alignChatStreamAfterResize,
  buildTurnOtlpJson,
  downloadBlob,
  emptyPlateHTML,
  escapeHtml,
  formatMdLite,
  formatSubagentWorkspaceTag,
  isChatStreamNearBottom,
  pinChatStreamToBottom,
  setHtml,
  stageHeaderHTML,
  syncChatStreamScrollOnEvent,
  type ModCtx,
} from "./shared";

let streamResizeObserver: ResizeObserver | null = null;
let observedStream: HTMLElement | null = null;
let observedChatState: D7State["chat"] | null = null;

function disconnectChatStreamObserver(): void {
  streamResizeObserver?.disconnect();
  observedStream = null;
  observedChatState = null;
}

function observeChatStreamResize(stream: HTMLElement, chat: D7State["chat"]): void {
  if (typeof ResizeObserver === "undefined") return;
  if (!streamResizeObserver) {
    streamResizeObserver = new ResizeObserver(() => {
      if (!observedStream || !observedChatState || !observedStream.isConnected) {
        disconnectChatStreamObserver();
        return;
      }
      alignChatStreamAfterResize(observedStream, observedChatState);
    });
  }
  streamResizeObserver.disconnect();
  observedStream = stream;
  observedChatState = chat;
  streamResizeObserver.observe(stream);
  for (let i = 0; i < stream.children.length; i++) {
    streamResizeObserver.observe(stream.children[i]!);
  }
}

function formatBytes(raw: number): string {
  const n = Math.max(0, Number(raw) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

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

function sourceOriginMeta(source: string): {
  badge: "WEB" | "IM" | "MAIL" | "SYSTEM";
  toneClass: string;
  systemLabel?: string;
  isSystem: boolean;
} {
  const norm = String(source || "").toLowerCase();
  if (norm === "qq") return { badge: "IM", toneClass: "is-qq", isSystem: false };
  if (norm === "mail" || norm === "outlook" || norm === "gmail" || norm === "mailbox") {
    return { badge: "MAIL", toneClass: "is-mail", isSystem: false };
  }
  if (norm === "web" || norm === "model" || norm === "") {
    return { badge: "WEB", toneClass: "is-web", isSystem: false };
  }
  const sysMap: Record<string, string> = {
    github: "GitHub",
    event: "外部事件",
    schedule: "定时任务",
    subagent: "子任务报告",
    "agent-in": "Agent 收件",
    "agent-out": "Agent 发件",
  };
  return {
    badge: "SYSTEM",
    toneClass: "is-system",
    systemLabel: sysMap[norm] || norm.toUpperCase(),
    isSystem: true,
  };
}

function subagentStatusMeta(status: string): { label: string; badgeClass: string; pipClass: string } {
  if (status === "running") return { label: "运行中", badgeClass: "warn", pipClass: "amber" };
  if (status === "failed" || status === "error") return { label: "失败", badgeClass: "err", pipClass: "red" };
  if (status === "cancelled") return { label: "已取消", badgeClass: "", pipClass: "muted" };
  return { label: "已完成", badgeClass: "ok", pipClass: "" };
}

function stepSymbol(status: ChatStepItem["status"]): string {
  if (status === "done") return "✓";
  if (status === "failed") return "✕";
  if (status === "in_progress") return "●";
  if (status === "skipped") return "−";
  return "○";
}

function spanDepth(span: TurnSpanItem): number {
  if (!span.parent) return 0;
  return span.parent.startsWith("tool/") ? 2 : 1;
}

function renderStepCard(steps: readonly ChatStepItem[]): string {
  const doneCount = steps.filter((s) => s.status === "done").length;
  return `
    <details class="px-fold chat-step-card" open>
      <summary class="chat-step-summary">${doneCount}/${steps.length} 步骤</summary>
      <div class="chat-steps">
        ${steps
          .map(
            (s) => `
          <div class="chat-step is-${escapeHtml(s.status)}">
            <span class="chat-step-glyph">${stepSymbol(s.status)}</span>
            <span class="chat-step-title">${escapeHtml(s.title)}</span>
          </div>`,
          )
          .join("")}
      </div>
    </details>`;
}

function renderMessageBubble(m: ChatMessageItem, activeTraceTurnId: string | null, insideTurn = false): string {
  const origin = sourceOriginMeta(m.source);
  const dataSource = String(m.source || "web").toLowerCase() || "web";
  if (m.batch) {
    const firstTwo = m.batch.items.slice(0, 2);
    const extra = m.batch.items.slice(2);
    return `
      <div class="chat-msg chat-message is-system system" data-source="${escapeHtml(dataSource)}">
        <div class="chat-msg-meta">
          <span class="chat-src-badge ${origin.toneClass}">${origin.badge}</span>
          <span class="chat-msg-author">${escapeHtml(m.batch.source.toUpperCase())} · ${m.batch.count} 条</span>
          <span class="chat-msg-time">${escapeHtml(m.at)}</span>
        </div>
        <div class="chat-batch-list">
          ${firstTwo
            .map(
              (it) =>
                `<div class="chat-batch-row"><strong>${escapeHtml(it.title)}</strong><span class="muted">${escapeHtml(it.summary)}</span></div>`,
            )
            .join("")}
          ${
            extra.length
              ? `<details class="px-fold"><summary>其余 ${extra.length} 条</summary>${extra
                  .map(
                    (it) =>
                      `<div class="chat-batch-row"><strong>${escapeHtml(it.title)}</strong><span class="muted">${escapeHtml(it.summary)}</span></div>`,
                  )
                  .join("")}</details>`
              : ""
          }
        </div>
      </div>`;
  }

  const stepsHTML = m.steps?.length ? renderStepCard(m.steps) : "";
  const assetsHTML = m.assets?.length
    ? `<div class="chat-assets-row">${m.assets
        .map(
          (a) =>
            `<button type="button" class="px-btn sm accent" data-asset-scope="${escapeHtml(a.scope)}" data-asset-id="${escapeHtml(a.id)}" data-asset-name="${escapeHtml(a.name)}" aria-label="下载 ${escapeHtml(a.name)}">↓ ${escapeHtml(a.name)} (${formatBytes(a.bytes)})</button>`,
        )
        .join("")}</div>`
    : "";

  const hasTrace = Boolean(m.turnId && m.role === "assistant");
  const isFocused = Boolean(hasTrace && m.turnId === activeTraceTurnId);
  const traceChip =
    !insideTurn && hasTrace && m.turnId
      ? `<button type="button" class="chat-trace-link chat-turn-link ${isFocused ? "is-on" : ""}" data-open-trace="${escapeHtml(m.turnId)}">轨迹 →</button>`
      : "";

  const roleClass = origin.isSystem ? "is-system" : m.role === "user" ? "is-user" : "is-assistant";
  const semanticRole = origin.isSystem ? "system" : m.role === "user" ? "user" : "assistant";
  const authorLabel =
    m.role === "user"
      ? escapeHtml(m.name || "我")
      : origin.isSystem
        ? escapeHtml(m.name || origin.systemLabel || "系统")
        : "Joule";
  const statusTag =
    m.status && m.status !== "done" && m.status !== "sent"
      ? `<span class="chat-msg-status ${m.status === "failed" || m.status === "error" ? "is-err" : "is-warn"}">${escapeHtml(m.status)}</span>`
      : "";

  return `
    <article class="chat-msg chat-message ${roleClass} ${semanticRole} ${isFocused ? "is-trace-focused" : ""}" data-source="${escapeHtml(dataSource)}" ${hasTrace && m.turnId ? `data-chat-turn="${escapeHtml(m.turnId)}"` : ""}>
      <div class="chat-msg-meta">
        <span class="chat-src-badge ${origin.toneClass}">${origin.badge}</span>
        <span class="chat-msg-author">${authorLabel}</span>
        ${origin.systemLabel && m.name ? `<span class="chat-msg-sub">${escapeHtml(origin.systemLabel)}</span>` : ""}
        ${statusTag}
        <span class="chat-msg-time">${escapeHtml(m.at)}</span>
        ${traceChip}
      </div>
      ${stepsHTML}
      <div class="chat-msg-body chat-body">${formatMdLite(m.text || "")}</div>
      ${assetsHTML}
    </article>`;
}

function renderMessageStreamItems(msgs: readonly ChatMessageItem[], activeTraceTurnId: string | null): string {
  const turns = new Map<string, ChatMessageItem[]>();
  const blocks: ({ kind: "turn"; turnId: string } | { kind: "message"; msg: ChatMessageItem })[] = [];
  for (const m of msgs) {
    if (!m.turnId) {
      blocks.push({ kind: "message", msg: m });
      continue;
    }
    let grp = turns.get(m.turnId);
    if (!grp) {
      grp = [];
      turns.set(m.turnId, grp);
      blocks.push({ kind: "turn", turnId: m.turnId });
    }
    grp.push(m);
  }
  return blocks
    .map((b) => {
      if (b.kind === "message") return renderMessageBubble(b.msg, activeTraceTurnId, false);
      const items = turns.get(b.turnId) ?? [];
      const isFocused = b.turnId === activeTraceTurnId;
      const shortTurn = shortId(b.turnId.replace(/^turn:/, ""), 10);
      return `
        <section class="chat-turn" data-turn="${escapeHtml(b.turnId)}" style="display:flex;flex-direction:column;gap:8px">
          <header class="chat-turn-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-family:var(--mono);font-size:10.5px;color:var(--muted)">
            <span>Turn #${escapeHtml(shortTurn)} · ${items.length} 条</span>
            <button type="button" class="chat-trace-link chat-turn-link ${isFocused ? "is-on" : ""}" data-open-trace="${escapeHtml(b.turnId)}">轨迹 →</button>
          </header>
          ${items.map((m) => renderMessageBubble(m, activeTraceTurnId, true)).join("")}
        </section>`;
    })
    .join("");
}

function renderSubagentMenu(allSubs: readonly SubagentSummaryItem[], viewingSubagentId: string | null): string {
  if (!allSubs.length) return "";
  const runningCount = allSubs.filter((s) => s.status === "running").length;
  return `
    <details class="chat-sub-pop">
      <summary class="px-btn sm ${viewingSubagentId ? "accent" : ""}">
        ${runningCount > 0 ? `<span class="hw-pulse-dot amber"></span>` : ""}
        <span>子任务 · ${allSubs.length}</span>
      </summary>
      <div class="chat-sub-menu">
        ${allSubs
          .map((sa) => {
            const sm = subagentStatusMeta(sa.status);
            const wsTag = formatSubagentWorkspaceTag(sa.workspace);
            const pipHTML =
              sa.status === "running"
                ? `<span class="hw-pulse-dot amber"></span>`
                : `<span class="p-pip ${sm.pipClass}"></span>`;
            return `
              <div class="chat-sub-menu-row">
                <button type="button" class="m-tree-item ${viewingSubagentId === sa.id ? "is-on" : ""}" data-sub-pick="${escapeHtml(sa.id)}">
                  <span class="chat-sub-menu-main">${pipHTML}<span class="chat-sub-menu-txt">${escapeHtml(sa.summary)}</span></span>
                  <span class="mono muted">${wsTag ? `${escapeHtml(wsTag)} · ` : ""}${sa.stepsDone}/${sa.stepsTotal}</span>
                </button>
                ${sa.status === "running" ? `<button type="button" class="chat-sub-cancel" data-sub-cancel="${escapeHtml(sa.id)}" title="取消子任务">×</button>` : ""}
              </div>`;
          })
          .join("")}
      </div>
    </details>`;
}

function isSpanIssue(span: TurnSpanItem): boolean {
  if (span.status === "error" || span.status === "failed") return true;
  const cancel = span.detail && typeof span.detail === "object" && !Array.isArray(span.detail)
    ? (span.detail as { cancellation?: { confirmation?: unknown; mayHaveSideEffects?: unknown } }).cancellation
    : undefined;
  return Boolean(cancel && (cancel.confirmation === "unknown" || cancel.mayHaveSideEffects === true));
}

function renderTraceDrawer(trace: TurnTraceItem, ch: D7State["chat"]): string {
  const visibleSpans = ch.traceIssuesOnly
    ? trace.spans.filter(isSpanIssue)
    : trace.spans;
  const selSpan = trace.spans.find((s) => s.id === ch.selectedSpanId) || visibleSpans[0] || null;
  const dur = Math.max(1, trace.durationMs);

  return `
    <aside class="chat-trace-drawer" aria-label="OTLP 回合轨迹">
      <div class="chat-trace-head">
        <div class="chat-trace-title">
          <span class="p-pip ${trace.failures > 0 ? "red" : ""}"></span>
          <span>轨迹 · ${escapeHtml(shortId(trace.turnId, 14))}</span>
        </div>
        <div class="m-row-right">
          <button type="button" class="px-btn sm ${ch.traceIssuesOnly ? "danger" : ""}" id="trace-issues">异常</button>
          <button type="button" class="px-btn sm accent" id="trace-otlp">↓ OTLP</button>
          <button type="button" class="px-btn sm" id="trace-close" aria-label="关闭轨迹">×</button>
        </div>
      </div>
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
      </div>
      <div class="trace-tree" id="trace-tree">
        ${
          visibleSpans
            .map((s) => {
              const leftPct = Math.max(0, Math.min(96, (s.startMs / dur) * 100)).toFixed(1);
              const widthPct = Math.max(5, Math.min(100, ((s.endMs - s.startMs) / dur) * 100)).toFixed(1);
              const isErr = isSpanIssue(s);
              const barCls = isErr ? "err" : s.status === "running" || s.status === "aborted" ? "warn" : "";
              const padLeft = spanDepth(s) === 2 ? 20 : spanDepth(s) === 1 ? 12 : 6;
              return `
                <button type="button" class="m-tree-item trace-node-btn execution-node ${selSpan?.id === s.id ? "is-on" : ""}" style="padding-left:${padLeft}px" data-trace-node="${escapeHtml(s.id)}">
                  <span class="p-pip ${isErr ? "red" : s.status === "running" || s.status === "aborted" ? "amber" : ""}"></span>
                  <span class="trace-node-title ${isErr ? "is-err" : ""}">${escapeHtml(s.title)}</span>
                  <span class="trace-bar-track"><span class="trace-bar-fill ${barCls}" style="left:${leftPct}%;width:${widthPct}%"></span></span>
                  <span class="trace-node-dur">${s.endMs - s.startMs}ms</span>
                </button>`;
            })
            .join("") || `<div class="muted trace-empty-line">当前筛选无异常 Span</div>`
        }
      </div>
      <div class="m-inline-detail trace-detail-pane">
        ${
          selSpan
            ? `<div class="trace-detail-head"><span>${escapeHtml(selSpan.id)}</span><span>${escapeHtml(selSpan.kind)} · ${escapeHtml(selSpan.status)} · ${selSpan.startMs}..${selSpan.endMs}ms</span></div><pre class="chat-code trace-detail-pre">${escapeHtml(JSON.stringify(selSpan.detail, null, 2))}</pre>`
            : `<span class="muted">无可选 Span 节点</span>`
        }
      </div>
    </aside>`;
}

export function renderChat(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  const ch = state.chat;
  const activeThread = ch.threads.find((t) => t.key === ch.activeThread) || ch.threads[0]!;
  const isOwnerThread = activeThread.kind === "owner" || activeThread.key === "owner";
  const msgs = ch.messagesByThread[activeThread.key] || [];
  const allSubs = activeThread.subagents.length ? activeThread.subagents : ch.threads.flatMap((t) => t.subagents);
  const trace = ch.activeTraceTurnId ? ch.turnTraces[ch.activeTraceTurnId] ?? null : null;
  const historyState = ch.historyByThread[activeThread.key];
  const chatBusyLabel = ch.switchCompacting ? "切换模型压缩中" : ch.compacting ? "压缩中" : ch.turnRunning ? "回复中" : "";
  const chatBusy = Boolean(chatBusyLabel);

  const rightHTML = `
    <button type="button" class="px-btn sm ${ch.historyOpen ? "accent" : ""}" id="chat-history-btn">归档历史</button>
    <button type="button" class="px-btn sm" id="chat-compact"${ch.compacting || ch.switchCompacting ? " disabled" : ""}>${ch.switchCompacting ? "切模型压缩中" : ch.compacting ? "压缩中…" : "压缩"}</button>
    ${ch.turnRunning ? `<button type="button" class="px-btn sm danger" id="chat-stop">停止</button>` : ""}
    ${ch.viewingSubagentId ? `<button type="button" class="px-btn sm accent" id="chat-back-parent">返回父会话</button>` : ""}`;

  let canvasInnerHTML = "";
  if (ch.historyOpen) {
    const entries = historyState?.entries ?? [];
    canvasInnerHTML = `
      <div class="chat-stage-main" id="chat-history-panel">
        <div class="chat-sub-banner">
          <div class="chat-sub-banner-main">
            <span class="chat-src-badge is-system">ARCHIVE</span>
            <span class="mono chat-sub-banner-id">${escapeHtml(activeThread.key)}</span>
            <span class="chat-sub-banner-title">${ch.historyLoading ? "正在载入…" : `${entries.length} 条归档记录`}</span>
          </div>
          <div class="m-row-right">
            ${historyState?.next ? `<button type="button" class="px-btn sm accent" id="chat-history-older" ${ch.historyLoading ? "disabled" : ""}>加载更早归档</button>` : ""}
            <button type="button" class="px-btn sm" id="chat-history-close">返回对话</button>
          </div>
        </div>
        <div class="chat-stream" data-scroll-key="chat-history-stream">
          ${
            entries.length
              ? entries
                  .map((e) =>
                    e.reset
                      ? `<div class="chat-msg is-system"><div class="chat-msg-meta"><span class="chat-src-badge is-system">归档</span><span class="chat-msg-author">${escapeHtml(e.archiveLabel || "上下文重置")}</span><span class="chat-msg-time">${escapeHtml(e.archiveAt || "")}</span></div></div>`
                      : `<details class="px-fold chat-tool-fold"><summary><span>#${e.id} · ${escapeHtml(e.kind)} · ${escapeHtml(e.messages.map((m) => m.toolName || m.role).join(" / "))}</span></summary><div class="m-inline-detail">${e.messages.map((m) => `<pre class="chat-code">${escapeHtml(m.text || "(无文本内容)")}</pre>`).join("")}</div></details>`,
                  )
                  .join("")
              : emptyPlateHTML("ARCHIVE_EMPTY", ch.historyLoading ? "正在载入历史…" : "暂无模型归档历史", "归档或重置会话后会在此保留历史片段")
          }
        </div>
      </div>`;
  } else if (ch.viewingSubagentId) {
    const entries = ch.subagentHistories[ch.viewingSubagentId] || [];
    const subMeta = allSubs.find((s) => s.id === ch.viewingSubagentId);
    const sm = subagentStatusMeta(subMeta?.status || "done");
    const subWsTag = formatSubagentWorkspaceTag(subMeta?.workspace);
    canvasInnerHTML = `
      <div class="chat-stage-main">
        <div class="chat-stream" data-scroll-key="subagent-stream">
          <div class="chat-sub-banner">
            <div class="chat-sub-banner-main">
              <span class="chat-src-badge is-system">SUBAGENT</span>
              <span class="mono chat-sub-banner-id">sub:owner:${escapeHtml(ch.viewingSubagentId)}</span>
              ${subMeta ? `<span class="chat-sub-banner-title">${escapeHtml(subMeta.summary)}</span>` : ""}
              ${subWsTag ? `<span class="hw-sub-pill mono">${escapeHtml(subWsTag)}</span>` : ""}
            </div>
            ${subMeta ? `<span class="px-badge ${sm.badgeClass}">${sm.label} · ${subMeta.stepsDone}/${subMeta.stepsTotal}</span>` : ""}
          </div>
          ${
            entries
              .map((e) =>
                e.role === "tool"
                  ? `<details class="px-fold chat-tool-fold"><summary><span>${escapeHtml(e.name || "tool")}</span><span class="chat-msg-status ${e.status === "failed" ? "is-err" : ""}">${escapeHtml(e.status || "done")}</span></summary><div class="m-inline-detail"><div class="chat-tool-arg">${escapeHtml(e.arguments || "")}</div><div class="muted chat-tool-res">${escapeHtml(e.result || "")}</div></div></details>`
                  : `<article class="chat-msg ${e.role === "user" ? "is-user" : "is-assistant"}"><div class="chat-msg-meta"><span class="chat-src-badge is-system">${e.role === "user" ? "TASK" : "SUB"}</span><span class="chat-msg-author">${e.role === "user" ? "任务" : "子任务"}</span><span class="chat-msg-time">${escapeHtml(e.at || "")}</span></div><div class="chat-msg-body">${formatMdLite(e.text || "")}</div></article>`,
              )
              .join("") || emptyPlateHTML("SUBAGENT_EMPTY", "暂无子任务历史消息", "等待工具调用或子任务输出")
          }
        </div>
      </div>`;
  } else {
    canvasInnerHTML = `
      <div class="chat-stage-main">
        <div class="chat-stream" id="chat-stream-box">
          ${
            msgs.length
              ? renderMessageStreamItems(msgs, ch.activeTraceTurnId)
              : emptyPlateHTML(
                  "CHAT_STANDBY",
                  "暂无对话消息",
                  isOwnerThread ? "发送指令给 Joule，或等待通道消息" : "外部会话只读预览",
                )
          }
        </div>
        <form class="stage-joule-form chat-compose" id="chat-send-form">
          <span class="stage-joule-caret">&gt;</span>
          <input type="text" class="stage-joule-input" id="chat-input" value="${escapeHtml(ch.drafts[activeThread.key] || "")}" placeholder="${isOwnerThread ? "发送给 Joule…" : "外部会话仅支持只读预览…"}" ${!isOwnerThread ? "disabled" : ""} autocomplete="off">
          <button type="submit" class="px-btn sm accent" id="chat-send" ${!isOwnerThread ? "disabled" : ""}>发送</button>
        </form>
      </div>`;
  }

  const modelLabel = state.model.current.effort
    ? `${state.model.current.id} · ${state.model.current.effort}`
    : state.model.current.id;

  const existingStream = el.querySelector<HTMLElement>("#chat-stream-box");
  const streamStayedMounted = Boolean(existingStream);
  const hasScrollableExisting = Boolean(
    existingStream && existingStream.scrollHeight > existingStream.clientHeight + 2,
  );
  if (!ch._scrollToBottom && hasScrollableExisting && existingStream && !isChatStreamNearBottom(existingStream)) {
    ch._followBottom = false;
  }
  const wasNearBottom = existingStream ? isChatStreamNearBottom(existingStream) : true;

  setHtml(
    el,
    `
    ${stageHeaderHTML("chat", state, rightHTML)}
    <div class="fs-top-bar m-stagger" style="--row-i:1">
      <div class="chat-top-left">
        <div class="chat-thread-tabs">
          ${ch.threads
            .map(
              (t) =>
                `<button type="button" class="px-btn sm ${!ch.viewingSubagentId && ch.activeThread === t.key ? "accent" : ""}" data-thread-pick="${escapeHtml(t.key)}">${escapeHtml(t.name)} · ${(ch.messagesByThread[t.key] || []).length}</button>`,
            )
            .join("")}
        </div>
        ${renderSubagentMenu(allSubs, ch.viewingSubagentId)}
      </div>
      <div class="chat-top-right">
        <span class="hw-sub-pill">${escapeHtml(modelLabel)}</span>
        <span class="hw-sub-pill ${chatBusy ? "is-busy" : state.liveConnected ? "is-live" : ""}" id="chat-status-pill">
          <span class="${chatBusy ? "hw-pulse-dot amber" : state.liveConnected ? "p-pip" : "p-pip muted"}"></span>
          <span>${chatBusyLabel || (state.liveConnected ? "LIVE" : "轮询")}</span>
        </span>
        <button type="button" class="px-btn sm danger" id="chat-reset">归档清空</button>
      </div>
    </div>
    <div class="fs-canvas is-fill ${trace ? "has-trace" : ""} m-stagger" style="--row-i:2">
      ${canvasInnerHTML}
      ${trace ? renderTraceDrawer(trace, ch) : ""}
    </div>`,
  );

  el.querySelector("#chat-back-parent")?.addEventListener("click", () => {
    ch.viewingSubagentId = null;
    ch._scrollToBottom = true;
    ch._followBottom = true;
    ctx.refresh();
  });
  el.querySelectorAll<HTMLElement>("[data-thread-pick]").forEach((node) =>
    node.addEventListener("click", () => {
      const nextKey = node.dataset.threadPick!;
      ch.activeThread = nextKey;
      ch.viewingSubagentId = null;
      ch.activeTraceTurnId = null;
      ch.historyOpen = false;
      ch._scrollToBottom = true;
      ch._followBottom = true;
      ctx.refresh();
      void ctx.sync.loadChatThread(nextKey);
    }),
  );
  el.querySelector("#chat-history-btn")?.addEventListener("click", () => {
    ch.historyOpen = !ch.historyOpen;
    if (ch.historyOpen) void ctx.sync.loadThreadHistory(activeThread.key, false);
    else {
      ch._scrollToBottom = true;
      ch._followBottom = true;
      ctx.refresh();
    }
  });
  el.querySelector("#chat-history-close")?.addEventListener("click", () => {
    ch.historyOpen = false;
    ch._scrollToBottom = true;
    ch._followBottom = true;
    ctx.refresh();
  });
  el.querySelector("#chat-history-older")?.addEventListener("click", () => {
    void ctx.sync.loadThreadHistory(activeThread.key, true);
  });
  el.querySelectorAll<HTMLElement>("[data-sub-pick]").forEach((node) =>
    node.addEventListener("click", () => void ctx.sync.openSubagent(node.dataset.subPick!, activeThread.key)),
  );
  el.querySelectorAll<HTMLElement>("[data-sub-cancel]").forEach((node) =>
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      void ctx.sync.cancelSubagent(node.dataset.subCancel!, activeThread.key);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-asset-id]").forEach((node) =>
    node.addEventListener("click", () => {
      const scope = node.dataset.assetScope;
      const id = node.dataset.assetId;
      const name = node.dataset.assetName;
      if (scope && id && name) void ctx.sync.downloadChatAsset(scope, id, name);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-open-trace]").forEach((node) =>
    node.addEventListener("click", () => {
      const tid = node.dataset.openTrace!;
      if (ch.activeTraceTurnId === tid) {
        ch.activeTraceTurnId = null;
        ch.selectedSpanId = null;
        ctx.refresh();
        return;
      }
      const cached = ch.turnTraces[tid];
      if (cached) {
        ch.activeTraceTurnId = tid;
        ch.selectedSpanId = cached.spans[0]?.id || null;
        ctx.refresh();
        return;
      }
      ch.selectedSpanId = null;
      void ctx.sync.openTurnTrace(tid, activeThread.key);
    }),
  );
  el.querySelector("#trace-close")?.addEventListener("click", () => {
    ch.activeTraceTurnId = null;
    ch.selectedSpanId = null;
    ctx.refresh();
  });
  el.querySelector("#trace-issues")?.addEventListener("click", () => {
    ch.traceIssuesOnly = !ch.traceIssuesOnly;
    ctx.refresh();
  });
  el.querySelector("#trace-otlp")?.addEventListener("click", (e) => {
    ctx.burst(e.currentTarget as Element);
    if (!trace) return;
    downloadBlob(`${trace.turnId}.otlp.json`, buildTurnOtlpJson(trace), "application/json");
    ctx.toast("已导出 OTLP");
  });
  el.querySelectorAll<HTMLElement>("[data-trace-node]").forEach((node) =>
    node.addEventListener("click", () => {
      ch.selectedSpanId = node.dataset.traceNode!;
      ctx.refresh();
    }),
  );
  el.querySelector("#chat-compact")?.addEventListener("click", () => {
    ctx.pulseCore();
    void ctx.sync.compactChat(activeThread.key);
  });
  el.querySelector("#chat-reset")?.addEventListener("click", () => {
    ctx.pulseCore();
    void ctx.sync.resetChat(activeThread.key);
  });
  el.querySelector("#chat-stop")?.addEventListener("click", () => {
    void ctx.sync.stopChat(activeThread.key);
  });
  const fieldEl = el.querySelector<HTMLInputElement>("#chat-input");
  fieldEl?.addEventListener("input", () => {
    ch.drafts[activeThread.key] = fieldEl.value;
  });
  el.querySelector("#chat-send-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!isOwnerThread) return;
    const raw = fieldEl?.value.trim() ?? "";
    if (!raw) return;
    ch.drafts[activeThread.key] = "";
    ch._scrollToBottom = true;
    ch._followBottom = true;
    ctx.sendOwnerMessage(raw);
  });
  const stream = el.querySelector<HTMLElement>("#chat-stream-box");
  if (!stream) {
    disconnectChatStreamObserver();
    ch._justScrolledBottom = false;
    return;
  }
  stream.addEventListener("scroll", () => syncChatStreamScrollOnEvent(stream, ch), { passive: true });
  stream.addEventListener("load", () => alignChatStreamAfterResize(stream, ch), { capture: true, passive: true });
  if (msgs.length === 0) {
    stream.scrollTop = 0;
    // Keep _scrollToBottom armed until the first non-empty batch renders, while preventing stale prevStreamTop restore.
    ch._justScrolledBottom = Boolean(ch._scrollToBottom);
  } else {
    const shouldScrollBottom = Boolean(
      ch._scrollToBottom || (ch._followBottom !== false && (streamStayedMounted ? wasNearBottom : true)),
    );
    if (shouldScrollBottom) {
      pinChatStreamToBottom(stream, ch);
      ch._scrollToBottom = false;
      ch._justScrolledBottom = true;
    } else {
      ch._justScrolledBottom = false;
    }
  }
  observeChatStreamResize(stream, ch);
}
