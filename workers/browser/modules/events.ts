import type { AuditLogView, D7State, EventSourceView } from "../d7-state";
import {
  PAGE_SIZE,
  emptyPlateHTML,
  escapeHtml,
  fsHeroMetricHTML,
  hwMeterHTML,
  pagerHTML,
  parseJsonKvPairs,
  setHtml,
  specGridHTML,
  stageHeaderHTML,
  stageJouleFootHTML,
  subtabsHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";

const SOURCE_LABELS: Record<string, string> = {
  outlook: "Outlook",
  gmail: "Gmail",
  mailbox: "Joule 邮箱",
  gh: "GitHub App",
  github: "GitHub App",
};

const MAIL_STATUS_TEXT: Record<string, string> = {
  received: "已收件",
  sent: "已提交",
  preparing: "归档中",
  rejected: "已拒收",
  unknown: "结果待核",
};

const RUN_STATUS_TEXT: Record<string, string> = {
  sent: "已投递",
  delivered: "已投递",
  accepted: "已接收",
  ok: "正常",
  queued: "排队中",
  silent: "未打扰",
  skipped: "跳过",
  failed: "失败",
  rejected: "拒绝",
  error: "异常",
};

const AUDIT_KINDS: readonly [string, string][] = [
  ["", "全部"],
  ["mcp_call", "mcp_call"],
  ["mcp_catalog", "mcp_catalog"],
  ["schedule_run", "schedule_run"],
  ["tool_call", "tool_call"],
  ["delivery", "delivery"],
];

const AUDIT_PRIORITY_KEYS = ["server", "tool", "ms", "result", "target", "status", "code", "thread"];

function sourceDisplayName(id: string): string {
  return SOURCE_LABELS[id] || id;
}

function mailStatusTone(status: string): "accent" | "amber" | "err" | undefined {
  if (status === "sent" || status === "received") return "accent";
  if (status === "preparing" || status === "unknown") return "amber";
  if (status === "rejected" || status === "failed" || status === "error") return "err";
  return undefined;
}

function badgeToneForStatus(status: string): string {
  if (status === "sent" || status === "delivered" || status === "accepted" || status === "ok") return "ok";
  if (status === "failed" || status === "rejected" || status === "error") return "err";
  if (status === "queued" || status === "pending") return "warn";
  return "";
}

type GitHubRuleItem = D7State["events"]["github"]["rules"][number];

function ghRuleMatched(
  gh: D7State["events"]["github"],
  source: EventSourceView | undefined,
  key: "issues" | "pull_requests" | "check_runs",
): boolean {
  const structured = gh.rules ?? [];
  const legacy = source?.rules ?? [];
  if (key === "issues") {
    return (
      structured.some((r) => r.event === "issues") ||
      legacy.some((r) => r === "issues" || r.startsWith("issues."))
    );
  }
  if (key === "pull_requests") {
    return (
      structured.some((r) => r.event === "pull_request" || r.event === "pull_request_review" || r.event === "pull_request_review_comment") ||
      legacy.some((r) => r === "pull_requests" || r.startsWith("pull_request"))
    );
  }
  return (
    structured.some((r) => r.event === "workflow_run" || r.event === "check_run") ||
    legacy.some((r) => r === "check_runs" || r.startsWith("check_run") || r.startsWith("workflow_run"))
  );
}

function formatGhRuleChip(rule: GitHubRuleItem): string {
  const act = rule.actions === "*" ? "*" : rule.actions.join("|");
  return rule.subject && rule.subject !== "any" ? `${rule.event}.${act}(${rule.subject})` : `${rule.event}.${act}`;
}

function mergeGitHubRules(existing: GitHubRuleItem[], incoming: GitHubRuleItem): GitHubRuleItem[] {
  const subject = incoming.subject ?? "any";
  const next = existing.map((r) => ({ ...r, actions: r.actions === "*" ? ("*" as const) : [...r.actions] }));
  const idx = next.findIndex((r) => r.event === incoming.event && (r.subject ?? "any") === subject);
  if (idx === -1) {
    next.push(incoming);
    return next;
  }
  const cur = next[idx]!;
  if (cur.actions === "*" || incoming.actions === "*") {
    next[idx] = { ...cur, actions: "*" };
  } else {
    const merged = Array.from(new Set([...cur.actions, ...incoming.actions]));
    next[idx] = { ...cur, actions: merged };
  }
  return next;
}

function splitAuditDetail(raw: string): { summary: string; pairs: [string, string][]; rawJson: string | null } {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { summary: "—", pairs: [], rawJson: null };
  if (trimmed.startsWith("{")) {
    const pairs = parseJsonKvPairs(trimmed);
    if (pairs.length > 0) return { summary: "", pairs, rawJson: trimmed };
  }
  const braceIdx = trimmed.indexOf("{");
  if (braceIdx > 0 && trimmed.endsWith("}")) {
    const tail = trimmed.slice(braceIdx);
    const pairs = parseJsonKvPairs(tail);
    if (pairs.length > 0) {
      return { summary: trimmed.slice(0, braceIdx).trim(), pairs, rawJson: tail };
    }
  }
  return { summary: trimmed, pairs: [], rawJson: null };
}

function sortAuditPairs(pairs: [string, string][]): [string, string][] {
  return [...pairs].sort(([a], [b]) => {
    const ia = AUDIT_PRIORITY_KEYS.indexOf(a);
    const ib = AUDIT_PRIORITY_KEYS.indexOf(b);
    if (ia === -1 && ib === -1) return 0;
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

function auditChipTone(key: string, val: string): string {
  const k = key.toLowerCase();
  const v = val.toLowerCase();
  if (k === "result" || k === "status") {
    if (v === "ok" || v === "sent" || v === "done" || v === "success") return "is-on";
    if (v === "skipped" || v === "pending" || v === "queued") return "is-warn";
    if (v === "error" || v === "failed" || v === "remote_error" || v === "rejected" || v === "not_started" || v === "outcome_unknown" || v === "result_rejected") {
      return "is-err";
    }
  }
  if (k === "error" || k === "err") return "is-err";
  return "";
}

function formatAuditRawBlock(detail: string, rawJson: string | null): string {
  if (!rawJson) return detail;
  try {
    const formatted = JSON.stringify(JSON.parse(rawJson), null, 2);
    const prefix = detail.slice(0, detail.indexOf(rawJson)).trim();
    return prefix ? `${prefix}\n${formatted}` : formatted;
  } catch {
    return detail;
  }
}

function renderSourceInstrumentHTML(source: EventSourceView, isSelected: boolean): string {
  const used = Math.max(0, source.budgetUsed ?? 0);
  const cap = source.budgetPerHour ?? 0;
  const ratio = cap > 0 ? used / cap : 0;
  const meterTone = source.degraded || (source.failures ?? 0) > 0 ? "err" : ratio >= 0.85 ? "warn" : source.enabled ? "on" : "muted";
  const pipClass = source.degraded
    ? "hw-pulse-dot red"
    : source.enabled
      ? "hw-pulse-dot"
      : source.id === "outlook"
        ? "p-pip amber"
        : "p-pip muted";
  const oauthTone = source.degraded ? "err" : source.oauth === "未连接" || source.oauth === "未配置" ? "" : source.enabled ? "ok" : "warn";
  const heldCount = source.held ?? 0;
  const failCount = source.failures ?? 0;
  const cadence = source.intervalS ? `轮询 ${source.intervalS}s` : "Webhook 推送";
  const mergeText = source.mergeWindowS ? `合并窗 ${source.mergeWindowS}s` : "实时投递";
  const cardCls = isSelected ? "is-on" : source.degraded || failCount > 0 ? "is-err" : "";

  return `
    <div class="fs-card ev-inst-card ${cardCls}" data-es-sel="${escapeHtml(source.id)}" role="button" tabindex="0">
      <div class="fs-card-head">
        <div class="m-row-main" style="min-width:0">
          <span class="${pipClass}"></span>
          <span class="mono" style="font-size:14px;font-weight:600">${escapeHtml(source.name)}</span>
          <span class="px-badge ${oauthTone}">${escapeHtml(source.addr || source.oauth)}</span>
        </div>
        <button type="button" class="px-switch ${source.enabled ? "is-on" : ""}" data-es-tog="${escapeHtml(source.id)}" aria-label="${escapeHtml(source.name)}"></button>
      </div>
      <div class="ev-inst-meta">
        <span>${escapeHtml(cadence)} · ${escapeHtml(mergeText)}</span>
        <span class="ev-inst-primary">${escapeHtml(source.last)}</span>
      </div>
      <div>
        <div class="ev-inst-meta" style="margin-bottom:5px">
          <span>小时配额</span>
          <span>${cap > 0 ? `${used} / ${cap}` : `${used} / —`}</span>
        </div>
        ${hwMeterHTML(ratio, 12, meterTone)}
      </div>
      <div class="ev-inst-meta">
        <div class="hw-chip-list">
          <span class="hw-chip ${heldCount > 0 ? "is-warn" : ""}">合并队列 ${heldCount}</span>
          ${failCount > 0 ? `<span class="hw-chip is-err">失败 ${failCount}</span>` : ""}
          ${source.lastErrorCode ? `<span class="hw-chip is-err">${escapeHtml(source.lastErrorCode)}</span>` : ""}
        </div>
        <span class="hw-sub-pill">${source.degraded ? "降级" : source.enabled ? "运行中" : "已暂停"}</span>
      </div>
    </div>`;
}

function renderSourcesTab(evs: D7State["events"]): string {
  const selectedSource = evs.sources.find((s) => s.id === evs.selectedSourceId) || evs.sources[0] || null;
  const ghSource = evs.sources.find((s) => s.id === "gh");
  const gh = evs.github;
  const ghButtons = ([["issues", "Issue"], ["pull_requests", "PR"], ["check_runs", "Check"]] as const)
    .map(
      ([k, lbl]) =>
        `<button type="button" class="px-btn sm ${ghRuleMatched(gh, ghSource, k) ? "accent" : ""}" data-gh-rule="${k}">${lbl}</button>`,
    )
    .join("");

  const receiptItems = evs.githubReceipts
    .slice(0, PAGE_SIZE)
    .map(
      (g) => `
      <div class="ev-feed-row">
        <div class="ev-feed-main">
          <span class="hw-sub-pill">${escapeHtml(g.at)}</span>
          <span class="ev-feed-title" title="${escapeHtml(`${g.repo} · ${g.event}`)}">${escapeHtml(g.repo)} · ${escapeHtml(g.event)}</span>
        </div>
        <span class="px-badge ${badgeToneForStatus(g.state)}">${escapeHtml(RUN_STATUS_TEXT[g.state] || g.state)}</span>
      </div>`,
    )
    .join("");

  const mergeItems = evs.recentRuns
    .slice(0, PAGE_SIZE)
    .map(
      (r) => `
      <div class="ev-feed-row">
        <div class="ev-feed-main">
          <span class="hw-sub-pill">${escapeHtml(sourceDisplayName(r.source))}</span>
          <span class="ev-feed-title">${r.events} 条合并事件</span>
        </div>
        <div class="m-row-right">
          <span class="px-badge ${badgeToneForStatus(r.status)}">${escapeHtml(RUN_STATUS_TEXT[r.status] || r.status)}</span>
          <span class="mono muted" style="font-size:11.5px">${escapeHtml(r.at)}</span>
        </div>
      </div>`,
    )
    .join("");

  const selectedSpec = selectedSource
    ? specGridHTML([
        ["焦点通道", selectedSource.name],
        ["轮询间隔", selectedSource.intervalS ? `${selectedSource.intervalS}s` : "Webhook"],
        ["合并窗口", selectedSource.mergeWindowS ? `${selectedSource.mergeWindowS}s` : "—"],
        [
          "暂存 / 失败",
          `${selectedSource.held ?? 0} 暂存 · ${selectedSource.failures ?? 0} 失败`,
          (selectedSource.failures ?? 0) > 0 ? "err" : (selectedSource.held ?? 0) > 0 ? "amber" : undefined,
        ],
      ])
    : "";

  const repoChoices = gh.installations.flatMap((ins) =>
    ins.repositories.map((repo) => ({
      iid: ins.installationId,
      rid: repo.id,
      label: `${ins.login} / ${repo.name}`,
      checked: gh.repositoryIds.some((v) => v.installationId === ins.installationId && v.repositoryId === repo.id),
    })),
  );
  const ghConnectDrawer = `
    <details class="fs-drawer" id="ev-gh-drawer">
      <summary>GitHub App 授权、仓库与设置 · ${gh.identities.length} 身份 · ${gh.repositoryIds.length} 仓库</summary>
      <div class="fs-drawer-body">
        <div class="m-row-main" style="flex-wrap:wrap;gap:6px">
          <button type="button" class="px-btn sm accent" id="ev-gh-connect">连接 GitHub 身份</button>
          ${gh.pendingOAuth ? `<button type="button" class="px-btn sm accent" id="ev-gh-complete">确认连接刚授权的 GitHub 身份</button>` : ""}
          <button type="button" class="px-btn sm" id="ev-gh-cap-refresh">刷新能力</button>
          <span class="hw-sub-pill">${escapeHtml(gh.capabilitiesNote)}</span>
        </div>
        ${
          gh.identities.length || gh.installations.length
            ? `<div class="hw-chip-list">
                ${gh.identities
                  .map(
                    (u) =>
                      `<span class="hw-chip is-on">${escapeHtml(u.login)} <button type="button" class="px-btn sm" data-gh-sync="${u.id}">同步</button> <button type="button" class="px-btn sm danger" data-gh-disconn="user" data-gh-disconn-id="${u.id}">撤销</button></span>`,
                  )
                  .join("")}
                ${gh.installations
                  .map(
                    (ins) =>
                      `<span class="hw-chip">#${ins.installationId} ${escapeHtml(ins.login)} (${escapeHtml(ins.status)}) <button type="button" class="px-btn sm danger" data-gh-disconn="installation" data-gh-disconn-id="${ins.installationId}">断开</button></span>`,
                  )
                  .join("")}
              </div>`
            : `<div class="mono muted" style="font-size:11px">暂无已连接身份或安装，点击「连接 GitHub 身份」完成授权。</div>`
        }
        <form id="ev-gh-cfg-form" class="ev-gh-form" style="flex-direction:column;align-items:stretch">
          ${
            repoChoices.length
              ? `<div class="hw-chip-list">
                  ${repoChoices
                    .map(
                      (rc) =>
                        `<label class="hw-chip ${rc.checked ? "is-on" : ""}" style="cursor:pointer"><input type="checkbox" data-gh-repo="${rc.iid}:${rc.rid}" ${rc.checked ? "checked" : ""}><span>${escapeHtml(rc.label)}</span></label>`,
                    )
                    .join("")}
                </div>`
              : ""
          }
          <div class="m-row-main" style="flex-wrap:wrap;gap:10px">
            <label class="mono" style="font-size:11px;display:inline-flex;align-items:center;gap:5px"><input type="checkbox" id="ev-gh-ex-self" ${gh.commentFilters.excludeConnectedUser ? "checked" : ""}><span>排除己方评论</span></label>
            <label class="mono" style="font-size:11px;display:inline-flex;align-items:center;gap:5px"><input type="checkbox" id="ev-gh-ign-bots" ${gh.commentFilters.ignoreBots ? "checked" : ""}><span>忽略 Bot 评论</span></label>
            <label class="mono" style="font-size:11px;display:inline-flex;align-items:center;gap:5px"><span>合并秒</span><input class="px-input" style="width:70px" id="ev-gh-merge" type="number" min="0" max="600" value="${gh.settings.mergeWindowS}"></label>
            <label class="mono" style="font-size:11px;display:inline-flex;align-items:center;gap:5px"><span>小时预算</span><input class="px-input" style="width:70px" id="ev-gh-budget" type="number" min="1" max="100" value="${gh.settings.budgetPerHour}"></label>
            <button type="submit" class="px-btn sm accent" id="ev-gh-save-cfg">保存配置</button>
          </div>
        </form>
      </div>
    </details>`;

  const outlookActionHTML =
    selectedSource?.id === "outlook"
      ? `<div class="m-row-main" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
          <span class="mono muted" style="font-size:11.5px">${selectedSource.reauth ? "Outlook 授权已失效，请重新授权" : selectedSource.addr ? `已连接邮箱：${escapeHtml(selectedSource.addr)}` : "尚未连接 Outlook 账户"}</span>
          <button type="button" class="px-btn sm accent" id="ev-outlook-auth">${selectedSource.addr ? "重新授权 Outlook" : "连接 Outlook"}</button>
        </div>`
      : "";

  const srcSettingsHTML =
    selectedSource && selectedSource.id !== "gh"
      ? `<details class="fs-drawer" id="ev-src-settings-drawer">
          <summary>${escapeHtml(selectedSource.name)} · 轮询、预算与安静时段设置</summary>
          <form id="ev-src-settings-form" class="fs-drawer-body" data-src-id="${escapeHtml(selectedSource.id)}">
            <div class="ev-gh-form">
              <label class="mono" style="font-size:11px;flex:1 1 90px"><span>轮询(s)</span><input class="px-input" id="ev-set-int" type="number" min="10" max="86400" value="${selectedSource.intervalS ?? 300}"></label>
              <label class="mono" style="font-size:11px;flex:1 1 90px"><span>合并窗(s)</span><input class="px-input" id="ev-set-merge" type="number" min="0" max="3600" value="${selectedSource.mergeWindowS ?? 60}"></label>
              <label class="mono" style="font-size:11px;flex:1 1 90px"><span>小时配额</span><input class="px-input" id="ev-set-budget" type="number" min="1" max="500" value="${selectedSource.budgetPerHour ?? 20}"></label>
            </div>
            <div class="ev-gh-form">
              <label class="mono" style="font-size:11px;flex:1 1 110px"><span>安静开始</span><input class="px-input" id="ev-set-qstart" type="time" value="${escapeHtml(selectedSource.quietHours?.start ?? "")}"></label>
              <label class="mono" style="font-size:11px;flex:1 1 110px"><span>安静结束</span><input class="px-input" id="ev-set-qend" type="time" value="${escapeHtml(selectedSource.quietHours?.end ?? "")}"></label>
              <button type="submit" class="px-btn sm accent" id="ev-set-save">保存源设置</button>
            </div>
            <div class="ev-gh-form">
              <input class="px-input" id="ev-set-req-lbl" value="${escapeHtml((selectedSource.filters?.requireLabels ?? []).join(", "))}" placeholder="必含标签 (逗号分隔)">
              <input class="px-input" id="ev-set-exc-lbl" value="${escapeHtml((selectedSource.filters?.excludeLabels ?? []).join(", "))}" placeholder="排除标签 (逗号分隔)">
              <input class="px-input" id="ev-set-exc-snd" value="${escapeHtml((selectedSource.filters?.excludeSenders ?? []).join(", "))}" placeholder="排除发件人 (逗号分隔)">
            </div>
          </form>
        </details>`
      : "";

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="ev-inst-grid">
        ${
          evs.sources.length > 0
            ? evs.sources.map((s) => renderSourceInstrumentHTML(s, selectedSource?.id === s.id)).join("")
            : emptyPlateHTML("NO SOURCES", "暂无事件源", "等待 /admin/event-sources 同步")
        }
      </div>
      <div class="fs-split is-equal is-fill">
        <div class="fs-card m-scroll-pane">
          <div class="fs-card-head">
            <span class="fs-card-title">GitHub Webhook 订阅与回执</span>
            <div class="m-row-right">${ghButtons}</div>
          </div>
          ${ghConnectDrawer}
          <form id="ev-gh-rule-form" class="ev-gh-form">
            <input class="px-input" id="ev-gh-ev" placeholder="事件名 (如 issue_comment)" autocomplete="off">
            <select class="px-select" id="ev-gh-act">
              <option value="*">全部动作</option>
              <option value="opened">opened</option>
              <option value="created">created</option>
              <option value="completed">completed</option>
            </select>
            <button type="submit" class="px-btn sm accent">+ 规则</button>
          </form>
          ${
            gh.rules.length
              ? `<div class="hw-chip-list">${gh.rules
                  .map(
                    (r, idx) =>
                      `<span class="hw-chip is-on">${escapeHtml(formatGhRuleChip(r))} <button type="button" class="px-btn sm" data-gh-rule-del="${idx}" aria-label="移除规则">×</button></span>`,
                  )
                  .join("")}</div>`
              : gh.selections.length
                ? `<div class="hw-chip-list">${gh.selections.map((r) => `<span class="hw-chip is-on">${escapeHtml(r)}</span>`).join("")}</div>`
                : ""
          }
          <div class="fs-stream">
            ${receiptItems || emptyPlateHTML("NO RECEIPTS", "暂无 Webhook 回执", "GitHub 推送到达后将在此显示")}
          </div>
        </div>
        <div class="fs-card m-scroll-pane">
          <div class="fs-card-head">
            <span class="fs-card-title">事件合并队列与投递流水</span>
            <span class="mono muted" style="font-size:11.5px">${evs.recentRuns.length} 条记录</span>
          </div>
          ${selectedSpec}
          ${outlookActionHTML}
          ${srcSettingsHTML}
          <div class="fs-stream">
            ${mergeItems || emptyPlateHTML("QUEUE CLEAR", "合并队列空闲", "最近轮询暂未产生新的事件批次")}
          </div>
        </div>
      </div>
    </div>`;
}

function renderMailTab(evs: D7State["events"]): string {
  const msgs = evs.mailMessages.filter((m) => !evs.activeMailbox || m.mailbox === evs.activeMailbox);
  const currentMail = msgs.find((m) => m.id === evs.selectedMailId) || msgs[0] || null;
  const inCount = msgs.filter((m) => m.dir === "in").length;
  const outCount = msgs.filter((m) => m.dir === "out").length;
  const mailboxOpts =
    evs.mailboxes.map((mb) => `<option value="${escapeHtml(mb)}" ${evs.activeMailbox === mb ? "selected" : ""}>${escapeHtml(mb)}</option>`).join("") ||
    `<option value="">${escapeHtml(`joule@${evs.mailDomain}`)}</option>`;

  const replyTarget = evs.replyToId ? evs.mailMessages.find((m) => m.id === evs.replyToId) || null : null;
  const replyToAddr = replyTarget ? (replyTarget.replyTo || (replyTarget.dir === "out" ? replyTarget.to : replyTarget.from)) : "";
  const replySubject = replyTarget ? (/^re:/i.test(replyTarget.subject) ? replyTarget.subject : `Re: ${replyTarget.subject}`) : "";

  const composeDrawerHTML = evs.composing
    ? `<div class="fs-card ev-compose-drawer">
        <div class="fs-card-head">
          <div class="m-row-main">
            <span class="fs-card-title">${replyTarget ? `回复 · ${escapeHtml(replyTarget.subject)}` : "撰写新邮件"}</span>
            <span class="hw-sub-pill">${escapeHtml(evs.activeMailbox || `joule@${evs.mailDomain}`)}</span>
          </div>
          <div class="m-row-right">
            ${replyTarget ? `<button type="button" class="px-btn sm" id="mail-reply-clr">重置收件人</button>` : ""}
            <button type="button" class="px-btn sm" id="mail-comp-cancel">收起</button>
          </div>
        </div>
        <form id="mail-send-form" class="ev-compose-form">
          <div class="ev-compose-fields">
            <input class="px-input" id="mail-to" type="email" value="${escapeHtml(replyToAddr)}" placeholder="收件人邮箱…">
            <input class="px-input" id="mail-subj" value="${escapeHtml(replySubject)}" placeholder="邮件主题…">
          </div>
          <textarea class="px-textarea" id="mail-body" placeholder="输入邮件正文…"></textarea>
          <div class="m-row-right">
            <button type="submit" class="px-btn sm accent">发送邮件</button>
          </div>
        </form>
      </div>`
    : "";

  const letterListHTML =
    msgs.length > 0
      ? msgs
          .map((m) => {
            const peer = m.dir === "out" ? m.to : m.from;
            const statusText = MAIL_STATUS_TEXT[m.status] || m.status;
            return `
              <button type="button" class="ev-letter-item ${currentMail?.id === m.id ? "is-on" : ""}" data-mail-pick="${escapeHtml(m.id)}">
                <span class="hw-slot-top" style="width:100%">
                  <span class="m-row-main" style="flex-wrap:nowrap;min-width:0">
                    <span class="px-badge ${m.dir === "out" ? "ok" : ""}">${m.dir === "out" ? "发" : "收"}</span>
                    <span class="ev-letter-peer" title="${escapeHtml(peer)}">${escapeHtml(peer)}</span>
                  </span>
                  <span class="mono muted" style="font-size:11px;flex-shrink:0">${escapeHtml(m.at)}</span>
                </span>
                <span class="hw-slot-top" style="width:100%">
                  <span class="ev-letter-subj" title="${escapeHtml(m.subject)}">${escapeHtml(m.subject)}</span>
                  <span class="hw-sub-pill" style="flex-shrink:0">${escapeHtml(statusText)}</span>
                </span>
              </button>`;
          })
          .join("")
      : emptyPlateHTML("EMPTY INBOX", "当前邮箱暂无信件", "可点击右上角「写信」发送新邮件");

  const readerHTML = currentMail
    ? `<div class="fs-card-head" style="flex-wrap:wrap">
        <span class="mono" style="font-size:15px;font-weight:600;min-width:0;word-break:break-word">${escapeHtml(currentMail.subject)}</span>
        <div class="m-row-right">
          <button type="button" class="px-btn sm accent" id="mail-reply-btn">回复</button>
          <button type="button" class="px-btn sm" id="mail-dl-eml">↓ .eml</button>
        </div>
      </div>
      ${specGridHTML([
        ["发件人", currentMail.from || "—"],
        ["收件人", currentMail.to || "—"],
        ["时间", currentMail.at || "—"],
        ["状态", MAIL_STATUS_TEXT[currentMail.status] || currentMail.status || "—", mailStatusTone(currentMail.status)],
      ])}
      ${
        currentMail.attachments && currentMail.attachments.length > 0
          ? `<div class="hw-chip-list">${currentMail.attachments.map((att) => `<span class="hw-chip is-on">${escapeHtml(att)}</span>`).join("")}</div>`
          : ""
      }
      <div class="ev-letter-body">${escapeHtml(currentMail.body || (currentMail.bodyLoaded ? "(空正文)" : "加载正文中…"))}</div>`
    : emptyPlateHTML("NO LETTER", "未选择信件", "从左侧信件列表点选一封邮件，或点击「写信」");

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="fs-hero ev-mail-bar">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("收件箱", evs.activeMailbox || "未选择", `${evs.mailDomain} · ${inCount} 收 / ${outCount} 发`, evs.mailConfigured ? "accent" : "amber")}
          <select class="px-select" id="mail-mb-sel" aria-label="选择邮箱">${mailboxOpts}</select>
        </div>
        <div class="m-row-right">
          <form id="mail-mb-create" style="display:flex;gap:6px;align-items:center">
            <input class="px-input" style="width:130px" id="mail-new-local" placeholder="新前缀…">
            <button type="submit" class="px-btn sm">+</button>
          </form>
          <button type="button" class="px-btn sm accent" id="mail-comp-tog">${evs.composing ? "收起写信" : "写信"}</button>
        </div>
      </div>
      ${composeDrawerHTML}
      <div class="fs-split is-fill">
        <div class="fs-card m-scroll-pane">
          <div class="fs-card-head">
            <span class="fs-card-title">信件收发</span>
            <span class="mono muted" style="font-size:11.5px">${msgs.length} 封</span>
          </div>
          <div class="fs-stream">
            ${letterListHTML}
          </div>
        </div>
        <div class="fs-card ev-letter-pane m-scroll-pane">
          ${readerHTML}
        </div>
      </div>
    </div>`;
}

function renderAuditTimelineItem(row: AuditLogView, expandedId: string | null): string {
  const parsed = splitAuditDetail(row.detail);
  const sorted = sortAuditPairs(parsed.pairs);
  const isExpanded = expandedId === row.id;
  const badgeCls = row.result === "error" ? "err" : row.result === "skipped" ? "warn" : "ok";
  const toneCls = isExpanded ? "is-on" : row.result === "error" ? "is-err" : row.result === "skipped" ? "is-warn" : "";
  const chipsHTML = sorted
    .slice(0, 6)
    .map(([k, v]) => {
      const displayVal = k === "ms" && /^\d+$/.test(v) ? `${v}ms` : v;
      return `<span class="hw-chip ${auditChipTone(k, v)}"><span class="muted">${escapeHtml(k)}</span><span>${escapeHtml(displayVal)}</span></span>`;
    })
    .join("");

  return `
    <div class="ev-tl-item ${toneCls}" data-ev-audit-row="${escapeHtml(row.id)}">
      <div class="ev-tl-top">
        <div class="m-row-main">
          <span class="mono muted" style="font-size:12px">${escapeHtml(row.at)}</span>
          <span class="px-badge ${badgeCls}">${escapeHtml(row.kind)}</span>
          <span class="hw-sub-pill">${escapeHtml(row.thread)}</span>
        </div>
        <div class="m-row-right">
          <span class="hw-chip ${auditChipTone("result", row.result)}">${escapeHtml(row.result)}</span>
          <span class="mono muted" style="font-size:11.5px">${isExpanded ? "−" : "+"}</span>
        </div>
      </div>
      ${parsed.summary ? `<div class="ev-tl-summary">${escapeHtml(parsed.summary)}</div>` : ""}
      ${chipsHTML ? `<div class="hw-chip-list">${chipsHTML}</div>` : !parsed.summary ? `<div class="ev-tl-summary">${escapeHtml(row.detail)}</div>` : ""}
      ${
        isExpanded
          ? `<div class="ev-audit-inspector">
              ${sorted.length > 0 ? specGridHTML(sorted.map(([k, v]) => [k, v])) : ""}
              <pre class="ev-audit-raw">${escapeHtml(formatAuditRawBlock(row.detail, parsed.rawJson))}</pre>
            </div>`
          : ""
      }
    </div>`;
}

function renderAuditTab(evs: D7State["events"]): string {
  const filtered = evs.auditLogs.filter((l) => {
    if (evs.auditThread && l.thread !== evs.auditThread) return false;
    if (evs.auditResult && l.result !== evs.auditResult) return false;
    if (evs.auditKind && l.kind !== evs.auditKind) return false;
    return true;
  });
  const okC = evs.auditLogs.filter((l) => l.result === "ok").length;
  const errC = evs.auditLogs.filter((l) => l.result === "error").length;
  const skpC = evs.auditLogs.filter((l) => l.result === "skipped").length;
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (evs.auditPage > pages) evs.auditPage = pages;
  const rows = filtered.slice((evs.auditPage - 1) * PAGE_SIZE, evs.auditPage * PAGE_SIZE);
  const threads = Array.from(new Set(["owner", ...evs.auditLogs.map((l) => l.thread).filter(Boolean)]));

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:1">
      <div class="fs-hero">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("事件时间线", String(filtered.length), `共 ${evs.auditLogs.length} 条`)}
          ${fsHeroMetricHTML("成功", String(okC), "", "accent")}
          ${fsHeroMetricHTML("异常", String(errC), "", errC > 0 ? "err" : "")}
          ${fsHeroMetricHTML("跳过", String(skpC), "", skpC > 0 ? "amber" : "")}
        </div>
        <div class="m-row-right">
          <div class="px-seg" style="flex-wrap:wrap">
            ${AUDIT_KINDS.map(([k, lbl]) => `<button type="button" class="px-seg-btn ${evs.auditKind === k ? "is-on" : ""}" data-ev-kind="${escapeHtml(k)}">${escapeHtml(lbl)}</button>`).join("")}
          </div>
          <select class="px-select" id="ev-a-thread"><option value="" ${evs.auditThread === "" ? "selected" : ""}>全部会话</option>${threads.map((th) => `<option value="${escapeHtml(th)}" ${evs.auditThread === th ? "selected" : ""}>${escapeHtml(th)}</option>`).join("")}</select>
          <select class="px-select" id="ev-a-res">${([["", "全部结果"], ["ok", "成功"], ["error", "异常"], ["skipped", "跳过"]] as const).map(([v, l]) => `<option value="${v}" ${evs.auditResult === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        </div>
      </div>
      <div class="fs-card ev-timeline-card">
        <div class="fs-card-head">
          <span class="fs-card-title">按时间排序 · 点击展开完整载荷</span>
          <span class="mono muted" style="font-size:11.5px">第 ${evs.auditPage}/${pages} 页</span>
        </div>
        <div class="fs-stream m-scroll-pane">
          ${
            rows.length > 0
              ? rows.map((row) => renderAuditTimelineItem(row, evs.expandedAuditId)).join("")
              : emptyPlateHTML("NO EVENTS", "暂无匹配审计事件", "放宽类型或结果筛选条件后重试")
          }
        </div>
        ${pagerHTML("ev-pg", evs.auditPage, filtered.length)}
      </div>
    </div>`;
}

export function renderEvents(el: HTMLElement, state: D7State, ctx: ModCtx): ModuleCommandMutator {
  const evs = state.events;
  const bodyHTML =
    evs.subtab === "sources"
      ? renderSourcesTab(evs)
      : evs.subtab === "mail"
        ? renderMailTab(evs)
        : renderAuditTab(evs);

  setHtml(
    el,
    `
    ${stageHeaderHTML("events", state, "", subtabsHTML([["sources", "来源"], ["mail", "Joule 邮箱"], ["audit", "审计"]], evs.subtab, "data-etab"))}
    ${bodyHTML}
    ${stageJouleFootHTML("events", [{ label: "切写信", prompt: "打开新邮件撰写", reply: "已切换到邮件撰写模式", action: "compose" }], ctx.replies)}`,
  );

  el.querySelectorAll<HTMLElement>("[data-etab]").forEach((node) =>
    node.addEventListener("click", () => ctx.setSubtab("events", node.dataset.etab!)),
  );

  if (evs.subtab === "sources") {
    el.querySelectorAll<HTMLElement>("[data-es-sel]").forEach((card) =>
      card.addEventListener("click", (e) => {
        if ((e.target as Element).closest("[data-es-tog]")) return;
        evs.selectedSourceId = card.dataset.esSel!;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-es-tog]").forEach((toggleNode) =>
      toggleNode.addEventListener("click", (e) => {
        e.stopPropagation();
        const source = evs.sources.find((x) => x.id === toggleNode.dataset.esTog);
        if (!source) return;
        void ctx.sync.toggleSource(source.id, !source.enabled);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-gh-rule]").forEach((ruleNode) =>
      ruleNode.addEventListener("click", () => {
        const key = ruleNode.dataset.ghRule!;
        const targetEvent = key === "issues" ? "issues" : key === "check_runs" ? "workflow_run" : "pull_request";
        const current = evs.github.rules ?? [];
        const hasWildcard = current.some((r) => r.event === targetEvent && (r.subject ?? "any") === "any" && r.actions === "*");
        const nextRules = hasWildcard
          ? current.filter((r) => !(r.event === targetEvent && (r.subject ?? "any") === "any"))
          : mergeGitHubRules(current, { event: targetEvent, actions: "*" });
        void ctx.sync.saveGitHubRules(nextRules);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-gh-rule-del]").forEach((delNode) =>
      delNode.addEventListener("click", () => {
        const idx = Number(delNode.dataset.ghRuleDel);
        if (!Number.isInteger(idx) || idx < 0) return;
        const nextRules = (evs.github.rules ?? []).filter((_, i) => i !== idx);
        void ctx.sync.saveGitHubRules(nextRules);
      }),
    );
    el.querySelector("#ev-gh-rule-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const evField = el.querySelector<HTMLInputElement>("#ev-gh-ev");
      const actField = el.querySelector<HTMLSelectElement>("#ev-gh-act");
      const eventName = (evField?.value.trim() ?? "").toLowerCase();
      if (!/^[a-z_]{1,40}$/.test(eventName)) {
        ctx.toast("请输入合法 GitHub 事件名 (小写字母与下划线)", true);
        return;
      }
      const actVal = actField?.value || "*";
      const nextRules = mergeGitHubRules(evs.github.rules ?? [], {
        event: eventName,
        actions: actVal === "*" ? "*" : [actVal],
      });
      void ctx.sync.saveGitHubRules(nextRules);
    });
    el.querySelector("#ev-gh-connect")?.addEventListener("click", () => void ctx.sync.startGitHubConnect());
    el.querySelector("#ev-gh-complete")?.addEventListener("click", () => void ctx.sync.completeGitHubConnect());
    el.querySelector("#ev-gh-cap-refresh")?.addEventListener("click", () => void ctx.sync.refreshGitHubCapabilities());
    el.querySelectorAll<HTMLElement>("[data-gh-sync]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const uid = Number(btn.dataset.ghSync);
        if (Number.isInteger(uid) && uid > 0) void ctx.sync.syncGitHubConnect(uid);
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-gh-disconn]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const kind = btn.dataset.ghDisconn;
        const id = Number(btn.dataset.ghDisconnId);
        if ((kind === "user" || kind === "installation") && Number.isInteger(id) && id > 0) {
          void ctx.sync.disconnectGitHubConnect(kind, id);
        }
      }),
    );
    el.querySelector("#ev-gh-cfg-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const repositoryIds = Array.from(el.querySelectorAll<HTMLInputElement>("[data-gh-repo]:checked"))
        .map((cb) => {
          const [iid, rid] = cb.dataset.ghRepo!.split(":").map(Number);
          return { installationId: iid!, repositoryId: rid! };
        })
        .filter((r) => Number.isInteger(r.installationId) && Number.isInteger(r.repositoryId));
      const excludeConnectedUser = Boolean(el.querySelector<HTMLInputElement>("#ev-gh-ex-self")?.checked);
      const ignoreBots = Boolean(el.querySelector<HTMLInputElement>("#ev-gh-ign-bots")?.checked);
      const mergeWindowS = Math.max(0, Number(el.querySelector<HTMLInputElement>("#ev-gh-merge")?.value) || 0);
      const budgetPerHour = Math.max(1, Number(el.querySelector<HTMLInputElement>("#ev-gh-budget")?.value) || 1);
      void ctx.sync.saveGitHubConfig({
        repositoryIds,
        commentFilters: { excludeConnectedUser, ignoreBots },
        settings: {
          intervalS: evs.github.settings.intervalS,
          mergeWindowS,
          budgetPerHour,
        },
      });
    });
    el.querySelector("#ev-outlook-auth")?.addEventListener("click", () => void ctx.sync.startOutlookOAuth());
    el.querySelector("#ev-src-settings-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const formEl = e.currentTarget as HTMLFormElement;
      const sourceId = formEl.dataset.srcId;
      if (!sourceId) return;
      const comma = (v: string) => [...new Set(v.split(/[,，]/).map((x) => x.trim()).filter(Boolean))];
      const intervalS = Math.max(10, Number(el.querySelector<HTMLInputElement>("#ev-set-int")?.value) || 300);
      const mergeWindowS = Math.max(0, Number(el.querySelector<HTMLInputElement>("#ev-set-merge")?.value) || 60);
      const budgetPerHour = Math.max(1, Number(el.querySelector<HTMLInputElement>("#ev-set-budget")?.value) || 20);
      const start = el.querySelector<HTMLInputElement>("#ev-set-qstart")?.value.trim() || "";
      const end = el.querySelector<HTMLInputElement>("#ev-set-qend")?.value.trim() || "";
      const requireLabels = comma(el.querySelector<HTMLInputElement>("#ev-set-req-lbl")?.value ?? "");
      const excludeLabels = comma(el.querySelector<HTMLInputElement>("#ev-set-exc-lbl")?.value ?? "");
      const excludeSenders = comma(el.querySelector<HTMLInputElement>("#ev-set-exc-snd")?.value ?? "");
      void ctx.sync.saveSourceSettings(sourceId, {
        intervalS,
        mergeWindowS,
        budgetPerHour,
        filters: { requireLabels, excludeLabels, excludeSenders },
        ...(start || end ? { quietHours: { start, end } } : {}),
      });
    });
  } else if (evs.subtab === "mail") {
    el.querySelector<HTMLSelectElement>("#mail-mb-sel")?.addEventListener("change", (e) =>
      void ctx.sync.selectMailbox((e.target as HTMLSelectElement).value),
    );
    el.querySelector("#mail-comp-tog")?.addEventListener("click", () => {
      evs.composing = !evs.composing;
      evs.replyToId = null;
      ctx.refresh();
      if (evs.composing) el.querySelector<HTMLInputElement>("#mail-to")?.focus();
    });
    el.querySelector("#mail-comp-cancel")?.addEventListener("click", () => {
      evs.composing = false;
      evs.replyToId = null;
      ctx.refresh();
    });
    el.querySelector("#mail-reply-btn")?.addEventListener("click", () => {
      const curMsgs = evs.mailMessages.filter((m) => !evs.activeMailbox || m.mailbox === evs.activeMailbox);
      const activeMail = curMsgs.find((m) => m.id === evs.selectedMailId) || curMsgs[0] || null;
      if (!activeMail) return;
      evs.replyToId = activeMail.id;
      evs.composing = true;
      ctx.refresh();
      el.querySelector<HTMLTextAreaElement>("#mail-body")?.focus();
    });
    el.querySelector("#mail-reply-clr")?.addEventListener("click", () => {
      evs.replyToId = null;
      ctx.refresh();
    });
    el.querySelector("#mail-mb-create")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const loc = el.querySelector<HTMLInputElement>("#mail-new-local")?.value.trim().toLowerCase() ?? "";
      if (loc) void ctx.sync.createMailbox(loc);
    });
    el.querySelector("#mail-send-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const to = el.querySelector<HTMLInputElement>("#mail-to")?.value.trim() ?? "";
      const subject = el.querySelector<HTMLInputElement>("#mail-subj")?.value.trim() ?? "";
      const text = el.querySelector<HTMLTextAreaElement>("#mail-body")?.value.trim() ?? "";
      if (!to || !subject) return;
      void ctx.sync
        .sendMail({
          from: evs.activeMailbox,
          to,
          subject,
          text,
          ...(evs.replyToId ? { replyToId: evs.replyToId } : {}),
        })
        .then((ok) => {
          if (ok) evs.replyToId = null;
        });
    });
    el.querySelectorAll<HTMLElement>("[data-mail-pick]").forEach((row) =>
      row.addEventListener("click", () => {
        evs.replyToId = null;
        void ctx.sync.openMailDetail(row.dataset.mailPick!);
      }),
    );
    el.querySelector("#mail-dl-eml")?.addEventListener("click", () => {
      const curMsgs = evs.mailMessages.filter((m) => !evs.activeMailbox || m.mailbox === evs.activeMailbox);
      const activeMail = curMsgs.find((m) => m.id === evs.selectedMailId) || curMsgs[0] || null;
      if (activeMail) void ctx.sync.downloadMailRaw(activeMail.id);
    });
  } else {
    el.querySelectorAll<HTMLElement>("[data-ev-kind]").forEach((kindNode) =>
      kindNode.addEventListener("click", () => {
        evs.auditKind = kindNode.dataset.evKind ?? "";
        evs.auditPage = 1;
        evs.expandedAuditId = null;
        ctx.refresh();
        void ctx.sync.loadAuditLogs();
      }),
    );
    el.querySelector<HTMLSelectElement>("#ev-a-thread")?.addEventListener("change", (e) => {
      evs.auditThread = (e.target as HTMLSelectElement).value;
      evs.auditPage = 1;
      void ctx.sync.loadAuditLogs();
    });
    el.querySelector<HTMLSelectElement>("#ev-a-res")?.addEventListener("change", (e) => {
      evs.auditResult = (e.target as HTMLSelectElement).value;
      evs.auditPage = 1;
      void ctx.sync.loadAuditLogs();
    });
    el.querySelectorAll<HTMLElement>("[data-ev-audit-row]").forEach((row) =>
      row.addEventListener("click", () => {
        const id = row.dataset.evAuditRow!;
        evs.expandedAuditId = evs.expandedAuditId === id ? null : id;
        ctx.refresh();
      }),
    );
    el.querySelector("#ev-pg-prev")?.addEventListener("click", () => {
      evs.auditPage = Math.max(1, evs.auditPage - 1);
      ctx.refresh();
    });
    el.querySelector("#ev-pg-next")?.addEventListener("click", () => {
      evs.auditPage += 1;
      ctx.refresh();
    });
  }

  return (cmd) => {
    if (cmd === "compose") {
      evs.subtab = "mail";
      evs.replyToId = null;
      evs.composing = true;
      return "已切到 Joule 邮箱撰写模式";
    }
    return undefined;
  };
}
