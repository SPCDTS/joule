import type { D7State, ExternalInboxView, ProposalItemView } from "../d7-state";
import {
  PAGE_SIZE,
  emptyPlateHTML,
  escapeHtml,
  pagerHTML,
  parseJsonKvPairs,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
  subtabsHTML,
  type ModCtx,
} from "./shared";

interface StatusVisual {
  label: string;
  badgeCls: string;
}

let handledOnly = false;
let propPage = 1;
let inboxPage = 1;

function getProposalStatusVisual(status: string): StatusVisual {
  if (status === "pending") return { label: "待审批", badgeCls: "warn" };
  if (status === "approved") return { label: "已批准", badgeCls: "ok" };
  if (status === "executed") return { label: "已执行", badgeCls: "ok" };
  if (status === "rejected") return { label: "已拒绝", badgeCls: "err" };
  return { label: status, badgeCls: "" };
}

function getInboxStatusVisual(status: string): StatusVisual {
  if (status === "unread") return { label: "未读", badgeCls: "warn" };
  if (status === "acked" || status === "read") return { label: "已读", badgeCls: "ok" };
  if (status === "dismissed") return { label: "已忽略", badgeCls: "" };
  return { label: status, badgeCls: "" };
}

function formatJsonPretty(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "{}";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return trimmed;
  }
}

function renderProposalSpotlight(prop: ProposalItemView | null, filterDesc: string): string {
  if (!prop) {
    return `
      <div class="prop-empty-spotlight">
        ${emptyPlateHTML(
          "PROPOSAL_QUEUE_CLEAR",
          "当前筛选下无提案",
          `${filterDesc} · 可切换筛选条件查看其他审批记录`,
        )}
        <button type="button" class="px-btn sm" id="prop-undo">查看全部</button>
      </div>`;
  }

  const st = getProposalStatusVisual(prop.status);
  const tier = prop.tier || 2;
  const kvPairs = parseJsonKvPairs(prop.payload);
  const prettyPayload = formatJsonPretty(prop.payload);
  const rationaleText =
    prop.status === "pending"
      ? `该操作属于 Tier-${tier} 受控能力（${prop.action}），需经主人审批确认后方可按原参数重放执行。`
      : `该提案已裁决为「${st.label}」（${prop.decidedAt || prop.at}），审计参数快照已只读封存。`;

  const paramsHTML =
    kvPairs.length > 0
      ? `<section class="prop-detail-sec">
          <div class="prop-sec-label">关键参数</div>
          <div class="prop-kv-list">
            ${kvPairs
              .map(
                ([k, v]) => `
                  <div class="prop-kv-item">
                    <span class="prop-kv-k">${escapeHtml(k)}</span>
                    <span class="prop-kv-v">${escapeHtml(v)}</span>
                  </div>`,
              )
              .join("")}
          </div>
        </section>`
      : "";

  const resultHTML = prop.resultJson
    ? `<section class="prop-detail-sec">
        <div class="prop-sec-label">执行回执</div>
        <pre class="prop-payload-view is-result">${escapeHtml(formatJsonPretty(prop.resultJson))}</pre>
      </section>`
    : "";

  return `
    <div class="prop-spotlight-head">
      <div class="prop-spotlight-badges">
        <span class="prop-severity-crest ${tier >= 2 ? "is-t2" : "is-t1"}">TIER ${tier}</span>
        <span class="px-badge ${st.badgeCls}">${escapeHtml(st.label)}</span>
        <span class="prop-action-pill">${escapeHtml(prop.action)}</span>
        <span class="mono muted prop-id-tag">#${escapeHtml(prop.id.slice(0, 8))}</span>
      </div>
      <h2 class="prop-spotlight-title">${escapeHtml(prop.title)}</h2>
      <div class="prop-provenance">
        <span>来源会话：${escapeHtml(prop.thread)}</span>
        <span>·</span>
        <span>发起时间：${escapeHtml(prop.at)}</span>
        ${prop.decidedAt ? `<span>·</span><span>裁决时间：${escapeHtml(prop.decidedAt)}</span>` : ""}
      </div>
    </div>
    <div class="prop-spotlight-body">
      <div class="prop-rationale">${escapeHtml(rationaleText)}</div>
      ${paramsHTML}
      <section class="prop-detail-sec">
        <div class="prop-sec-label">载荷详情</div>
        <pre class="prop-payload-view">${escapeHtml(prettyPayload)}</pre>
      </section>
      ${resultHTML}
    </div>
    <div class="prop-spotlight-foot">
      ${
        prop.status === "pending"
          ? `<div class="prop-action-bar">
              <button type="button" class="px-btn lg danger" data-p-act="reject" data-p-id="${escapeHtml(prop.id)}">拒绝</button>
              <button type="button" class="px-btn lg accent" data-p-act="approve" data-p-id="${escapeHtml(prop.id)}">批准执行</button>
            </div>`
          : `<div class="prop-decided-note">
              <span class="px-badge ${st.badgeCls}">已裁决 · ${escapeHtml(st.label)}</span>
              <span class="mono muted">${escapeHtml(prop.decidedAt || prop.at)}</span>
            </div>`
      }
    </div>`;
}

function renderInboxReader(entry: ExternalInboxView | null): string {
  if (!entry) {
    return `
      <div class="prop-empty-spotlight">
        ${emptyPlateHTML(
          "INBOX_CLEAR",
          "外联收件箱为空",
          "当前没有来自外部通道的待阅转达消息。",
        )}
      </div>`;
  }

  const st = getInboxStatusVisual(entry.status);
  const excerpt = entry.rawExcerpt || entry.summary || "（无原始内容）";
  const channelLabel = entry.channel === "qq" ? "IM" : entry.channel;

  return `
    <div class="prop-spotlight-head">
      <div class="prop-spotlight-badges">
        <span class="hw-sub-pill">${escapeHtml(channelLabel)}</span>
        <span class="px-badge ${st.badgeCls}">${escapeHtml(st.label)}</span>
        <span class="mono muted prop-id-tag">#${escapeHtml(entry.id.slice(0, 8))}</span>
      </div>
      <h2 class="prop-spotlight-title">${escapeHtml(entry.from)}</h2>
      <div class="prop-provenance">
        <span>发件 ID：${escapeHtml(entry.senderId || "—")}</span>
        <span>·</span>
        <span>投递时间：${escapeHtml(entry.at)}</span>
      </div>
    </div>
    <div class="prop-spotlight-body">
      <section class="prop-detail-sec">
        <div class="prop-sec-label">转达摘要</div>
        <div class="prop-reader-summary">${escapeHtml(entry.summary || "（无摘要）")}</div>
      </section>
      <section class="prop-detail-sec">
        <div class="prop-sec-label">原始消息内容</div>
        <pre class="prop-payload-view prop-reader-excerpt">${escapeHtml(excerpt)}</pre>
      </section>
    </div>
    <div class="prop-spotlight-foot">
      ${
        entry.status === "unread"
          ? `<div class="prop-action-bar">
              <button type="button" class="px-btn lg" data-ex-act="dismiss" data-ex-id="${escapeHtml(entry.id)}">忽略</button>
              <button type="button" class="px-btn lg accent" data-ex-act="ack" data-ex-id="${escapeHtml(entry.id)}">标为已读</button>
            </div>`
          : `<div class="prop-decided-note">
              <span class="px-badge ${st.badgeCls}">已处理 · ${escapeHtml(st.label)}</span>
              <span class="mono muted">${escapeHtml(entry.at)}</span>
            </div>`
      }
    </div>`;
}

export function renderProposal(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  const pr = state.proposals;
  const filtered = pr.items.filter((p) => {
    if (handledOnly && !pr.statusFilter) return p.status !== "pending";
    return !pr.statusFilter || p.status === pr.statusFilter;
  });

  const propTotalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  propPage = Math.min(Math.max(1, propPage), propTotalPages);
  const propSlice = filtered.slice((propPage - 1) * PAGE_SIZE, propPage * PAGE_SIZE);
  const activeProp = filtered.find((p) => p.id === pr.selectedId) || propSlice[0] || filtered[0] || null;

  const inboxTotalPages = Math.max(1, Math.ceil(pr.inbox.length / PAGE_SIZE));
  inboxPage = Math.min(Math.max(1, inboxPage), inboxTotalPages);
  const inboxSlice = pr.inbox.slice((inboxPage - 1) * PAGE_SIZE, inboxPage * PAGE_SIZE);
  const activeInbox = pr.inbox.find((i) => i.id === pr.selectedInboxId) || inboxSlice[0] || pr.inbox[0] || null;

  const pendingCount = pr.items.filter((p) => p.status === "pending").length;
  const unreadCount = pr.inbox.filter((i) => i.status === "unread").length;

  const activePill = handledOnly && !pr.statusFilter ? "handled" : pr.statusFilter === "pending" ? "pending" : !pr.statusFilter ? "all" : "";
  const filterDesc = activePill === "handled" ? "筛选：已处理" : pr.statusFilter ? `筛选：${getProposalStatusVisual(pr.statusFilter).label}` : "筛选：全部";

  const headerFilterHTML =
    pr.subtab === "proposals"
      ? `<select class="px-select" id="prop-st-f">${(
          [
            ["", "全部"],
            ["pending", "待审批"],
            ["approved", "已批准"],
            ["rejected", "已拒绝"],
            ["executed", "已执行"],
          ] as const
        )
          .map(([v, l]) => `<option value="${v}" ${!handledOnly && pr.statusFilter === v ? "selected" : ""}>${l}</option>`)
          .join("")}</select>`
      : "";

  const proposalsBodyHTML = `
    <div class="fs-split is-fill prop-split">
      <div class="fs-card prop-list-pane">
        <div class="fs-card-head">
          <span class="fs-card-title">审批队列</span>
          <span class="mono muted prop-list-count">${filtered.length} / ${pr.items.length}</span>
        </div>
        <div class="px-seg prop-filter-seg" role="group" aria-label="提案状态筛选">
          <button type="button" class="px-seg-btn ${activePill === "pending" ? "is-on" : ""}" data-p-filter="pending">待审批</button>
          <button type="button" class="px-seg-btn ${activePill === "handled" ? "is-on" : ""}" data-p-filter="handled">已处理</button>
          <button type="button" class="px-seg-btn ${activePill === "all" ? "is-on" : ""}" data-p-filter="all">全部</button>
        </div>
        <div class="fs-stream prop-queue-stream">
          ${
            propSlice.length > 0
              ? propSlice
                  .map((p) => {
                    const st = getProposalStatusVisual(p.status);
                    const tier = p.tier || 2;
                    return `
                      <button type="button" class="prop-q-card ${p.id === activeProp?.id ? "is-on" : ""} ${p.status === "pending" ? "is-pending" : ""}" data-p-sel="${escapeHtml(p.id)}">
                        <span class="prop-q-top">
                          <span class="prop-tier-badge ${tier >= 2 ? "is-t2" : "is-t1"}">TIER ${tier}</span>
                          <span class="px-badge ${st.badgeCls}">${escapeHtml(st.label)}</span>
                        </span>
                        <span class="prop-q-title">${escapeHtml(p.title)}</span>
                        <span class="prop-q-meta">
                          <span class="prop-q-source">${escapeHtml(p.thread)} · ${escapeHtml(p.action)}</span>
                          <span class="prop-q-time">${escapeHtml(p.at)}</span>
                        </span>
                      </button>`;
                  })
                  .join("")
              : `<div class="prop-list-empty">当前筛选下暂无提案</div>`
          }
        </div>
        ${pagerHTML("prop-list", propPage, filtered.length, PAGE_SIZE)}
      </div>
      <div class="fs-card prop-spotlight">
        ${renderProposalSpotlight(activeProp, filterDesc)}
      </div>
    </div>`;

  const inboxBodyHTML = `
    <div class="fs-card prop-isolation-strip">
      <div class="prop-isolation-row">
        <span class="p-pip amber"></span>
        <span class="prop-isolation-text">外联通道消息处于非信任隔离域：仅限只读转达给主人，禁止读取私有记忆或触发敏感动作。</span>
      </div>
      <span class="mono muted prop-isolation-count">${unreadCount} 未读 · ${pr.inbox.length} 条</span>
    </div>
    <div class="fs-split is-fill prop-split">
      <div class="fs-card prop-list-pane">
        <div class="fs-card-head">
          <span class="fs-card-title">外联收件箱</span>
          <span class="mono muted prop-list-count">${pr.inbox.length} 条</span>
        </div>
        <div class="fs-stream prop-queue-stream">
          ${
            inboxSlice.length > 0
              ? inboxSlice
                  .map((it) => {
                    const st = getInboxStatusVisual(it.status);
                    const chLabel = it.channel === "qq" ? "IM" : it.channel;
                    return `
                      <button type="button" class="prop-q-card ${it.id === activeInbox?.id ? "is-on" : ""} ${it.status === "unread" ? "is-pending" : ""}" data-ex-sel="${escapeHtml(it.id)}">
                        <span class="prop-q-top">
                          <span class="hw-sub-pill">${escapeHtml(chLabel)}</span>
                          <span class="px-badge ${st.badgeCls}">${escapeHtml(st.label)}</span>
                        </span>
                        <span class="prop-q-title">${escapeHtml(it.from)}</span>
                        <span class="prop-q-snippet">${escapeHtml(it.summary || "（无摘要）")}</span>
                        <span class="prop-q-meta">
                          <span class="prop-q-source">${escapeHtml(it.senderId || chLabel)}</span>
                          <span class="prop-q-time">${escapeHtml(it.at)}</span>
                        </span>
                      </button>`;
                  })
                  .join("")
              : `<div class="prop-list-empty">外联收件箱为空</div>`
          }
        </div>
        ${pagerHTML("inbox-list", inboxPage, pr.inbox.length, PAGE_SIZE)}
      </div>
      <div class="fs-card prop-spotlight">
        ${renderInboxReader(activeInbox)}
      </div>
    </div>`;

  setHtml(
    el,
    `
    ${stageHeaderHTML("proposals", state, headerFilterHTML, subtabsHTML([["proposals", `待审 ${pendingCount}`], ["inbox", `收件箱 ${unreadCount}`]], pr.subtab, "data-ptab"))}
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      ${pr.subtab === "proposals" ? proposalsBodyHTML : inboxBodyHTML}
    </div>
    ${stageJouleFootHTML("proposals", [{ label: "风险摘要", prompt: "汇总待批提案", reply: `${pendingCount} 项待审 · ${unreadCount} 条未读` }], ctx.replies)}`,
  );

  el.querySelectorAll<HTMLElement>("[data-ptab]").forEach((tabEl) =>
    tabEl.addEventListener("click", () => ctx.setSubtab("proposals", tabEl.dataset.ptab!)),
  );
  el.querySelector<HTMLSelectElement>("#prop-st-f")?.addEventListener("change", (ev) => {
    handledOnly = false;
    propPage = 1;
    pr.statusFilter = (ev.target as HTMLSelectElement).value;
    void ctx.sync.loadProposals();
  });
  el.querySelectorAll<HTMLElement>("[data-p-filter]").forEach((filterEl) =>
    filterEl.addEventListener("click", () => {
      const mode = filterEl.dataset.pFilter;
      propPage = 1;
      if (mode === "pending") {
        handledOnly = false;
        pr.statusFilter = "pending";
      } else if (mode === "handled") {
        handledOnly = true;
        pr.statusFilter = "";
      } else {
        handledOnly = false;
        pr.statusFilter = "";
      }
      void ctx.sync.loadProposals();
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-p-sel]").forEach((cardEl) =>
    cardEl.addEventListener("click", () => {
      pr.selectedId = cardEl.dataset.pSel!;
      ctx.refresh();
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-p-act]").forEach((actEl) =>
    actEl.addEventListener("click", (ev) => {
      const dec = actEl.dataset.pAct;
      const id = actEl.dataset.pId;
      if (dec === "approve") ctx.burst(ev.currentTarget as Element);
      if (id && (dec === "approve" || dec === "reject")) void ctx.sync.decideProposal(id, dec);
    }),
  );
  el.querySelector("#prop-undo")?.addEventListener("click", () => {
    handledOnly = false;
    propPage = 1;
    pr.statusFilter = "";
    void ctx.sync.loadProposals();
  });
  el.querySelector("#prop-list-prev")?.addEventListener("click", () => {
    propPage = Math.max(1, propPage - 1);
    ctx.refresh();
  });
  el.querySelector("#prop-list-next")?.addEventListener("click", () => {
    propPage = Math.min(propTotalPages, propPage + 1);
    ctx.refresh();
  });
  el.querySelectorAll<HTMLElement>("[data-ex-sel]").forEach((cardEl) =>
    cardEl.addEventListener("click", () => {
      pr.selectedInboxId = cardEl.dataset.exSel!;
      ctx.refresh();
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-ex-act]").forEach((actEl) =>
    actEl.addEventListener("click", () => {
      const dec = actEl.dataset.exAct;
      const id = actEl.dataset.exId;
      if (id && (dec === "ack" || dec === "dismiss")) void ctx.sync.decideInbox(id, dec);
    }),
  );
  el.querySelector("#inbox-list-prev")?.addEventListener("click", () => {
    inboxPage = Math.max(1, inboxPage - 1);
    ctx.refresh();
  });
  el.querySelector("#inbox-list-next")?.addEventListener("click", () => {
    inboxPage = Math.min(inboxTotalPages, inboxPage + 1);
    ctx.refresh();
  });
}
