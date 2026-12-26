import type {
  ChatMessageItem,
  ChatStepItem,
  D7State,
  SubagentSummaryItem,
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
  isSpanDetailFetchable,
  renderTraceDrawer,
  renderTraceFullInspector,
} from "./chat-trace";
import { bindTraceFormatInteractions } from "./trace-format";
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

type SourceIconKind = "github" | "gmail" | "outlook" | "mail" | "subagent" | "schedule" | "seal" | "agent" | "qq" | "web";

type StreamBlock = { kind: "turn"; turnId: string } | { kind: "message"; msg: ChatMessageItem };

interface CardPresentation {
  roleClasses: "is-user user" | "is-assistant assistant" | "is-system system";
  side: "left" | "right";
  variantClass:
    | ""
    | "chat-card-github"
    | "chat-card-gmail"
    | "chat-card-outlook"
    | "chat-card-mail"
    | "chat-card-subagent"
    | "chat-card-schedule"
    | "chat-card-commitment"
    | "chat-card-proposal"
    | "chat-card-agent";
  iconKind: SourceIconKind;
  badgeText: string;
  badgeTone: "is-qq" | "is-web" | "is-mail" | "is-gmail" | "is-outlook" | "is-github" | "is-system";
  authorLabel: string;
  subLabel: string;
}

const seenIdsByThread = new Map<string, Set<string>>();
const openBatchFoldIds = new Set<string>();
const openPropFoldIds = new Set<string>();
let activeUsedIcons: Set<SourceIconKind> | null = null;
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

function shortId(id: string, len = 10): string {
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

const SOURCE_ICON_SPECS: Record<
  SourceIconKind,
  { brand?: boolean; w: number; h: number; viewBox: string; body: string }
> = {
  github: {
    brand: true,
    w: 15,
    h: 15,
    viewBox: "0 0 16 16",
    body: `<circle cx="8" cy="8" r="7.4" fill="#21262D" stroke="#30363D" stroke-width="1"/><path fill="#F0F6FC" d="M8 2.3a5.7 5.7 0 0 0-1.8 11.1c.28.05.39-.12.39-.27v-.98c-1.58.34-1.92-.76-1.92-.76-.26-.66-.63-.83-.63-.83-.52-.35.04-.35.04-.35.57.04.87.59.87.59.51.87 1.33.62 1.66.47.05-.37.2-.62.36-.76-1.26-.14-2.59-.63-2.59-2.81 0-.62.22-1.13.59-1.53-.06-.14-.26-.72.06-1.51 0 0 .48-.15 1.56.59a5.4 5.4 0 0 1 2.85 0c1.09-.74 1.56-.59 1.56-.59.31.79.11 1.37.06 1.51.37.4.59.91.59 1.53 0 2.19-1.33 2.67-2.6 2.81.2.18.39.53.39 1.07v1.58c0 .15.1.33.39.27A5.7 5.7 0 0 0 8 2.3Z"/>`,
  },
  gmail: {
    brand: true,
    w: 16,
    h: 14,
    viewBox: "0 0 24 18",
    body: `<path fill="#4285F4" d="M2 18h3.5V8.7L0 4.6V16a2 2 0 0 0 2 2Z"/><path fill="#34A853" d="M18.5 18H22a2 2 0 0 0 2-2V4.6l-5.5 4.1V18Z"/><path fill="#FBBC04" d="M18.5 2v6.7L24 4.6V2.5a2.5 2.5 0 0 0-4-2L18.5 2Z"/><path fill="#EA4335" d="M5.5 8.7V2L12 6.9 18.5 2v6.7L12 13.6 5.5 8.7Z"/><path fill="#C5221F" d="M0 2.5v2.1l5.5 4.1V2L4 .5a2.5 2.5 0 0 0-4 2Z"/>`,
  },
  outlook: {
    brand: true,
    w: 16,
    h: 15,
    viewBox: "0 0 24 22",
    body: `<rect x="8.5" y="2" width="14.5" height="17" rx="2" fill="#0364B8"/><path fill="#28A8EA" d="M23 11.2 15.8 15.8 8.5 11.2V17a2 2 0 0 0 2 2H21a2 2 0 0 0 2-2v-5.8Z"/><path fill="#50D9FF" d="M21 2H10.5a2 2 0 0 0-2 2v1.2l7.3 4.6L23 5.2V4a2 2 0 0 0-2-2Z"/><path fill="#1490DF" d="M8.5 5.2v6l7.3 4.6L23 11.2v-6l-7.2 4.6-7.3-4.6Z"/><rect x="1" y="4.5" width="12.5" height="12.5" rx="2.2" fill="#0364B8" stroke="#50D9FF" stroke-opacity="0.35" stroke-width="0.8"/><circle cx="7.25" cy="10.75" r="3.4" fill="none" stroke="#FFFFFF" stroke-width="1.9"/>`,
  },
  qq: {
    brand: true,
    w: 15,
    h: 16,
    viewBox: "0 0 24 26",
    body: `<ellipse cx="12" cy="14" rx="7.6" ry="8.4" fill="#1F2937"/><ellipse cx="12" cy="16.4" rx="5.1" ry="5.5" fill="#F8FAFC"/><circle cx="9.2" cy="9.4" r="1.45" fill="#F8FAFC"/><circle cx="14.8" cy="9.4" r="1.45" fill="#F8FAFC"/><circle cx="9.5" cy="9.4" r="0.7" fill="#0F172A"/><circle cx="14.5" cy="9.4" r="0.7" fill="#0F172A"/><path fill="#FFAE00" d="M8.3 11.9c2.2-1.1 5.2-1.1 7.4 0-1.1 1.6-2.4 2.2-3.7 2.2s-2.6-.6-3.7-2.2Z"/><path fill="#EB1923" d="M4.6 13.7c2.4 1.6 12.4 1.6 14.8 0l-.5 2.4c-2.5 1.3-11.3 1.3-13.8 0l-.5-2.4Z"/><path fill="#EB1923" d="M8 15.8h2.6l-.8 4.4-1.8-.9V15.8Z"/><ellipse cx="8.5" cy="23.2" rx="3.1" ry="1.5" fill="#FFAE00"/><ellipse cx="15.5" cy="23.2" rx="3.1" ry="1.5" fill="#FFAE00"/>`,
  },
  mail: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"><rect x="1.8" y="3.3" width="12.4" height="9.4" rx="1.2"/><path d="M2.3 4.2 8 8.6l5.7-4.4"/></g>`,
  },
  subagent: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="2.1"/><circle cx="3" cy="3.5" r="1.4"/><circle cx="13" cy="3.5" r="1.4"/><circle cx="8" cy="13.4" r="1.4"/><path d="M4.2 4.5 6.4 6.5M11.8 4.5 9.6 6.5M8 10.1V12"/></g>`,
  },
  schedule: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"><circle cx="8" cy="8.5" r="5.5"/><path d="M6.2 1.6h3.6M8 5.4v3.2l2.3 1.4"/></g>`,
  },
  seal: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"><path d="M8 1.6 13.4 3.8v4.3c0 3.2-2.2 5.4-5.4 6.4-3.2-1-5.4-3.2-5.4-6.4V3.8L8 1.6Z"/><path d="m5.6 8.1 1.7 1.7 3.2-3.3"/></g>`,
  },
  agent: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.4h10.5l-2.4-2.3M13.5 10.6H3l2.4 2.3"/></g>`,
  },
  web: {
    w: 14,
    h: 14,
    viewBox: "0 0 16 16",
    body: `<g fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.2"/><path d="m4.4 6 2.4 2-2.4 2M8.4 10.2h3"/></g>`,
  },
};

function renderSourceIcon(kind: SourceIconKind): string {
  const spec = SOURCE_ICON_SPECS[kind];
  const cls = spec.brand ? "chat-src-icon is-brand" : "chat-src-icon";
  if (activeUsedIcons) {
    activeUsedIcons.add(kind);
    return `<svg class="${cls}" width="${spec.w}" height="${spec.h}" viewBox="${spec.viewBox}" aria-hidden="true"><use href="#chat-src-ico-${kind}"></use></svg>`;
  }
  return `<svg class="${cls}" width="${spec.w}" height="${spec.h}" viewBox="${spec.viewBox}" aria-hidden="true">${spec.body}</svg>`;
}

function renderSourceIconDefs(icons: ReadonlySet<SourceIconKind>): string {
  if (!icons.size) return "";
  const symbols = Array.from(icons, (kind) => {
    const spec = SOURCE_ICON_SPECS[kind];
    return `<symbol id="chat-src-ico-${kind}" viewBox="${spec.viewBox}">${spec.body}</symbol>`;
  }).join("");
  return `<svg id="chat-icon-defs" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none" aria-hidden="true"><defs>${symbols}</defs></svg>`;
}

function resolveCardPresentation(m: ChatMessageItem, card: ParsedChatCard): CardPresentation {
  switch (card.kind) {
    case "event_batch": {
      const srcLower = card.batch.source.toLowerCase();
      const isGh = srcLower === "github";
      if (card.batch.isMail) {
        if (srcLower === "gmail") {
          return {
            roleClasses: "is-system system",
            side: "right",
            variantClass: "chat-card-gmail",
            iconKind: "gmail",
            badgeText: "GMAIL",
            badgeTone: "is-gmail",
            authorLabel: "Gmail 邮件批次",
            subLabel: "",
          };
        }
        if (srcLower === "outlook") {
          return {
            roleClasses: "is-system system",
            side: "right",
            variantClass: "chat-card-outlook",
            iconKind: "outlook",
            badgeText: "OUTLOOK",
            badgeTone: "is-outlook",
            authorLabel: "Outlook 邮件批次",
            subLabel: "",
          };
        }
        return {
          roleClasses: "is-system system",
          side: "right",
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
        side: "right",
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
      if (srcLower === "gmail") {
        return {
          roleClasses: "is-system system",
          side: "right",
          variantClass: "chat-card-gmail",
          iconKind: "gmail",
          badgeText: "GMAIL",
          badgeTone: "is-gmail",
          authorLabel: card.sender || m.name || "外部来信",
          subLabel: "Gmail",
        };
      }
      if (srcLower === "outlook") {
        return {
          roleClasses: "is-system system",
          side: "right",
          variantClass: "chat-card-outlook",
          iconKind: "outlook",
          badgeText: "OUTLOOK",
          badgeTone: "is-outlook",
          authorLabel: card.sender || m.name || "外部来信",
          subLabel: "Outlook",
        };
      }
      return {
        roleClasses: "is-system system",
        side: "right",
        variantClass: "chat-card-mail",
        iconKind: "mail",
        badgeText: "MAIL",
        badgeTone: "is-mail",
        authorLabel: card.sender || m.name || "外部来信",
        subLabel: "Joule 邮箱",
      };
    }
    case "subagent_report":
      return {
        roleClasses: "is-system system",
        side: "right",
        variantClass: "chat-card-subagent",
        iconKind: "subagent",
        badgeText: "SUBAGENT",
        badgeTone: "is-system",
        authorLabel: "子任务汇报",
        subLabel: card.report.shortId ? `#${card.report.shortId}` : "",
      };
    case "schedule":
      return {
        roleClasses: "is-system system",
        side: "right",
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
        side: "right",
        variantClass: "chat-card-commitment",
        iconKind: "seal",
        badgeText: "COMMIT",
        badgeTone: "is-system",
        authorLabel: "到期承诺提醒",
        subLabel: "",
      };
    case "proposal":
      return {
        roleClasses: "is-system system",
        side: "right",
        variantClass: "chat-card-proposal",
        iconKind: "seal",
        badgeText: "PROPOSAL",
        badgeTone: "is-system",
        authorLabel: "提案已批准",
        subLabel: "",
      };
    case "agent_comm":
      return {
        roleClasses: "is-system system",
        side: card.direction === "in" ? "right" : "left",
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
          side: m.role === "user" ? "right" : "left",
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
          side: "right",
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
        side: "left",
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
      if (bSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-outlook" };
      if (bSrc === "gmail") return { label: "GMAIL", toneClass: "is-gmail" };
      if (card.batch.isMail) return { label: "MAIL", toneClass: "is-mail" };
      return { label: card.batch.source.toUpperCase() || "EVENT", toneClass: "is-system" };
    }
    case "inbound_mail":
      if (normSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-outlook" };
      if (normSrc === "gmail") return { label: "GMAIL", toneClass: "is-gmail" };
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
      if (normSrc === "outlook") return { label: "OUTLOOK", toneClass: "is-outlook" };
      if (normSrc === "gmail") return { label: "GMAIL", toneClass: "is-gmail" };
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

function githubActionTone(tag: string): string {
  const t = tag.trim().toLowerCase();
  if (t === "merged") return "is-merged";
  if (t === "success" || t === "approved" || t === "opened" || t === "published" || t === "released") return "is-ok";
  if (t === "failure" || t === "request changes" || t === "timed_out" || t === "closed") return "is-err";
  return "";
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
        ${it.actionTag ? `<span class="chat-event-action ${githubActionTone(it.actionTag)}">${escapeHtml(it.actionTag)}</span>` : ""}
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
          ? `<details class="px-fold chat-batch-fold" id="batch-fold-${escapeHtml(msgId)}" data-batch-fold="${escapeHtml(msgId)}"${openBatchFoldIds.has(msgId) ? " open" : ""}><summary>其余 ${extraItems.length} ${unit}</summary>${openBatchFoldIds.has(msgId) ? `<div class="chat-event-list">${extraItems.map((it) => renderEventBatchItem(it, batch.isMail)).join("")}</div>` : ""}</details>`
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
                ? `<button type="button" class="chat-report-jump" data-sub-pick="${escapeHtml(report.subagentId)}">子任务 #${escapeHtml(report.shortId)} →</button>`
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
              <span class="px-badge warn">到期承诺提醒</span>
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
              ? `<details class="px-fold chat-spec-fold" id="prop-fold-${escapeHtml(msgId)}" data-prop-fold="${escapeHtml(msgId)}"${openPropFoldIds.has(msgId) ? " open" : ""}><summary>查看已审参数</summary>${openPropFoldIds.has(msgId) ? `<pre class="chat-code">${escapeHtml(pr.payload)}</pre>` : ""}</details>`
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
    pres.side === "right" && pres.roleClasses !== "is-user user" ? "is-right" : "",
    pres.side === "left" && pres.roleClasses === "is-system system" ? "is-left" : "",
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
              ${isRunningTurn ? '<span class="chat-turn-live-tag">运行中</span>' : ""}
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
      <div class="chat-skel-head"><span class="hw-pulse-dot"></span><span class="mono">正在加载对话…</span></div>
      <div class="chat-skel-bar"></div>
      <div class="chat-skel-bar is-short"></div>
      <div class="chat-skel-bar"></div>
    </div>`;
}

function renderLoadErrorPlate(): string {
  return `
    <div class="hw-empty-plate">
      <span class="hw-empty-code">LOAD_FAILED</span>
      <span class="hw-empty-title">对话加载失败</span>
      <span class="hw-empty-meta">网络或接口暂时不可用，请重试</span>
      <button type="button" class="px-btn sm accent" id="chat-retry-load">重试</button>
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
    openBatchFoldIds.clear();
    openPropFoldIds.clear();
  }
  const usedIcons = new Set<SourceIconKind>();
  activeUsedIcons = usedIcons;
  let stageMainHtml = "";
  let rightHTML = "";
  let modelLabel = "";
  let trace: D7State["chat"]["turnTraces"][string] | null = null;
  let traceExpanded = false;
  let streamStayedMounted = false;
  let wasNearBottom = true;
  let iconDefsHtml = "";
  const activeThread = ch.threads.find((t) => t.key === ch.activeThread) || ch.threads[0]!;
  const isOwnerThread = activeThread.kind === "owner" || activeThread.key === "owner";
  const msgs = ch.messagesByThread[activeThread.key] || [];
  const allSubs = activeThread.subagents;
  const chatBusyLabel = ch.switchCompacting ? "切换模型压缩中" : ch.compacting ? "压缩中" : ch.turnRunning ? "回复中" : "";
  const chatBusy = Boolean(chatBusyLabel);
  const nowMs = Date.now();
  const isResetArmed = ch.resetArmedAt !== null && nowMs - ch.resetArmedAt < 4500;
  const isBrbFiring = Boolean(ch.brbFiringUntil && nowMs < ch.brbFiringUntil);
  try {
    trace = ch.activeTraceTurnId ? ch.turnTraces[ch.activeTraceTurnId] ?? null : null;
    traceExpanded = Boolean(trace && ch.traceDetailExpanded);
    const historyState = ch.historyByThread[activeThread.key];
    const isThreadLoaded = Boolean(ch.loadedThreads?.[activeThread.key]);
    const enteringIds = collectEnteringIds(activeThread.key, msgs, isThreadLoaded);

    rightHTML = `
    <button type="button" class="px-btn sm ${ch.historyOpen ? "accent" : ""}" id="chat-history-btn">归档历史</button>
    <button type="button" class="px-btn sm" id="chat-compact"${ch.compacting || ch.switchCompacting ? " disabled" : ""}>${ch.switchCompacting ? "切模型压缩中" : ch.compacting ? "压缩中…" : "压缩"}</button>
    ${ch.turnRunning ? `<button type="button" class="px-btn sm danger" id="chat-stop">停止</button>` : ""}
    ${ch.viewingSubagentId ? `<button type="button" class="px-btn sm accent" id="chat-back-parent">返回父会话</button>` : ""}`;

    const stageMainCls = `chat-stage-main${isBrbFiring ? " is-brb-firing" : ""}`;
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
    const lastReset = ch.lastResetByThread?.[activeThread.key] ?? null;
    const archiveDivider = lastReset
      ? `<div class="chat-archive-divider">
          <span class="chat-archive-divider-line" aria-hidden="true"></span>
          <span class="chat-archive-divider-pill">
            <span>已归档 · ${escapeHtml(lastReset.label)} · ${escapeHtml(lastReset.at)}</span>
            <button type="button" class="chat-archive-divider-link" id="chat-open-archive">查看归档历史 →</button>
          </span>
          <span class="chat-archive-divider-line" aria-hidden="true"></span>
        </div>`
      : "";
    const streamContent = msgs.length
      ? `${archiveDivider}${renderMessageStreamItems(msgs, ch.activeTraceTurnId, ch.turnRunning, enteringIds)}`
      : !isThreadLoaded
        ? isLoadFailed
          ? renderLoadErrorPlate()
          : renderLoadingSkeleton()
        : lastReset
          ? `<div class="hw-empty-plate chat-archived-plate">
              <span class="hw-empty-code">SESSION_ARCHIVED</span>
              <span class="hw-empty-title">会话已归档，当前上下文已清空</span>
              <span class="hw-empty-meta">${escapeHtml(lastReset.label)} · ${escapeHtml(lastReset.at)} · 归档前记录保留在「归档历史」</span>
              <button type="button" class="px-btn sm accent" id="chat-open-archive">查看归档历史</button>
            </div>`
          : emptyPlateHTML(
              "CHAT_STANDBY",
              "暂无对话消息",
              isOwnerThread ? "发送消息给 Joule，或等待新消息" : "外部会话只读预览",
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

    modelLabel = state.model.current.effort
      ? `${state.model.current.id} · ${state.model.current.effort}`
      : state.model.current.id;

    const existingStream = el.querySelector<HTMLElement>("#chat-stream-box");
    streamStayedMounted = Boolean(existingStream);
    const hasScrollableExisting = Boolean(
      existingStream && existingStream.scrollHeight > existingStream.clientHeight + 2,
    );
    if (!ch._scrollToBottom && hasScrollableExisting && existingStream && !isChatStreamNearBottom(existingStream)) {
      ch._followBottom = false;
    }
    wasNearBottom = existingStream ? isChatStreamNearBottom(existingStream) : true;
    iconDefsHtml = renderSourceIconDefs(usedIcons);
  } finally {
    activeUsedIcons = null;
  }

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
    <div class="fs-canvas is-fill ${traceExpanded ? "has-trace-full" : trace ? "has-trace" : ""} m-stagger" style="--row-i:2">
      ${iconDefsHtml}
      ${
        traceExpanded && trace
          ? renderTraceFullInspector(trace, ch)
          : `${stageMainHtml}${trace ? renderTraceDrawer(trace, ch) : ""}`
      }
    </div>`,
  );

  el.querySelectorAll<HTMLDetailsElement>("[data-batch-fold]").forEach((fold) =>
    fold.addEventListener("toggle", () => {
      const id = fold.dataset.batchFold;
      if (!id) return;
      if (fold.open && !openBatchFoldIds.has(id)) {
        openBatchFoldIds.add(id);
        ctx.refresh({ sync: true });
      } else if (!fold.open && openBatchFoldIds.has(id)) {
        openBatchFoldIds.delete(id);
        ctx.refresh({ sync: true });
      }
    }),
  );
  el.querySelectorAll<HTMLDetailsElement>("[data-prop-fold]").forEach((fold) =>
    fold.addEventListener("toggle", () => {
      const id = fold.dataset.propFold;
      if (!id) return;
      if (fold.open && !openPropFoldIds.has(id)) {
        openPropFoldIds.add(id);
        ctx.refresh({ sync: true });
      } else if (!fold.open && openPropFoldIds.has(id)) {
        openPropFoldIds.delete(id);
        ctx.refresh({ sync: true });
      }
    }),
  );

  el.querySelector("#chat-back-parent")?.addEventListener("click", () => {
    closeSubagentMenu(el);
    ch.viewingSubagentId = null;
    ch.traceDetailExpanded = false;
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
      ch.traceDetailExpanded = false;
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
      ch.traceDetailExpanded = false;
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
  el.querySelector("#chat-open-archive")?.addEventListener("click", () => {
    closeSubagentMenu(el);
    ch.historyOpen = true;
    ch.viewingSubagentId = null;
    ch.traceDetailExpanded = false;
    void ctx.sync.loadThreadHistory(activeThread.key, false);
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
  const selectAndLoadSpan = (spanId: string): void => {
    ch.selectedSpanId = spanId;
    ch.traceDetailExpanded = true;
    ch.traceDetailContextLimit = 24;
    ctx.refresh({ sync: true });
    const targetSpan = trace?.spans.find((s) => s.id === spanId) ?? null;
    if (isSpanDetailFetchable(targetSpan)) {
      void ctx.sync.loadTraceSpanDetail(targetSpan.id, targetSpan.kind);
    }
  };

  el.querySelectorAll<HTMLElement>("[data-open-trace]").forEach((node) =>
    node.addEventListener("click", () => {
      const tid = node.dataset.openTrace!;
      if (ch.activeTraceTurnId === tid) {
        ch.activeTraceTurnId = null;
        ch.selectedSpanId = null;
        ch.traceDetailExpanded = false;
        ctx.refresh();
        return;
      }
      const cached = ch.turnTraces[tid];
      if (cached) {
        ch.activeTraceTurnId = tid;
        ch.selectedSpanId = null;
        ch.traceDetailExpanded = false;
        ch.traceDetailContextLimit = 24;
        ctx.refresh();
        return;
      }
      ch.selectedSpanId = null;
      ch.traceDetailExpanded = false;
      void ctx.sync.openTurnTrace(tid, activeThread.key);
    }),
  );
  el.querySelector("#trace-close")?.addEventListener("click", () => {
    ch.activeTraceTurnId = null;
    ch.selectedSpanId = null;
    ch.traceDetailExpanded = false;
    ctx.refresh();
  });
  el.querySelector("#trace-expand-close")?.addEventListener("click", () => {
    ch.traceDetailExpanded = false;
    ch.selectedSpanId = null;
    ch._scrollToBottom = false;
    ctx.refresh({ sync: true });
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
  el.querySelectorAll<HTMLElement>("[data-trace-node]").forEach((node) => {
    node.addEventListener("click", () => {
      selectAndLoadSpan(node.dataset.traceNode!);
    });
  });
  el.querySelectorAll<HTMLElement>("[data-trace-jump-span]").forEach((node) =>
    node.addEventListener("click", () => {
      const targetId = node.dataset.traceJumpSpan;
      if (targetId) selectAndLoadSpan(targetId);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-trace-detail-retry]").forEach((node) =>
    node.addEventListener("click", () => {
      const id = node.dataset.traceDetailRetry;
      const kind = node.dataset.traceDetailKind;
      if (id && (kind === "model" || kind === "tool")) {
        void ctx.sync.loadTraceSpanDetail(id, kind, true);
      }
    }),
  );
  el.querySelector("#trace-ctx-more")?.addEventListener("click", () => {
    ch.traceDetailContextLimit += 30;
    ctx.refresh({ sync: true });
  });
  el.querySelectorAll<HTMLElement>("[data-trace-mode]").forEach((btn) =>
    btn.addEventListener("click", () => {
      ch.traceViewMode = btn.dataset.traceMode === "raw" ? "raw" : "styled";
      ctx.refresh({ sync: true });
    }),
  );
  if (traceExpanded) {
    bindTraceFormatInteractions(el);
  }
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
