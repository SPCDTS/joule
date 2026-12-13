import type { D7State, DeliveryItemView } from "../d7-state";
import {
  emptyPlateHTML,
  escapeHtml,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";

function parseCommaList(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,，]+/)) {
    const trimmed = part.trim();
    if (trimmed) seen.add(trimmed);
  }
  return Array.from(seen);
}

function triggerLabel(trig: D7State["qq"]["trigger"]): string {
  if (trig === "mention_only") return "仅 @";
  if (trig === "off") return "关闭";
  return "@/回复";
}

function formatScopeLabel(scope: string): string {
  return scope === "global" ? "全局发送" : scope;
}

function pipeArrowHTML(tone: "" | "is-warn" | "is-err", dashed: boolean): string {
  return `<div class="qq-pipe-link ${tone}" aria-hidden="true">
    <svg class="qq-pipe-svg" viewBox="0 0 44 16">
      <line x1="2" y1="8" x2="36" y2="8" stroke="currentColor" stroke-width="1.5" ${dashed ? 'stroke-dasharray="3 3"' : ""}></line>
      <polygon points="35,4 42,8 35,12" fill="currentColor"></polygon>
    </svg>
  </div>`;
}

function deliveryCardHTML(item: DeliveryItemView): string {
  const rowTone = item.status === "failed" ? "is-err" : item.status === "pending" ? "is-warn" : "";
  const pipTone = item.status === "failed" ? "red" : item.status === "pending" ? "amber" : "";
  const badgeCls = item.status === "ok" ? "ok" : item.status === "failed" ? "err" : "warn";
  const badgeLbl = item.status === "ok" ? "已送达" : item.status === "failed" ? "异常" : "待核";
  const primaryRef = item.messageId ? `msg:${item.messageId}` : item.to;
  const secondaryRef =
    item.messageId && item.to !== primaryRef ? item.to : `delivery:${item.id.slice(0, 8)}`;
  const detailText = item.error ? item.error : item.latency || (item.status === "ok" ? "82ms" : "等待回执");

  return `
    <div class="qq-deliv-item ${rowTone}">
      <div class="qq-deliv-top">
        <span class="qq-deliv-main">
          <span class="p-pip ${pipTone}"></span>
          <span title="${escapeHtml(primaryRef)}">${escapeHtml(primaryRef)}</span>
          <span class="px-badge ${badgeCls}">${badgeLbl}</span>
        </span>
        <span class="m-row-right">
          <span class="mono muted" style="font-size:10.5px">${escapeHtml(item.at)}</span>
          ${item.status === "pending" ? `<button type="button" class="px-btn sm accent" data-q-rec="${escapeHtml(item.id)}">核对</button>` : ""}
        </span>
      </div>
      <div class="qq-deliv-sub">
        <span title="${escapeHtml(secondaryRef)}">${escapeHtml(secondaryRef)}</span>
        <span>${escapeHtml(detailText)}</span>
      </div>
    </div>`;
}

export function renderQQ(el: HTMLElement, state: D7State, ctx: ModCtx): ModuleCommandMutator {
  const q = state.qq;
  const isDeg = state.qqHealth === "degraded";
  const isUn = state.qqHealth === "unconfigured";

  const sentCount = q.deliveries.filter((d) => d.status === "ok").length;
  const pendingCount = q.deliveries.filter((d) => d.status === "pending").length;
  const failedCount = q.deliveries.filter((d) => d.status === "failed").length;

  const pipeTone: "" | "is-warn" | "is-err" = isDeg ? "is-err" : isUn ? "is-warn" : "";
  const triggerNodeTone = q.trigger === "off" ? "is-warn" : "is-on";
  const guardNodeTone = q.allowGroups.length + q.allowUsers.length > 0 ? "is-on" : "is-warn";
  const bridgeNodeTone = isDeg ? "is-err" : isUn ? "is-warn" : "is-on";

  const isLocalhost = typeof location !== "undefined" && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
  const bridgeValue = isUn ? "IM 未配置" : isDeg ? "IM 断线" : "IM 在线";
  const bridgeValTone = isUn ? "amber" : isDeg ? "err" : "accent";
  const latencyNote = isUn ? "未连接" : isDeg ? "1006" : "28ms";
  const bridgeSub = `NapCat / OneBot · ${latencyNote} · UIN ${q.selfId || "—"} · ${sentCount}发 / ${pendingCount}核${failedCount ? ` / ${failedCount}败` : ""}`;

  const breakerChipsHTML = q.sendRules
    .map(
      (rule) =>
        `<span class="hw-chip is-err"><span>${escapeHtml(formatScopeLabel(rule.scope))} · 至 ${escapeHtml(rule.until)}</span><button type="button" class="qq-chip-x" data-q-rel-scope="${escapeHtml(rule.scope)}" aria-label="解除 ${escapeHtml(rule.scope)}">×</button></span>`,
    )
    .join("");

  const releaseBtnHTML =
    q.circuitOpen || isDeg
      ? `<button type="button" class="px-btn sm danger" id="q-release">解除熔断</button>`
      : "";

  const simControlsHTML = state.devSimAvailable && isLocalhost
    ? `<div class="px-seg" aria-label="devSim">${([
        ["ready", "正常"],
        ["degraded", "模拟 1006"],
        ["unconfigured", "未配置"],
      ] as const)
        .map(
          ([mode, lbl]) =>
            `<button type="button" class="px-seg-btn ${state.qqHealth === mode ? "is-on" : ""}" data-qq-sim="${mode}">${lbl}</button>`,
        )
        .join("")}</div>`
    : "";

  const deliveryStreamHTML = q.deliveries.length
    ? q.deliveries.map(deliveryCardHTML).join("")
    : emptyPlateHTML("DELIVERY_IDLE", "暂无出站投递回执", "BridgeDO 出站消息经 NapCat / OneBot 确认后将显示于此");

  setHtml(el, `
    ${stageHeaderHTML("qq", state)}
    <div class="fs-canvas is-fill">
      <section class="fs-hero qq-pipeline-hero m-stagger" style="--row-i:1">
        <div class="qq-pipeline-bar">
          <div class="qq-pipeline-kicker">
            <span class="${isUn ? "p-pip amber" : isDeg ? "hw-pulse-dot red" : "hw-pulse-dot"}"></span>
            <span>SIGNAL PIPELINE · BridgeDO (IM)</span>
            <span class="hw-sub-pill">NapCat / OneBot</span>
            <span class="px-badge ${isUn ? "warn" : isDeg ? "err" : "ok"}">${isUn ? "IM 未配置" : isDeg ? "IM 断线 · 1006" : q.selfId ? `IM 在线 · ${escapeHtml(q.selfId)}` : "IM 在线"}</span>
          </div>
          <div class="qq-pipeline-actions">
            ${breakerChipsHTML}
            ${releaseBtnHTML}
            <button type="button" class="px-btn sm" id="q-probe">探活刷新</button>
            ${simControlsHTML}
          </div>
        </div>
        <div class="qq-pipeline">
          <div class="qq-pipe-node ${triggerNodeTone}">
            <div class="qq-pipe-node-top">
              <span>01 · TRIGGER</span>
              <span>入站信号</span>
            </div>
            <div class="qq-pipe-val ${q.trigger === "off" ? "amber" : "accent"}">${escapeHtml(triggerLabel(q.trigger))}</div>
            <div class="qq-pipe-sub">已拦截无关帧 ${q.ignoredCount}</div>
          </div>
          ${pipeArrowHTML(pipeTone, q.trigger === "off" || isUn)}
          <div class="qq-pipe-node ${guardNodeTone}">
            <div class="qq-pipe-node-top">
              <span>02 · GUARD / ALLOWLIST</span>
              <span>白名单门禁</span>
            </div>
            <div class="qq-pipe-val">${q.allowGroups.length} 群 · ${q.allowUsers.length} 私聊</div>
            <div class="qq-pipe-sub">防漏发 ${q.replyGuard ? "开启" : "关闭"} · 记忆域 ${escapeHtml(q.extractNamespaces.join(",") || "owner")}</div>
          </div>
          ${pipeArrowHTML(pipeTone, isDeg || isUn)}
          <div class="qq-pipe-node ${bridgeNodeTone}">
            <div class="qq-pipe-node-top">
              <span>03 · IM BRIDGE</span>
              <span>出站投递</span>
            </div>
            <div class="qq-pipe-val ${bridgeValTone}">${escapeHtml(bridgeValue)}</div>
            <div class="qq-pipe-sub" title="${escapeHtml(bridgeSub)}">${escapeHtml(bridgeSub)}</div>
          </div>
        </div>
      </section>

      <div class="fs-split is-equal is-fill m-stagger" style="--row-i:2">
        <section class="fs-card">
          <div class="fs-card-head">
            <span class="fs-card-title">白名单与门禁策略</span>
            <span class="mono muted" style="font-size:11px">r${q.revNum}</span>
          </div>
          <div class="fs-stream qq-policy-body">
            <div class="qq-policy-sec">
              <div class="qq-policy-row">
                <span class="m-row-lbl">群响应策略</span>
                <div class="px-seg">${([
                  ["mention_or_reply", "@/回复"],
                  ["mention_only", "仅 @"],
                  ["off", "关闭"],
                ] as const)
                  .map(
                    ([k, lbl]) =>
                      `<button type="button" class="px-seg-btn ${q.trigger === k ? "is-on" : ""}" data-qtrig="${k}">${lbl}</button>`,
                  )
                  .join("")}</div>
              </div>
              <div class="qq-policy-row">
                <span class="m-row-lbl">防漏发 (Reply Guard)</span>
                <span class="m-row-right">
                  <span class="mono muted" style="font-size:11px">${q.replyGuard ? "开启" : "关闭"}</span>
                  <button type="button" class="px-switch ${q.replyGuard ? "is-on" : ""}" id="q-fb" aria-label="防漏发"></button>
                </span>
              </div>
            </div>

            <div class="qq-policy-sec">
              <div class="qq-policy-row">
                <span class="m-row-lbl">允许群 · ${q.allowGroups.length}</span>
                <span class="hw-sub-pill">${q.allowGroups.length ? "已放行" : "空"}</span>
              </div>
              <div class="qq-tag-rack">
                ${q.allowGroups
                  .map(
                    (g) =>
                      `<span class="m-tag"><span>${escapeHtml(g)}</span><button type="button" data-q-del="${escapeHtml(g)}" aria-label="移除群 ${escapeHtml(g)}">×</button></span>`,
                  )
                  .join("") || '<span class="mono muted qq-empty-inline">暂无白名单群</span>'}
              </div>
              <form id="q-add-form" class="qq-inline-form">
                <input type="text" class="px-input" id="q-add-in" placeholder="输入群号…" autocomplete="off">
                <button type="submit" class="px-btn sm accent">+ 加群</button>
              </form>
            </div>

            <div class="qq-policy-sec">
              <div class="qq-policy-row">
                <span class="m-row-lbl">允许私聊 · ${q.allowUsers.length}</span>
                <span class="hw-sub-pill">${q.allowUsers.length ? "白名单" : "仅主人"}</span>
              </div>
              <div class="qq-tag-rack">
                ${q.allowUsers
                  .map(
                    (u) =>
                      `<span class="m-tag"><span>${escapeHtml(u)}</span><button type="button" data-q-user-del="${escapeHtml(u)}" aria-label="移除私聊 ${escapeHtml(u)}">×</button></span>`,
                  )
                  .join("") || '<span class="mono muted qq-empty-inline">仅主人可私聊</span>'}
              </div>
              <input type="text" class="px-input" id="q-users" value="${escapeHtml(q.allowUsers.join(", "))}" placeholder="IM 账号，逗号分隔">
            </div>

            <div class="qq-policy-sec">
              <div class="qq-policy-row">
                <span class="m-row-lbl">记忆抽取域</span>
                <div class="hw-chip-list">
                  ${q.extractNamespaces.map((ns) => `<span class="hw-chip is-on">${escapeHtml(ns)}</span>`).join("") || '<span class="hw-chip">owner</span>'}
                </div>
              </div>
              <input type="text" class="px-input" id="q-extract" value="${escapeHtml(q.extractNamespaces.join(", "))}" placeholder="owner">
            </div>
          </div>
        </section>

        <section class="fs-card">
          <div class="fs-card-head">
            <span class="fs-card-title">出站投递流 · ${q.deliveries.length}</span>
            <div class="qq-stream-meta">
              <span class="px-badge ok">${sentCount} 送达</span>
              <span class="px-badge warn">${pendingCount} 待核</span>
              ${failedCount ? `<span class="px-badge err">${failedCount} 异常</span>` : ""}
              <button type="button" class="px-btn sm accent" id="q-rec-all">全部核对</button>
            </div>
          </div>
          <div class="fs-stream">
            ${deliveryStreamHTML}
          </div>
        </section>
      </div>
    </div>
    ${stageJouleFootHTML(
      "qq",
      [
        { label: "核对回执", prompt: "核对 IM 回执", reply: "已向 Bridge 请求核对待确认投递", action: "reconcile" },
        { label: "加群 81203945", prompt: "添加群 81203945", reply: "已保存群 81203945", action: "add_81203945" },
      ],
      ctx.replies,
    )}`);

  const saveQQ = (
    patch?: Partial<Pick<D7State["qq"], "trigger" | "replyGuard" | "allowGroups" | "allowUsers" | "extractNamespaces">>,
  ) => {
    void ctx.sync.saveQQSettings({
      groupTrigger: patch?.trigger ?? q.trigger,
      replyGuard: patch?.replyGuard ?? q.replyGuard,
      allowGroups: patch?.allowGroups ?? q.allowGroups,
      allowUsers: patch?.allowUsers ?? q.allowUsers,
      extractNamespaces: patch?.extractNamespaces ?? q.extractNamespaces,
    });
  };

  el.querySelectorAll<HTMLElement>("[data-qtrig]").forEach((trigNode) =>
    trigNode.addEventListener("click", () => saveQQ({ trigger: trigNode.dataset.qtrig as D7State["qq"]["trigger"] })),
  );

  el.querySelector("#q-fb")?.addEventListener("click", () => saveQQ({ replyGuard: !q.replyGuard }));

  const usersNode = el.querySelector<HTMLInputElement>("#q-users");
  usersNode?.addEventListener("change", (ev) => {
    const allowUsers = parseCommaList((ev.target as HTMLInputElement).value);
    saveQQ({ allowUsers });
  });

  el.querySelectorAll<HTMLElement>("[data-q-user-del]").forEach((delNode) =>
    delNode.addEventListener("click", () => {
      const nextUsers = q.allowUsers.filter((u) => u !== delNode.dataset.qUserDel);
      if (usersNode) usersNode.value = nextUsers.join(", ");
      saveQQ({ allowUsers: nextUsers });
    }),
  );

  el.querySelector<HTMLInputElement>("#q-extract")?.addEventListener("change", (ev) => {
    const extractNamespaces = parseCommaList((ev.target as HTMLInputElement).value);
    saveQQ({ extractNamespaces });
  });

  el.querySelector("#q-probe")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    void ctx.sync.loadModuleData("qq");
  });

  el.querySelector("#q-release")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    void ctx.sync.releaseBreaker("global");
    if (state.qqHealth === "degraded") ctx.setQQHealth("ready");
  });

  el.querySelectorAll<HTMLElement>("[data-q-rel-scope]").forEach((relNode) =>
    relNode.addEventListener("click", (ev) => {
      ctx.burst(ev.currentTarget as Element);
      const scope = relNode.dataset.qRelScope;
      if (scope) void ctx.sync.releaseBreaker(scope);
      if (scope === "global" && state.qqHealth === "degraded") ctx.setQQHealth("ready");
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-qq-sim]").forEach((simNode) =>
    simNode.addEventListener("click", (ev) => {
      ctx.burst(ev.currentTarget as Element);
      const mode = simNode.dataset.qqSim as "ready" | "degraded" | "unconfigured";
      ctx.setQQHealth(mode);
      void ctx.sync.triggerDevSim(`qq:${mode}`);
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-q-del]").forEach((delNode) =>
    delNode.addEventListener("click", () => {
      const next = q.allowGroups.filter((g) => g !== delNode.dataset.qDel);
      saveQQ({ allowGroups: next });
    }),
  );

  el.querySelector("#q-add-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const val = el.querySelector<HTMLInputElement>("#q-add-in")?.value.trim() ?? "";
    if (!val || q.allowGroups.includes(val)) return;
    saveQQ({ allowGroups: [...q.allowGroups, val] });
  });

  el.querySelectorAll<HTMLElement>("[data-q-rec]").forEach((recNode) =>
    recNode.addEventListener("click", (ev) => {
      ctx.burst(ev.currentTarget as Element);
      const id = recNode.dataset.qRec;
      if (id) void ctx.sync.reconcileDelivery(id);
    }),
  );

  el.querySelector("#q-rec-all")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    const pending = q.deliveries.filter((d) => d.status === "pending");
    for (const item of pending) void ctx.sync.reconcileDelivery(item.id);
  });

  return (cmd) => {
    if (cmd === "reconcile" || cmd.includes("核对")) {
      for (const item of q.deliveries.filter((x) => x.status === "pending")) void ctx.sync.reconcileDelivery(item.id);
      return "已向 Bridge 提交查证";
    }
    if (cmd === "add_81203945") {
      if (!q.allowGroups.includes("81203945")) saveQQ({ allowGroups: [...q.allowGroups, "81203945"] });
      return "已加群 81203945";
    }
    return undefined;
  };
}
