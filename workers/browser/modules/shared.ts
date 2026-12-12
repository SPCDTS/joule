import type { D7State, TurnTraceItem } from "../d7-state";
import type { D7SyncController } from "../d7-sync";

export const MODULE_SUBTABS: Record<string, string[]> = {
  memory: ["entries", "mind", "commitments", "skills", "threads"],
  events: ["sources", "mail", "audit"],
  mcp: ["servers", "cua", "cf"],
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
  refresh(): void;
  rehydrate(id: string): void;
  refreshIfActive(id: string): void;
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

export function setHtml(el: Element, html: string): void {
  if (!html) {
    el.replaceChildren();
    return;
  }
  el.replaceChildren(document.createRange().createContextualFragment(html));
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
      name: state.chat.viewingSubagentId ? `子任务 · ${state.chat.viewingSubagentId}` : (curThread?.name || "对话"),
      badge: state.chat.viewingSubagentId ? "只读" : state.liveConnected ? "LIVE" : "轮询",
      tone: state.chat.turnRunning ? "amber" : "green",
    },
    model: { name: "模型", badge: `r${state.model.revNum}`, tone: "green" },
    usage: { name: "用量", badge: "", tone: "green" },
    qq: { name: "IM", badge: qqB, tone: qqTone },
    memory: { name: "记忆", badge: String(state.memory.items.filter((m) => m.status === "active").length), tone: "green" },
    events: { name: "事件源", badge: "", tone: "green" },
    cron: { name: "定时任务", badge: `${state.cron.schedules.filter((s) => s.enabled).length}/${state.cron.schedules.length}`, tone: "green" },
    sandbox: { name: "沙箱", badge: `${state.sandbox.resources.length}/256`, tone: "green" },
    mcp: { name: "MCP", badge: "", tone: "green" },
    proposals: {
      name: "提案",
      badge: String(state.proposals.items.filter((p) => p.status === "pending").length),
      tone: state.proposals.items.some((p) => p.status === "pending") ? "amber" : "green",
    },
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
        `<div class="hd-spec-row"><span class="hd-spec-k">${escapeHtml(lbl)}</span><span class="hd-spec-v ${tone || ""}" title="${escapeHtml(val)}">${escapeHtml(val)}</span></div>`,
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
