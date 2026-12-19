import type {
  ChatMessageItem,
  ChatStepItem,
  D7State,
  SubagentSummaryItem,
  TurnSpanItem,
  TurnTraceItem,
} from "../d7-state";
import {
  formatChatProse,
  parseChatCard,
  summarizeArchiveEntry,
  type ParsedChatCard,
  type ParsedEventBatch,
  type ParsedEventItem,
} from "./chat-cards";
import {
  alignChatStreamAfterResize,
  buildTurnOtlpJson,
  downloadBlob,
  emptyPlateHTML,
  escapeHtml,
  formatSubagentWorkspaceTag,
  isChatStreamNearBottom,
  isMorphComposing,
  pinChatStreamToBottom,
  setHtml,
  stageHeaderHTML,
  syncChatStreamScrollOnEvent,
  type ModCtx,
} from "./shared";

type SourceIconKind = "github" | "mail" | "subagent" | "schedule" | "seal" | "agent" | "qq" | "web";

type StreamBlock = { kind: "turn"; turnId: string } | { kind: "message"; msg: ChatMessageItem };

interface CardPresentation {
  roleClasses: "is-user user" | "is-assistant assistant" | "is-system system";
  variantClass:
    | ""
    | "chat-card-github"
    | "chat-card-mail"
    | "chat-card-subagent"
    | "chat-card-schedule"
    | "chat-card-commitment"
    | "chat-card-proposal"
    | "chat-card-agent";
  iconKind: SourceIconKind;
  badgeText: string;
  badgeTone: "is-qq" | "is-web" | "is-mail" | "is-github" | "is-system";
  authorLabel: string;
  subLabel: string;
}

const seenIdsByThread = new Map<string, Set<string>>();
let streamResizeObserver: ResizeObserver | null = null;
let observedStream: HTMLElement | null = null;
let observedChatState: D7State["chat"] | null = null;
let resetDisarmTimer: ReturnType<typeof setTimeout> | null = null;
let brbClearTimer: ReturnType<typeof setTimeout> | null = null;
let typingGlowTimer: ReturnType<typeof setTimeout> | null = null;
let typingUntilMs = 0;
let subPopOutsideBound = false;
const appliedDraftRestoreSeq = new WeakMap<D7State["chat"], number>();
let lastRenderedChatState: D7State["chat"] | null = null;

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

function closeSubagentMenu(root: ParentNode): void {
  const pop = root.querySelector<HTMLDetailsElement>(".chat-sub-pop");
  if (pop && pop.open) pop.open = false;
}

function ensureSubagentOutsideDismiss(): void {
  if (subPopOutsideBound || typeof document === "undefined") return;
  subPopOutsideBound = true;
  const dismissIfOutside = (ev: Event): void => {
    const openPop = document.querySelector<HTMLDetailsElement>("#module-stage .chat-sub-pop[open]");
    if (!openPop) return;
    const target = ev.target;
    if (target instanceof Node && openPop.contains(target)) return;
    openPop.open = false;
  };
  document.addEventListener("pointerdown", dismissIfOutside, { capture: true });
  document.addEventListener("mousedown", dismissIfOutside, { capture: true });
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

function renderSourceIcon(kind: SourceIconKind): string {
  switch (kind) {
    case "github":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1.2a6.8 6.8 0 0 0-2.15 13.25c.34.06.46-.15.46-.33v-1.16c-1.89.41-2.29-.91-2.29-.91-.31-.78-.75-.99-.75-.99-.62-.42.05-.41.05-.41.68.05 1.04.7 1.04.7.6 1.04 1.59.74 1.98.56.06-.44.24-.74.43-.91-1.51-.17-3.1-.75-3.1-3.36 0-.74.26-1.35.7-1.83-.07-.17-.3-.86.07-1.8 0 0 .57-.18 1.87.7a6.5 6.5 0 0 1 3.4 0c1.3-.88 1.87-.7 1.87-.7.37.94.14 1.63.07 1.8.44.48.7 1.09.7 1.83 0 2.62-1.59 3.19-3.11 3.36.25.21.46.63.46 1.27v1.88c0 .18.12.4.47.33A6.8 6.8 0 0 0 8 1.2Z"/></svg>`;
    case "mail":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="3.3" width="12.4" height="9.4" rx="1.2"/><path d="M2.3 4.2 8 8.6l5.7-4.4"/></svg>`;
    case "subagent":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="8" cy="8" r="2.1"/><circle cx="3" cy="3.5" r="1.4"/><circle cx="13" cy="3.5" r="1.4"/><circle cx="8" cy="13.4" r="1.4"/><path d="M4.2 4.5 6.4 6.5M11.8 4.5 9.6 6.5M8 10.1V12"/></svg>`;
    case "schedule":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8.5" r="5.5"/><path d="M6.2 1.6h3.6M8 5.4v3.2l2.3 1.4"/></svg>`;
    case "seal":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.6 13.4 3.8v4.3c0 3.2-2.2 5.4-5.4 6.4-3.2-1-5.4-3.2-5.4-6.4V3.8L8 1.6Z"/><path d="m5.6 8.1 1.7 1.7 3.2-3.3"/></svg>`;
    case "agent":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.4h10.5l-2.4-2.3M13.5 10.6H3l2.4 2.3"/></svg>`;
    case "qq":
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 3.2h11.6v8H6.4l-3.2 2.4v-2.4h-1V3.2Z"/><path d="M5.4 7.2h.01M8 7.2h.01M10.6 7.2h.01" stroke-width="1.9" stroke-linecap="round"/></svg>`;
    case "web": {
      return `<svg class="chat-src-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.2"/><path d="m4.4 6 2.4 2-2.4 2M8.4 10.2h3"/></svg>`;
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function resolveCardPresentation(m: ChatMessageItem, card: ParsedChatCard): CardPresentation {
  switch (card.kind) {
    case "event_batch": {
      const srcLower = card.batch.source.toLowerCase();
      const isGh = srcLower === "github";
      if (card.batch.isMail) {
        return {
          roleClasses: "is-system system",
          variantClass: "chat-card-mail",
          iconKind: "mail",
          badgeText: "MAIL",
          badgeTone: "is-mail",
          authorLabel: `${card.batch.source.toUpperCase()} 邮件批次`,
          subLabel: "",
        };
      }
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-github",
        iconKind: isGh ? "github" : "seal",
        badgeText: isGh ? "GITHUB" : "EVENT",
        badgeTone: isGh ? "is-github" : "is-system",
        authorLabel: isGh ? "GitHub 事件流" : `${card.batch.source.toUpperCase()} 事件流`,
        subLabel: "",
      };
    }
    case "inbound_mail": {
      const srcLower = String(m.source || "mail").toLowerCase();
      const channelSub = srcLower === "outlook" ? "Outlook" : srcLower === "gmail" ? "Gmail" : "Joule 邮箱";
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-mail",
        iconKind: "mail",
        badgeText: "MAIL",
        badgeTone: "is-mail",
        authorLabel: card.sender || m.name || "外部来信",
        subLabel: channelSub,
      };
    }
    case "subagent_report":
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-subagent",
        iconKind: "subagent",
        badgeText: "SUBAGENT",
        badgeTone: "is-system",
        authorLabel: "子单元汇报",
        subLabel: card.report.shortId ? `#${card.report.shortId}` : "",
      };
    case "schedule":
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-schedule",
        iconKind: "schedule",
        badgeText: "CRON",
        badgeTone: "is-system",
        authorLabel: "定时任务触发",
        subLabel: "",
      };
    case "commitment":
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-commitment",
        iconKind: "seal",
        badgeText: "COMMIT",
        badgeTone: "is-system",
        authorLabel: "到期履约提醒",
        subLabel: "",
      };
    case "proposal":
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-proposal",
        iconKind: "seal",
        badgeText: "PROPOSAL",
        badgeTone: "is-system",
        authorLabel: "提案执行许可",
        subLabel: "",
      };
    case "agent_comm":
      return {
        roleClasses: "is-system system",
        variantClass: "chat-card-agent",
        iconKind: "agent",
        badgeText: "AGENT",
        badgeTone: "is-system",
        authorLabel: card.direction === "in" ? "跨会话来信" : "跨会话投递",
        subLabel: "",
      };
    case "standard": {
      const normSrc = String(m.source || "").toLowerCase();
      const isQq = normSrc === "qq";
      if (card.isSystem) {
        return {
          roleClasses: "is-system system",
          variantClass: "",
          iconKind: "seal",
          badgeText: "SYSTEM",
          badgeTone: "is-system",
          authorLabel: m.name || normSrc.toUpperCase() || "系统",
          subLabel: "",
        };
      }
      if (m.role === "user") {
        return {
          roleClasses: "is-user user",
          variantClass: "",
          iconKind: isQq ? "qq" : "web",
          badgeText: isQq ? "IM" : "WEB",
          badgeTone: isQq ? "is-qq" : "is-web",
          authorLabel: m.name || "我",
          subLabel: "",
        };
      }
      return {
        roleClasses: "is-assistant assistant",
        variantClass: "",
        iconKind: card.alertTag ? "seal" : isQq ? "qq" : "web",
        badgeText: isQq ? "IM" : "WEB",
        badgeTone: isQq ? "is-qq" : "is-web",
        authorLabel: "Joule",
        subLabel: "",
      };
    }
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
}

function deriveTurnOriginChip(firstMsg: ChatMessageItem | undefined): { label: string; toneClass: string } {
  if (!firstMsg) return { label: "WEB", toneClass: "is-web" };
  const normSrc = String(firstMsg.source || "").toLowerCase();
  const card = parseChatCard(firstMsg);
  switch (card.kind) {
    case "event_batch": {
      const bSrc = card.batch.source.toLowerCase();
      if (bSrc === "github") return { label: "GITHUB", toneClass: "is-github" };
      if (bSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-mail" };
      if (bSrc === "gmail") return { label: "GMAIL", toneClass: "is-mail" };
      if (card.batch.isMail) return { label: "MAIL", toneClass: "is-mail" };
      return { label: card.batch.source.toUpperCase() || "EVENT", toneClass: "is-system" };
    }
    case "inbound_mail":
      if (normSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-mail" };
      if (normSrc === "gmail") return { label: "GMAIL", toneClass: "is-mail" };
      return { label: "MAIL", toneClass: "is-mail" };
    case "subagent_report":
      return { label: "子任务", toneClass: "is-subagent" };
    case "schedule":
      return { label: "定时", toneClass: "is-schedule" };
    case "commitment":
      return { label: "承诺", toneClass: "is-schedule" };
    case "proposal":
      return { label: "提案", toneClass: "is-proposal" };
    case "agent_comm":
      return { label: "AGENT", toneClass: "is-agent" };
    case "standard":
      if (normSrc === "qq") return { label: "IM", toneClass: "is-qq" };
      if (normSrc === "github") return { label: "GITHUB", toneClass: "is-github" };
      if (normSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-mail" };
      if (normSrc === "schedule") return { label: "定时", toneClass: "is-schedule" };
      if (normSrc === "subagent") return { label: "子任务", toneClass: "is-subagent" };
      if (card.isSystem) return { label: normSrc.toUpperCase() || "SYSTEM", toneClass: "is-system" };
      return { label: "WEB", toneClass: "is-web" };
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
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
  const pct = Math.round((doneCount / Math.max(1, steps.length)) * 100);
  return `
    <details class="px-fold chat-step-card" open>
      <summary class="chat-step-summary">${doneCount}/${steps.length} 步骤</summary>
      <div class="chat-step-meter"><span class="chat-step-meter-fill" style="width:${pct}%"></span></div>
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

function renderEventBatchItem(it: ParsedEventItem, isMail: boolean): string {
  if (isMail) {
    return `
      <div class="chat-event-item is-mail">
        <div class="chat-event-item-head">
          <strong class="chat-event-title">${escapeHtml(it.title || "(无主题)")}</strong>
          ${it.shortRef ? `<span class="chat-mail-ref" title="${escapeHtml(it.ref)}">ID ${escapeHtml(it.shortRef)}</span>` : ""}
        </div>
        ${
          it.actor || it.time
            ? `<div class="chat-event-item-meta">${it.actor ? `<span class="chat-event-actor">${escapeHtml(it.actor)}</span>` : ""}${it.time ? `<span class="chat-event-time mono muted">${escapeHtml(it.time)}</span>` : ""}</div>`
            : ""
        }
        ${it.summary ? `<div class="chat-event-snippet">${escapeHtml(it.summary)}</div>` : ""}
      </div>`;
  }
  const hasHttpsGh = Boolean(it.gh && it.gh.url.toLowerCase().startsWith("https:\x2f\x2f"));
  return `
    <div class="chat-event-item">
      <div class="chat-event-item-head">
        ${
          hasHttpsGh && it.gh
            ? `<a class="chat-gh-link" href="${escapeHtml(it.gh.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(it.gh.label)}</a>`
            : it.shortRef
              ? `<span class="chat-mail-ref" title="${escapeHtml(it.ref)}">${escapeHtml(it.shortRef)}</span>`
              : ""
        }
        ${it.actionTag ? `<span class="chat-event-action">${escapeHtml(it.actionTag)}</span>` : ""}
        ${it.actor ? `<span class="chat-event-actor">${escapeHtml(it.actor)}</span>` : ""}
        ${it.time ? `<span class="chat-event-time mono muted">${escapeHtml(it.time)}</span>` : ""}
      </div>
      ${it.title ? `<strong class="chat-event-title">${escapeHtml(it.title)}</strong>` : ""}
      ${it.summary ? `<div class="chat-event-snippet">${escapeHtml(it.summary)}</div>` : ""}
    </div>`;
}

function renderEventBatchBody(batch: ParsedEventBatch, msgId: string): string {
  const firstTwo = batch.items.slice(0, 2);
  const extraItems = batch.items.slice(2);
  const unit = batch.isMail ? "封邮件" : "条事件";
  return `
    <div class="chat-event-deck">
      <div class="chat-event-summary-bar">
        <span class="chat-event-heading">${escapeHtml(batch.heading || (batch.isMail ? "新邮件" : "外部事件"))}</span>
        <span class="chat-spec-pill">${batch.count} ${unit}</span>
        ${batch.time ? `<span class="mono muted">${escapeHtml(batch.time)}</span>` : ""}
      </div>
      ${
        firstTwo.length
          ? `<div class="chat-event-list">${firstTwo.map((it) => renderEventBatchItem(it, batch.isMail)).join("")}</div>`
          : ""
      }
      ${
        extraItems.length
          ? `<details class="px-fold chat-batch-fold" id="batch-fold-${escapeHtml(msgId)}"><summary>其余 ${extraItems.length} ${unit}</summary><div class="chat-event-list">${extraItems.map((it) => renderEventBatchItem(it, batch.isMail)).join("")}</div></details>`
          : ""
      }
      ${
        batch.extra > 0 || batch.tail
          ? `<div class="chat-event-extra">${batch.extra > 0 ? `<span>另有 ${batch.extra} ${unit}未展开</span>` : ""}${batch.tail ? `<span>${escapeHtml(batch.tail)}</span>` : ""}</div>`
          : ""
      }
    </div>`;
}

function renderCardBody(card: ParsedChatCard, msgId: string, dataSource: string): string {
  switch (card.kind) {
    case "event_batch":
      return renderEventBatchBody(card.batch, msgId);
    case "inbound_mail":
      return `
        <div class="chat-event-deck is-single-mail">
          <div class="chat-event-summary-bar">
            <span class="chat-spec-pill">入站邮件</span>
            <span class="chat-event-actor">${escapeHtml(card.sender)}</span>
          </div>
          ${card.subject ? `<h4 class="chat-spec-title">${escapeHtml(card.subject)}</h4>` : ""}
          <div class="chat-prose">${formatChatProse(card.body)}</div>
        </div>`;
    case "subagent_report": {
      const report = card.report;
      return `
        <div class="chat-report-card is-${escapeHtml(report.tone)}">
          <div class="chat-report-head">
            <span class="chat-report-kicker">${escapeHtml(report.rawTag)}</span>
            <span class="px-badge ${escapeHtml(report.tone)}">${escapeHtml(report.statusLabel)}</span>
            ${
              report.subagentId
                ? `<button type="button" class="chat-report-jump" data-sub-pick="${escapeHtml(report.subagentId)}">子单元 #${escapeHtml(report.shortId)} →</button>`
                : ""
            }
          </div>
          ${report.task ? `<h4 class="chat-report-title">${escapeHtml(report.task)}</h4>` : ""}
          ${
            report.calloutKind && report.calloutText
              ? `<div class="chat-report-callout"><strong>${escapeHtml(report.calloutKind)}</strong><span>${escapeHtml(report.calloutText)}</span></div>`
              : ""
          }
          ${report.body ? `<div class="chat-prose">${formatChatProse(report.body)}</div>` : ""}
        </div>`;
    }
    case "schedule": {
      const sc = card.schedule;
      return `
        <div class="chat-spec-card">
          <div class="chat-spec-head">
            <div class="chat-spec-badges">
              <span class="chat-spec-pill warn">计划 ${escapeHtml(sc.planTime)}</span>
              ${sc.lunarHint ? `<span class="chat-spec-pill">${escapeHtml(sc.lunarHint)}</span>` : ""}
              ${sc.ordinal ? `<span class="chat-spec-pill">第 ${escapeHtml(sc.ordinal)} 次</span>` : ""}
              ${sc.creator ? `<span class="chat-spec-pill">${escapeHtml(sc.creator)}</span>` : ""}
              ${sc.targetHint ? `<span class="chat-spec-pill">${escapeHtml(sc.targetHint)}</span>` : ""}
            </div>
          </div>
          <h4 class="chat-spec-title">${escapeHtml(sc.name)}</h4>
          ${sc.prompt ? `<div class="chat-spec-body chat-prose">${formatChatProse(sc.prompt)}</div>` : ""}
          ${sc.recentRuns ? `<div class="chat-spec-foot">最近运行 · ${escapeHtml(sc.recentRuns)}</div>` : ""}
        </div>`;
    }
    case "commitment": {
      const cm = card.commitment;
      return `
        <div class="chat-spec-card">
          <div class="chat-spec-head">
            <div class="chat-spec-badges">
              <span class="px-badge warn">到期履约提醒</span>
              <span class="chat-spec-pill mono">#${escapeHtml(cm.shortId)}</span>
            </div>
          </div>
          <h4 class="chat-spec-title">${escapeHtml(cm.title)}</h4>
          ${cm.body ? `<div class="chat-spec-body chat-prose">${formatChatProse(cm.body)}</div>` : ""}
          ${cm.detail ? `<div class="chat-spec-foot">${escapeHtml(cm.detail)}</div>` : ""}
        </div>`;
    }
    case "proposal": {
      const pr = card.proposal;
      return `
        <div class="chat-spec-card">
          <div class="chat-spec-head">
            <div class="chat-spec-badges">
              <span class="px-badge ok">已批准</span>
              <span class="chat-spec-pill mono">#${escapeHtml(pr.shortId)}</span>
              <span class="chat-spec-pill mono">${escapeHtml(pr.action)}</span>
            </div>
          </div>
          ${pr.summary ? `<h4 class="chat-spec-title">${escapeHtml(pr.summary)}</h4>` : ""}
          ${pr.note ? `<div class="chat-spec-body chat-prose">${formatChatProse(pr.note)}</div>` : ""}
          ${
            pr.payload
              ? `<details class="px-fold chat-spec-fold" id="prop-fold-${escapeHtml(msgId)}"><summary>查看已审参数</summary><pre class="chat-code">${escapeHtml(pr.payload)}</pre></details>`
              : ""
          }
        </div>`;
    }
    case "agent_comm":
      return `
        <div class="chat-spec-card">
          <div class="chat-spec-head">
            <div class="chat-spec-badges">
              <span class="px-badge ${card.direction === "in" ? "ok" : ""}">${card.direction === "in" ? "入站收件" : "出站投递"}</span>
              <span class="chat-spec-pill mono">${escapeHtml(card.peer)}</span>
              ${
                card.receiptLabel
                  ? `<span class="px-badge ${escapeHtml(card.receiptTone)}">${escapeHtml(card.receiptLabel)}</span>`
                  : ""
              }
            </div>
          </div>
          ${card.body ? `<div class="chat-spec-body chat-prose">${formatChatProse(card.body)}</div>` : ""}
        </div>`;
    case "standard":
      return `${
        card.alertTag
          ? `<div class="chat-alert-banner ${card.alertTag === "运行告警" ? "is-err" : "is-ok"}"><span class="p-pip ${card.alertTag === "运行告警" ? "red" : ""}"></span><strong>${escapeHtml(card.alertTag)}</strong></div>`
          : ""
      }<div class="chat-prose">${formatChatProse(card.body, { qqMedia: dataSource === "qq" })}</div>`;
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
}

function collectEnteringIds(
  threadKey: string,
  msgs: readonly ChatMessageItem[],
  isThreadLoaded: boolean,
): Set<string> {
  const entering = new Set<string>();
  let seen = seenIdsByThread.get(threadKey);
  if (!seen) {
    if (!isThreadLoaded && !msgs.some((m) => !m.optimistic)) {
      for (const m of msgs) {
        if (m.optimistic) entering.add(m.id);
      }
      return entering;
    }
    seen = new Set<string>();
    for (const m of msgs) {
      if (m.optimistic) {
        entering.add(m.id);
        if (m.id.startsWith("opt:")) seen.add(`web:${m.id.slice(4)}`);
      } else {
        seen.add(m.id);
      }
    }
    seenIdsByThread.set(threadKey, seen);
    return entering;
  }
  for (const m of msgs) {
    if (m.optimistic) {
      entering.add(m.id);
      if (m.id.startsWith("opt:")) seen.add(`web:${m.id.slice(4)}`);
    } else if (!seen.has(m.id)) {
      seen.add(m.id);
      entering.add(m.id);
    }
  }
  return entering;
}

function renderMessageBubble(
  m: ChatMessageItem,
  activeTraceTurnId: string | null,
  insideTurn: boolean,
  isEntering: boolean,
): string {
  const dataSource = String(m.source || "web").toLowerCase() || "web";
  const card = parseChatCard(m);
  const pres = resolveCardPresentation(m, card);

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

  const showStatus =
    card.kind !== "agent_comm" &&
    Boolean(m.status && m.status !== "done" && m.status !== "sent" && m.status !== "completed");
  const statusLabel =
    m.status === "sending" ? "发送中" : m.status === "waiting" ? "排队中" : m.status || "";
  const statusTag = showStatus
    ? `<span class="chat-msg-status ${m.status === "failed" || m.status === "error" ? "is-err" : "is-warn"}">${escapeHtml(statusLabel)}</span>`
    : "";

  const classes = [
    "chat-msg",
    "chat-message",
    pres.roleClasses,
    pres.variantClass,
    isFocused ? "is-trace-focused" : "",
    isEntering ? "is-msg-entering" : "",
    m.optimistic ? "is-sending" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `
    <article class="${classes}" data-msg-id="${escapeHtml(m.id)}" data-source="${escapeHtml(dataSource)}"${hasTrace && m.turnId ? ` data-chat-turn="${escapeHtml(m.turnId)}"` : ""}>
      <div class="chat-msg-meta">
        ${renderSourceIcon(pres.iconKind)}
        <span class="chat-src-badge ${pres.badgeTone}">${escapeHtml(pres.badgeText)}</span>
        <span class="chat-msg-author">${escapeHtml(pres.authorLabel)}</span>
        ${pres.subLabel ? `<span class="chat-msg-sub">${escapeHtml(pres.subLabel)}</span>` : ""}
        ${statusTag}
        <span class="chat-msg-time">${escapeHtml(m.at)}</span>
        ${traceChip}
      </div>
      ${stepsHTML}
      <div class="chat-msg-body chat-body">${renderCardBody(card, m.id, dataSource)}</div>
      ${assetsHTML}
    </article>`;
}

function renderMessageStreamItems(
  msgs: readonly ChatMessageItem[],
  activeTraceTurnId: string | null,
  turnRunning: boolean,
  enteringIds: ReadonlySet<string>,
): string {
  const turns = new Map<string, ChatMessageItem[]>();
  const blocks: StreamBlock[] = [];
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

  let lastTurnId: string | null = null;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const blk = blocks[i]!;
    if (blk.kind === "turn") {
      lastTurnId = blk.turnId;
      break;
    }
  }
  const hasTrailingOptimistic = Boolean(msgs.at(-1)?.optimistic);

  return blocks
    .map((b) => {
      if (b.kind === "message") {
        return `<div class="chat-loose-slot" data-msg-id="${escapeHtml(b.msg.id)}">${renderMessageBubble(b.msg, activeTraceTurnId, false, enteringIds.has(b.msg.id))}</div>`;
      }
      const items = turns.get(b.turnId) ?? [];
      const isFocused = b.turnId === activeTraceTurnId;
      const isRunningTurn = turnRunning && !hasTrailingOptimistic && b.turnId === lastTurnId;
      const isMulti = items.length > 1;
      const shortTurn = shortId(b.turnId.replace(/^turn:/, ""), 10);
      const originChip = deriveTurnOriginChip(items[0]);
      const turnClasses = [
        "chat-turn",
        isRunningTurn ? "is-turn-running" : "",
        isFocused ? "is-trace-focused" : "",
        isMulti ? "is-turn-multi" : "",
      ]
        .filter(Boolean)
        .join(" ");

      return `
        <section class="${turnClasses}" data-turn="${escapeHtml(b.turnId)}">
          <header class="chat-turn-head">
            <div class="chat-turn-title-group">
              <span class="chat-turn-pip"></span>
              <span class="chat-turn-id">TURN #${escapeHtml(shortTurn)}</span>
              <span class="chat-turn-count">${items.length} 条消息</span>
              <span class="chat-turn-origin-chip ${originChip.toneClass}">${escapeHtml(originChip.label)}</span>
              ${isRunningTurn ? '<span class="chat-turn-live-tag">雷霆执行中</span>' : ""}
            </div>
            <button type="button" class="chat-trace-link chat-turn-link ${isFocused ? "is-on" : ""}" data-open-trace="${escapeHtml(b.turnId)}">轨迹 →</button>
          </header>
          <div class="chat-turn-body">
            ${items
              .map(
                (m, idx) =>
                  `<div class="chat-turn-slot ${isMulti ? "has-seq" : ""}" data-turn-step="${idx + 1}"><span class="chat-turn-node" aria-hidden="true">${String(idx + 1).padStart(2, "0")}</span>${renderMessageBubble(m, activeTraceTurnId, true, enteringIds.has(m.id))}</div>`,
              )
              .join("")}
          </div>
        </section>`;
    })
    .join("");
}

function renderLoadingSkeleton(): string {
  return `
    <div class="chat-loading-skeleton">
      <div class="chat-skel-head"><span class="hw-pulse-dot"></span><span class="mono">LINKING_CORE &#47;&#47; 正在同步会话链路…</span></div>
      <div class="chat-skel-bar"></div>
      <div class="chat-skel-bar is-short"></div>
      <div class="chat-skel-bar"></div>
    </div>`;
}

function renderLoadErrorPlate(): string {
  return `
    <div class="hw-empty-plate">
      <span class="hw-empty-code">LINK_SYNC_ERR</span>
      <span class="hw-empty-title">会话链路同步失败</span>
      <span class="hw-empty-meta">网络或接口暂时不可用，点击重试重新拉取消息记录</span>
      <button type="button" class="px-btn sm accent" id="chat-retry-load">重新同步</button>
    </div>`;
}

function renderSubagentMenu(
  allSubs: readonly SubagentSummaryItem[],
  viewingSubagentId: string | null,
  showAllSubagents: boolean,
): string {
  if (!allSubs.length) return "";
  const runningCount = allSubs.filter((s) => s.status === "running").length;
  const visibleSubs =
    showAllSubagents || allSubs.length <= 8
      ? allSubs
      : allSubs.filter((sa, idx) => idx < 8 || sa.status === "running" || sa.id === viewingSubagentId);
  return `
    <details class="chat-sub-pop" id="chat-sub-pop">
      <summary class="px-btn sm ${viewingSubagentId ? "accent" : ""}">
        ${runningCount > 0 ? `<span class="hw-pulse-dot amber"></span>` : ""}
        <span>子任务 · ${allSubs.length}</span>
      </summary>
      <div class="chat-sub-menu">
        ${visibleSubs
          .map((sa) => {
            const sm = subagentStatusMeta(sa.status);
            const wsTag = formatSubagentWorkspaceTag(sa.workspace);
            const pipHTML =
              sa.status === "running"
                ? `<span class="hw-pulse-dot amber"></span>`
                : `<span class="p-pip ${sm.pipClass}"></span>`;
            return `
              <div class="chat-sub-menu-row">
                <button type="button" class="m-tree-item chat-sub-item-btn ${viewingSubagentId === sa.id ? "is-on" : ""}" data-sub-pick="${escapeHtml(sa.id)}">
                  <span class="chat-sub-row-top">
                    <span class="chat-sub-menu-main">${pipHTML}<span class="chat-sub-menu-txt">${escapeHtml(sa.summary)}</span></span>
                    <span class="mono muted">${sa.stepsDone}/${sa.stepsTotal}</span>
                  </span>
                  <span class="chat-sub-row-meta mono muted">
                    <span>#${escapeHtml(sa.id.slice(0, 8))}</span>
                    ${wsTag ? `<span>${escapeHtml(wsTag)}</span>` : ""}
                    ${sa.createdAt ? `<span>${escapeHtml(sa.createdAt)}</span>` : ""}
                  </span>
                </button>
                ${sa.status === "running" ? `<button type="button" class="chat-sub-cancel" data-sub-cancel="${escapeHtml(sa.id)}" title="取消子任务">×</button>` : ""}
              </div>`;
          })
          .join("")}
        ${
          allSubs.length > 8
            ? `<button type="button" class="px-btn sm chat-sub-more-btn" data-sub-toggle-all="1">${showAllSubagents ? "收起历史子任务" : `展开全部 ${allSubs.length} 个子任务`}</button>`
            : ""
        }
      </div>
    </details>`;
}

function isSpanIssue(span: TurnSpanItem): boolean {
  if (span.status === "error" || span.status === "failed") return true;
  if (!span.detail || typeof span.detail !== "object" || Array.isArray(span.detail)) return false;
  if (!("cancellation" in span.detail)) return false;
  const cancel = span.detail.cancellation;
  if (!cancel || typeof cancel !== "object" || Array.isArray(cancel)) return false;
  const confirmation = "confirmation" in cancel ? cancel.confirmation : undefined;
  const mayHaveSideEffects = "mayHaveSideEffects" in cancel ? cancel.mayHaveSideEffects : undefined;
  return confirmation === "unknown" || mayHaveSideEffects === true;
}

function renderTraceDrawer(trace: TurnTraceItem, ch: D7State["chat"]): string {
  const visibleSpans = ch.traceIssuesOnly ? trace.spans.filter(isSpanIssue) : trace.spans;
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

function adjustTextareaHeight(fieldEl: HTMLTextAreaElement): void {
  fieldEl.style.height = "auto";
  fieldEl.style.height = `${Math.min(132, Math.max(24, fieldEl.scrollHeight))}px`;
}

export function renderChat(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  ensureSubagentOutsideDismiss();
  const ch = state.chat;
  if (lastRenderedChatState !== ch || !state.authenticated) {
    lastRenderedChatState = state.authenticated ? ch : null;
    seenIdsByThread.clear();
  }
  const activeThread = ch.threads.find((t) => t.key === ch.activeThread) || ch.threads[0]!;
  const isOwnerThread = activeThread.kind === "owner" || activeThread.key === "owner";
  const msgs = ch.messagesByThread[activeThread.key] || [];
  const allSubs = activeThread.subagents;
  const trace = ch.activeTraceTurnId ? ch.turnTraces[ch.activeTraceTurnId] ?? null : null;
  const historyState = ch.historyByThread[activeThread.key];
  const chatBusyLabel = ch.switchCompacting ? "切换模型压缩中" : ch.compacting ? "压缩中" : ch.turnRunning ? "回复中" : "";
  const chatBusy = Boolean(chatBusyLabel);
  const nowMs = Date.now();
  const isResetArmed = ch.resetArmedAt !== null && nowMs - ch.resetArmedAt < 4500;
  const isBrbFiring = Boolean(ch.brbFiringUntil && nowMs < ch.brbFiringUntil);
  const isThreadLoaded = Boolean(ch.loadedThreads?.[activeThread.key]);
  const enteringIds = collectEnteringIds(activeThread.key, msgs, isThreadLoaded);

  const rightHTML = `
    <button type="button" class="px-btn sm ${ch.historyOpen ? "accent" : ""}" id="chat-history-btn">归档历史</button>
    <button type="button" class="px-btn sm" id="chat-compact"${ch.compacting || ch.switchCompacting ? " disabled" : ""}>${ch.switchCompacting ? "切模型压缩中" : ch.compacting ? "压缩中…" : "压缩"}</button>
    ${ch.turnRunning ? `<button type="button" class="px-btn sm danger" id="chat-stop">停止</button>` : ""}
    ${ch.viewingSubagentId ? `<button type="button" class="px-btn sm accent" id="chat-back-parent">返回父会话</button>` : ""}`;

  const stageMainCls = `chat-stage-main${isBrbFiring ? " is-brb-firing" : ""}`;
  let stageMainHtml = "";
  if (ch.historyOpen) {
    const entries = historyState?.entries ?? [];
    stageMainHtml = `
      <div class="${stageMainCls}" id="chat-history-panel">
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
                  .map((e) => {
                    if (e.reset) {
                      return `<div class="chat-msg chat-message is-system system"><div class="chat-msg-meta">${renderSourceIcon("seal")}<span class="chat-src-badge is-system">归档</span><span class="chat-msg-author">${escapeHtml(e.archiveLabel || "上下文重置")}</span><span class="chat-msg-time">${escapeHtml(e.archiveAt || "")}</span></div></div>`;
                    }
                    const meta = summarizeArchiveEntry(e);
                    return `<details class="px-fold chat-tool-fold chat-archive-fold" id="arch-fold-${e.id}"><summary class="chat-archive-sum"><span class="chat-archive-id mono">#${e.id}</span><span class="chat-archive-kind ${escapeHtml(meta.toneClass)}">${escapeHtml(meta.kindLabel)}</span><span class="chat-archive-roles mono muted">${escapeHtml(meta.roleSummary)}</span><span class="chat-archive-preview">${escapeHtml(meta.preview)}</span></summary><div class="m-inline-detail">${e.messages.map((m) => `<pre class="chat-code">${escapeHtml(m.text || "(无文本内容)")}</pre>`).join("")}</div></details>`;
                  })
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
    stageMainHtml = `
      <div class="${stageMainCls}">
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
                  : `<article class="chat-msg chat-message ${e.role === "user" ? "is-user user" : "is-assistant assistant"}"><div class="chat-msg-meta">${renderSourceIcon("subagent")}<span class="chat-src-badge is-system">${e.role === "user" ? "TASK" : "SUB"}</span><span class="chat-msg-author">${e.role === "user" ? "任务" : "子任务"}</span><span class="chat-msg-time">${escapeHtml(e.at || "")}</span></div><div class="chat-msg-body chat-body"><div class="chat-prose">${formatChatProse(e.text || "")}</div></div></article>`,
              )
              .join("") || emptyPlateHTML("SUBAGENT_EMPTY", "暂无子任务历史消息", "等待工具调用或子任务输出")
          }
        </div>
      </div>`;
  } else {
    const isLoadFailed = Boolean(ch.loadFailedThreads?.[activeThread.key]);
    const streamContent = msgs.length
      ? renderMessageStreamItems(msgs, ch.activeTraceTurnId, ch.turnRunning, enteringIds)
      : !isThreadLoaded
        ? isLoadFailed
          ? renderLoadErrorPlate()
          : renderLoadingSkeleton()
        : emptyPlateHTML(
            "CHAT_STANDBY",
            "暂无对话消息",
            isOwnerThread ? "发送指令给 Joule，或等待通道消息" : "外部会话只读预览",
          );
    const composeClasses = [
      "stage-joule-form",
      "chat-compose",
      nowMs < typingUntilMs ? "is-typing" : "",
      ch.sending ? "is-sending" : "",
    ]
      .filter(Boolean)
      .join(" ");
    stageMainHtml = `
      <div class="${stageMainCls}">
        <div class="chat-stream" id="chat-stream-box">
          ${streamContent}
        </div>
        <form class="${composeClasses}" id="chat-send-form">
          <div class="chat-compose-main">
            <span class="stage-joule-caret">&gt;</span>
            <textarea class="stage-joule-input chat-compose-ta" id="chat-input" rows="1" placeholder="${isOwnerThread ? "发送给 Joule…" : "外部会话仅支持只读预览…"}" ${!isOwnerThread ? "disabled" : ""} autocomplete="off">${escapeHtml(ch.drafts[activeThread.key] || "")}</textarea>
          </div>
          <div class="chat-compose-side">
            <span class="chat-compose-hint mono">Enter 发送 · Shift+Enter 换行</span>
            <button type="submit" class="px-btn sm accent" id="chat-send" ${!isOwnerThread || ch.sending ? "disabled" : ""}>${ch.sending ? "发送中" : "发送"}</button>
          </div>
          <div class="chat-charge-rail" aria-hidden="true"></div>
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
        ${renderSubagentMenu(allSubs, ch.viewingSubagentId, ch.showAllSubagents)}
      </div>
      <div class="chat-top-right">
        <span class="hw-sub-pill">${escapeHtml(modelLabel)}</span>
        <span class="hw-sub-pill ${chatBusy ? "is-busy" : state.liveConnected ? "is-live" : ""}" id="chat-status-pill">
          <span class="${chatBusy ? "hw-pulse-dot amber" : state.liveConnected ? "p-pip" : "p-pip muted"}"></span>
          <span>${chatBusyLabel || (state.liveConnected ? "LIVE" : "轮询")}</span>
        </span>
        <button type="button" class="px-btn sm danger chat-brb-btn ${isResetArmed ? "is-armed" : ""}" id="chat-reset">${isResetArmed ? "确认清空" : "归档清空"}</button>
      </div>
    </div>
    <div class="fs-canvas is-fill ${trace ? "has-trace" : ""} m-stagger" style="--row-i:2">
      ${stageMainHtml}
      ${trace ? renderTraceDrawer(trace, ch) : ""}
    </div>`,
  );

  el.querySelector("#chat-back-parent")?.addEventListener("click", () => {
    closeSubagentMenu(el);
    ch.viewingSubagentId = null;
    ch._scrollToBottom = true;
    ch._followBottom = true;
    ctx.refresh();
  });
  el.querySelectorAll<HTMLElement>("[data-thread-pick]").forEach((node) =>
    node.addEventListener("click", () => {
      closeSubagentMenu(el);
      const nextKey = node.dataset.threadPick!;
      ch.activeThread = nextKey;
      ch.viewingSubagentId = null;
      ch.activeTraceTurnId = null;
      ch.historyOpen = false;
      ch.resetArmedAt = null;
      ch._scrollToBottom = true;
      ch._followBottom = true;
      ctx.refresh();
      void ctx.sync.loadChatThread(nextKey);
    }),
  );
  el.querySelector("#chat-history-btn")?.addEventListener("click", () => {
    closeSubagentMenu(el);
    ch.historyOpen = !ch.historyOpen;
    if (ch.historyOpen) {
      ch.viewingSubagentId = null;
      void ctx.sync.loadThreadHistory(activeThread.key, false);
    } else {
      ch._scrollToBottom = true;
      ch._followBottom = true;
      ctx.refresh();
    }
  });
  el.querySelector("#chat-retry-load")?.addEventListener("click", () => {
    delete ch.loadFailedThreads[activeThread.key];
    ctx.refresh();
    void ctx.sync.loadChatThread(activeThread.key);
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
    node.addEventListener("click", () => {
      closeSubagentMenu(el);
      void ctx.sync.openSubagent(node.dataset.subPick!, activeThread.key);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-sub-cancel]").forEach((node) =>
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      void ctx.sync.cancelSubagent(node.dataset.subCancel!, activeThread.key);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-sub-toggle-all]").forEach((node) =>
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      ch.showAllSubagents = !ch.showAllSubagents;
      ctx.refresh({ sync: true });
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
    ctx.burst(e.currentTarget instanceof Element ? e.currentTarget : null);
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
    closeSubagentMenu(el);
    ctx.pulseCore();
    void ctx.sync.compactChat(activeThread.key);
  });
  el.querySelector("#chat-reset")?.addEventListener("click", (ev) => {
    closeSubagentMenu(el);
    const btn = ev.currentTarget instanceof Element ? ev.currentTarget : null;
    const currentlyArmed = ch.resetArmedAt !== null && Date.now() - ch.resetArmedAt < 4500;
    if (!currentlyArmed) {
      const armedStamp = Date.now();
      ch.resetArmedAt = armedStamp;
      if (resetDisarmTimer !== null) clearTimeout(resetDisarmTimer);
      resetDisarmTimer = setTimeout(() => {
        resetDisarmTimer = null;
        if (ch.resetArmedAt === armedStamp) {
          ch.resetArmedAt = null;
          ctx.refreshIfActive("chat");
        }
      }, 4520);
      ctx.refresh({ sync: true });
      return;
    }
    if (resetDisarmTimer !== null) {
      clearTimeout(resetDisarmTimer);
      resetDisarmTimer = null;
    }
    ch.resetArmedAt = null;
    const fireUntil = Date.now() + 420;
    ch.brbFiringUntil = fireUntil;
    seenIdsByThread.delete(activeThread.key);
    ctx.burst(btn);
    ctx.pulseCore("#ff5a36");
    if (brbClearTimer !== null) clearTimeout(brbClearTimer);
    brbClearTimer = setTimeout(() => {
      brbClearTimer = null;
      if (ch.brbFiringUntil === fireUntil) {
        ch.brbFiringUntil = null;
        ctx.refreshIfActive("chat");
      }
    }, 430);
    ctx.refresh({ sync: true });
    void ctx.sync.resetChat(activeThread.key);
  });
  el.querySelector("#chat-stop")?.addEventListener("click", () => {
    void ctx.sync.stopChat(activeThread.key);
  });

  const formEl = el.querySelector<HTMLFormElement>("#chat-send-form");
  const fieldEl = el.querySelector<HTMLTextAreaElement>("#chat-input");
  const prevRestoreSeq = appliedDraftRestoreSeq.get(ch) ?? 0;
  if (ch.draftRestoreSeq !== prevRestoreSeq) {
    const restoredDraft = ch.drafts[activeThread.key];
    if (fieldEl && isOwnerThread) {
      if (!isMorphComposing(fieldEl)) {
        appliedDraftRestoreSeq.set(ch, ch.draftRestoreSeq);
        if (fieldEl.value === "" && restoredDraft) {
          fieldEl.value = restoredDraft;
        }
      }
    } else {
      appliedDraftRestoreSeq.set(ch, ch.draftRestoreSeq);
    }
  }
  if (fieldEl) {
    if (fieldEl.value) {
      adjustTextareaHeight(fieldEl);
    } else {
      fieldEl.style.height = "";
    }
  }

  const submitCompose = (): void => {
    if (!isOwnerThread || ch.sending) return;
    const raw = fieldEl?.value.trim() ?? "";
    if (!raw) return;
    ch.drafts[activeThread.key] = "";
    if (fieldEl) {
      fieldEl.value = "";
      fieldEl.style.height = "";
    }
    typingUntilMs = 0;
    formEl?.classList.remove("is-typing");
    ch._scrollToBottom = true;
    ch._followBottom = true;
    ctx.burst(el.querySelector("#chat-send"));
    ctx.pulseCore("#fcdf00");
    ctx.sendOwnerMessage(raw);
  };

  fieldEl?.addEventListener("input", () => {
    ch.drafts[activeThread.key] = fieldEl.value;
    adjustTextareaHeight(fieldEl);
    typingUntilMs = Date.now() + 450;
    formEl?.classList.add("is-typing");
    if (typingGlowTimer !== null) clearTimeout(typingGlowTimer);
    typingGlowTimer = setTimeout(() => {
      typingGlowTimer = null;
      if (Date.now() >= typingUntilMs) {
        el.querySelector("#chat-send-form")?.classList.remove("is-typing");
      }
    }, 455);
  });
  fieldEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitCompose();
    }
  });
  formEl?.addEventListener("submit", (e) => {
    e.preventDefault();
    submitCompose();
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
