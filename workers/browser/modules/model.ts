import { MODEL_PROVIDERS_FALLBACK, type D7State, type ModelProviderItem } from "../d7-state";
import {
  downloadBlob,
  escapeHtml,
  fsHeroMetricHTML,
  setHtml,
  specGridHTML,
  stageHeaderHTML,
  stageJouleFootHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";

type RoutingTier = "main" | "subagent" | "background";

interface ModelBaseline {
  revision: string;
  mainKey: string;
  mainEffort: string;
  subKey: string;
  subEffort: string;
  bgKey: string;
  bgEffort: string;
}

const EFFORTS = ["low", "medium", "high", "xhigh"] as const;

const SLOT_LABELS: Record<RoutingTier, string> = {
  main: "默认主对话",
  subagent: "子任务委派",
  background: "后台 / 压缩",
};

const CODEX_STATUS_META: Record<
  string,
  { label: string; badge: "ok" | "warn" | "err" | ""; pip: "" | "amber" | "red"; heroTone: "accent" | "amber" | "err" | "" }
> = {
  ready: { label: "凭据有效", badge: "ok", pip: "", heroTone: "accent" },
  catalog_pending: { label: "目录待恢复", badge: "warn", pip: "amber", heroTone: "amber" },
  refresh_due: { label: "到期待刷新", badge: "warn", pip: "amber", heroTone: "amber" },
  refresh_failed: { label: "刷新失败", badge: "err", pip: "red", heroTone: "err" },
  reauth_required: { label: "需重授权", badge: "err", pip: "red", heroTone: "err" },
  logged_out: { label: "未授权", badge: "", pip: "amber", heroTone: "" },
};

const PROVIDER_META: Record<string, { secret: string; endpoint: string }> = {
  deepseek: { secret: "DEEPSEEK_API_KEY", endpoint: "api.deepseek.com · OpenAI 兼容" },
  google: { secret: "GEMINI_API_KEY", endpoint: "generativelanguage.googleapis.com · Gemini REST" },
  "openai-codex": { secret: "OAUTH_STORE_KEY", endpoint: "chatgpt.com/backend-api/codex · Responses SSE" },
  faux: { secret: "", endpoint: "local://faux · 本地 Mock" },
};

const PROVIDER_REASON_MAP: Record<string, string> = {
  missing_key: "缺 DEEPSEEK_API_KEY",
  missing_gemini_key: "缺 GEMINI_API_KEY",
  login_required: "待 OAuth 配对",
  unconfigured: "缺 OAUTH_STORE_KEY",
  unavailable: "不可用",
};

let savedBaseline: ModelBaseline | null = null;
let lastModelObj: D7State["model"] | null = null;
let selectedProviderId = "";
let focusedSlot: RoutingTier = "main";
let drawerOpen = false;

function splitModelKey(val: string): { provider: string; id: string } {
  const idx = val.indexOf("/");
  return idx === -1 ? { provider: "", id: "" } : { provider: val.slice(0, idx), id: val.slice(idx + 1) };
}

function providerAuthState(
  provider: ModelProviderItem,
  secrets: Record<string, boolean>,
  codexHasCredential: boolean,
): { text: string; badgeClass: "ok" | "warn" | "err" | ""; pipClass: "" | "amber" | "red"; hasVault: boolean } {
  const secretKey = PROVIDER_META[provider.id]?.secret ?? "";
  const hasSecret = secretKey ? (secretKey in secrets ? Boolean(secrets[secretKey]) : provider.available) : true;
  if (provider.id === "openai-codex") {
    if (provider.available) {
      return {
        text: codexHasCredential ? "OAuth 就绪" : "已就绪",
        badgeClass: "ok",
        pipClass: "",
        hasVault: hasSecret,
      };
    }
    if (!hasSecret || provider.reason === "unconfigured") {
      return { text: "缺 OAUTH_STORE_KEY", badgeClass: "err", pipClass: "red", hasVault: false };
    }
    return { text: "待配对 OAuth", badgeClass: "warn", pipClass: "amber", hasVault: true };
  }
  if (provider.available) {
    return {
      text: secretKey ? `${secretKey} 已配置` : provider.id === "faux" ? "Mock 就绪" : "已就绪",
      badgeClass: "ok",
      pipClass: "",
      hasVault: hasSecret,
    };
  }
  const reasonText =
    (provider.reason && PROVIDER_REASON_MAP[provider.reason]) ||
    (secretKey && !hasSecret ? `缺 ${secretKey}` : provider.reason || "未就绪");
  return { text: reasonText, badgeClass: "err", pipClass: "red", hasVault: hasSecret };
}

function findPresetTarget(
  providers: readonly ModelProviderItem[],
  preferred: readonly string[],
  fallbackFirst = true,
): { provider: string; id: string } | null {
  const ready = providers.filter((p) => p.available && p.models.length > 0);
  for (const needle of preferred) {
    const parsed = splitModelKey(needle);
    const pId = parsed.provider;
    const mId = pId ? parsed.id : needle;
    for (const p of ready) {
      if (pId && p.id !== pId) continue;
      const found = p.models.find((mod) => mod.id === mId || mod.id.includes(mId));
      if (found) return { provider: p.id, id: found.id };
    }
  }
  if (fallbackFirst && ready.length > 0 && ready[0].models.length > 0) {
    return { provider: ready[0].id, id: ready[0].models[0].id };
  }
  return null;
}

function buildPcbBusSvg(
  providers: readonly ModelProviderItem[],
  mainProv: string,
  subProv: string,
  bgProv: string,
  selectedProv: string,
  focusTier: RoutingTier,
): string {
  const provCount = Math.max(1, providers.length);
  const provY = (provId: string): number => {
    const idx = providers.findIndex((p) => p.id === provId);
    const pos = idx === -1 ? 0 : idx;
    return Math.round(((pos + 0.5) / provCount) * 240);
  };
  const slotYMap: Record<RoutingTier, number> = { main: 40, subagent: 120, background: 200 };
  const chamferPath = (y1: number, y2: number, midX: number): string => {
    if (Math.abs(y1 - y2) <= 3) return `M 0 ${y1} L 112 ${y2}`;
    return `M 0 ${y1} L ${midX - 10} ${y1} L ${midX + 10} ${y2} L 112 ${y2}`;
  };

  const railLines = providers
    .map((p, idx) => {
      const y = Math.round(((idx + 0.5) / provCount) * 240);
      return `<path d="M 0 ${y} L 42 ${y}" stroke="rgba(136,148,170,0.18)" stroke-width="1.2" fill="none"/>`;
    })
    .join("");
  const slotStubs = Object.values(slotYMap)
    .map((y) => `<path d="M 70 ${y} L 112 ${y}" stroke="rgba(136,148,170,0.18)" stroke-width="1.2" fill="none"/>`)
    .join("");

  const traces: string[] = [];

  if (selectedProv && selectedProv !== mainProv && selectedProv !== subProv && selectedProv !== bgProv) {
    const sy = provY(selectedProv);
    const ty = slotYMap[focusTier];
    traces.push(
      `<path d="${chamferPath(sy, ty, 44)}" stroke="rgba(168,254,255,0.34)" stroke-width="1.5" stroke-dasharray="3 3" fill="none"/>`,
      `<circle cx="4" cy="${sy}" r="2.5" fill="#a8feff" fill-opacity="0.55"/>`,
    );
  }

  const subSourceProv = subProv || mainProv;
  const subY1 = provY(subSourceProv);
  const subStroke = subProv ? "#fcdf00" : "rgba(7,187,209,0.42)";
  traces.push(
    `<path d="${chamferPath(subY1, 120, 56)}" stroke="${subStroke}" stroke-width="${subProv ? "1.9" : "1.4"}" ${subProv ? "" : 'stroke-dasharray="4 3"'} fill="none"/>`,
    `<circle cx="108" cy="120" r="3" fill="${subProv ? "#fcdf00" : "#07bbd1"}" fill-opacity="${subProv ? "1" : "0.6"}"/>`,
  );

  const bgSourceProv = bgProv || mainProv;
  const bgY1 = provY(bgSourceProv);
  const bgStroke = bgProv ? "#fcdf00" : "rgba(7,187,209,0.36)";
  traces.push(
    `<path d="${chamferPath(bgY1, 200, 68)}" stroke="${bgStroke}" stroke-width="${bgProv ? "1.9" : "1.4"}" ${bgProv ? "" : 'stroke-dasharray="4 3"'} fill="none"/>`,
    `<circle cx="108" cy="200" r="3" fill="${bgProv ? "#fcdf00" : "#07bbd1"}" fill-opacity="${bgProv ? "1" : "0.55"}"/>`,
  );

  const mainY1 = provY(mainProv);
  traces.push(
    `<path d="${chamferPath(mainY1, 40, 48)}" stroke="#07bbd1" stroke-width="2.4" fill="none"/>`,
    `<circle cx="4" cy="${mainY1}" r="3.4" fill="#07bbd1"/>`,
    `<circle cx="48" cy="${Math.round((mainY1 + 40) / 2)}" r="2.5" fill="#fcdf00"/>`,
    `<circle cx="108" cy="40" r="3.4" fill="#07bbd1"/>`,
  );

  return `
    <svg class="m-pcb-svg" viewBox="0 0 112 240" preserveAspectRatio="none" aria-hidden="true">
      <line x1="56" y1="16" x2="56" y2="224" stroke="rgba(136,148,170,0.12)" stroke-width="1"/>
      ${railLines}
      ${slotStubs}
      ${traces.join("")}
    </svg>`;
}

export function renderModel(el: HTMLElement, state: D7State, ctx: ModCtx): ModuleCommandMutator {
  const m = state.model;
  const providers = m.providers.length ? m.providers : MODEL_PROVIDERS_FALLBACK;
  const activeAcc = m.codex.accounts.find((acc) => acc.id === m.codex.activeId) || m.codex.accounts[0];

  const mainKey = `${m.current.provider}/${m.current.id}`;
  const subKey = m.subagent.id ? `${m.subagent.provider}/${m.subagent.id}` : "";
  const bgKey = m.background.id ? `${m.background.provider}/${m.background.id}` : "";

  if (!savedBaseline || savedBaseline.revision !== m.revision || lastModelObj !== m) {
    savedBaseline = {
      revision: m.revision,
      mainKey,
      mainEffort: m.current.effort,
      subKey,
      subEffort: m.subagent.effort,
      bgKey,
      bgEffort: m.background.effort,
    };
    lastModelObj = m;
  }

  if (!selectedProviderId || !providers.some((p) => p.id === selectedProviderId)) {
    selectedProviderId = m.current.provider || providers[0]?.id || "";
  }
  const inspectedProvider = providers.find((p) => p.id === selectedProviderId) || providers[0];

  const mainDirty = mainKey !== savedBaseline.mainKey || m.current.effort !== savedBaseline.mainEffort;
  const subDirty = subKey !== savedBaseline.subKey || m.subagent.effort !== savedBaseline.subEffort;
  const bgDirty = bgKey !== savedBaseline.bgKey || m.background.effort !== savedBaseline.bgEffort;
  const anyDirty = mainDirty || subDirty || bgDirty;

  const providerOpts = (curVal: string, allowFollow = false): string => {
    const out = allowFollow ? [`<option value="">跟随主对话</option>`] : [];
    let matched = !curVal && allowFollow;
    for (const p of providers) {
      out.push(
        `<optgroup label="${escapeHtml(p.name)}${p.available ? "" : " (不可用)"}">${p.models
          .map((mod) => {
            const val = `${p.id}/${mod.id}`;
            if (curVal === val) matched = true;
            return `<option value="${escapeHtml(val)}" ${curVal === val ? "selected" : ""} ${!p.available && curVal !== val ? "disabled" : ""}>${escapeHtml(mod.name)} · ${escapeHtml(mod.id)}</option>`;
          })
          .join("")}</optgroup>`,
      );
    }
    if (curVal && !matched) {
      out.push(`<option value="${escapeHtml(curVal)}" selected>${escapeHtml(curVal)} (当前)</option>`);
    }
    return out.join("");
  };

  const effortOpts = (curEffort: string): string =>
    ["", ...EFFORTS]
      .map((e) => {
        const lbl = e === "" ? "默认" : e === "medium" ? "MED" : e.toUpperCase();
        return `<option value="${e}" ${curEffort === e ? "selected" : ""}>${lbl}</option>`;
      })
      .join("");

  const readyProviders = providers.filter((p) => p.available);
  const readyProviderIds = readyProviders.map((p) => escapeHtml(p.id)).join(" · ") || "—";
  const activeTierCount = 1 + (subKey ? 1 : 0) + (bgKey ? 1 : 0);

  const codexMeta = CODEX_STATUS_META[m.codex.status] ?? {
    label: m.codex.status || "未知",
    badge: "" as const,
    pip: "amber" as const,
    heroTone: "" as const,
  };
  const codexProvider = providers.find((p) => p.id === "openai-codex");
  const googleProvider = providers.find((p) => p.id === "google");
  const codexVaultOk =
    "OAUTH_STORE_KEY" in m.configuredSecrets
      ? Boolean(m.configuredSecrets.OAUTH_STORE_KEY)
      : codexProvider?.reason !== "unconfigured";

  const pairingCmd = `node ./chatgpt-login.mjs ${location.origin}`;
  const catalogRows = providers.flatMap((p) => p.models.map((mod) => ({ provider: p, mod })));

  const cartridgesHTML = providers
    .map((p) => {
      const auth = providerAuthState(p, m.configuredSecrets, m.codex.hasCredential);
      const isSelected = inspectedProvider?.id === p.id;
      const usedMain = m.current.provider === p.id;
      const usedSub = m.subagent.provider === p.id && Boolean(subKey);
      const usedBg = m.background.provider === p.id && Boolean(bgKey);
      const isBound = usedMain || usedSub || usedBg;
      const tierTags = [
        usedMain ? `<span class="m-tier-tag">主</span>` : "",
        usedSub ? `<span class="m-tier-tag is-amber">子</span>` : "",
        usedBg ? `<span class="m-tier-tag">压</span>` : "",
      ]
        .filter(Boolean)
        .join("");
      const cls = [
        "m-cartridge",
        isSelected ? "is-selected" : "",
        isBound ? "is-bound" : "",
        !p.available ? "is-unready" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `
        <button type="button" class="${cls}" data-m-prov-pick="${escapeHtml(p.id)}">
          <div class="m-cartridge-top">
            <span class="m-row-main"><span class="p-pip ${auth.pipClass}"></span><span class="m-cartridge-name">${escapeHtml(p.name)}</span></span>
            <span class="px-badge ${auth.badgeClass}">${escapeHtml(auth.text)}</span>
          </div>
          <div class="m-cartridge-meta">
            <span>${escapeHtml(p.id)} · ${p.models.length} 模型</span>
            <span>${tierTags || `<span class="muted">待命</span>`}</span>
          </div>
        </button>`;
    })
    .join("");

  const inspectedMeta = inspectedProvider
    ? PROVIDER_META[inspectedProvider.id] ?? { secret: "", endpoint: "自定义 API 通道" }
    : { secret: "", endpoint: "—" };
  const inspectedAuth = inspectedProvider
    ? providerAuthState(inspectedProvider, m.configuredSecrets, m.codex.hasCredential)
    : { text: "—", badgeClass: "" as const, pipClass: "" as const, hasVault: false };

  const inspectedModelsHTML =
    inspectedProvider && inspectedProvider.models.length
      ? `<div class="hw-chip-list">
          ${inspectedProvider.models
            .map((mod) => {
              const fullKey = `${inspectedProvider.id}/${mod.id}`;
              const isMain = mainKey === fullKey;
              const isSub = subKey === fullKey;
              const isBg = bgKey === fullKey;
              const isTarget =
                (focusedSlot === "main" && isMain) ||
                (focusedSlot === "subagent" && isSub) ||
                (focusedSlot === "background" && isBg);
              const tags = [
                isMain ? `<span class="m-tier-tag">主</span>` : "",
                isSub ? `<span class="m-tier-tag is-amber">子</span>` : "",
                isBg ? `<span class="m-tier-tag">压</span>` : "",
              ]
                .filter(Boolean)
                .join("");
              const disabled = !inspectedProvider.available && !isTarget;
              return `<button type="button" class="hw-chip m-model-chip ${isTarget ? "is-on" : ""}" data-m-pick-provider="${escapeHtml(inspectedProvider.id)}" data-m-pick-model="${escapeHtml(mod.id)}" ${disabled ? "disabled" : ""}><span>${escapeHtml(mod.id)}</span>${tags}</button>`;
            })
            .join("")}
        </div>`
      : `<span class="mono muted" style="font-size:11px">${
          inspectedProvider?.id === "openai-codex"
            ? "动态目录 · 完成下方 localhost:1455 OAuth 配对后同步模型"
            : "当前供应商暂无可用模型"
        }</span>`;

  const codexAccountsHTML = m.codex.accounts.length
    ? `<div class="hw-chip-list">
        ${m.codex.accounts
          .map((acc) => {
            const active = acc.id === m.codex.activeId;
            return `<button type="button" class="hw-chip m-model-chip ${active ? "is-on" : ""}" data-codex-pick="${escapeHtml(acc.id)}">
              <span class="p-pip ${acc.status === "ready" ? "" : "amber"}"></span>
              <span>${escapeHtml(acc.label || acc.id)}</span>
              <span class="muted">${acc.catalog} 模型</span>
            </button>`;
          })
          .join("")}
      </div>`
    : !m.codex.pendingTicket
      ? `<div class="m-codex-standby">未授权 · 当前由 ${readyProviderIds} 承担推理流量，点击「+ 授权」签发 1455 配对码。</div>`
      : "";

  const drawerProviderRowsHTML = providers
    .map((p) => {
      const auth = providerAuthState(p, m.configuredSecrets, m.codex.hasCredential);
      const pMeta = PROVIDER_META[p.id] ?? { secret: "—", endpoint: "API" };
      return `
        <tr class="${p.available ? "is-on" : "is-err"}">
          <td><span class="p-pip ${auth.pipClass}" style="margin-right:5px"></span>${escapeHtml(p.name)}</td>
          <td class="muted">${escapeHtml(pMeta.secret || "本地 Mock")}</td>
          <td><span class="px-badge ${auth.badgeClass}">${escapeHtml(auth.text)}</span></td>
          <td class="muted">${escapeHtml(pMeta.endpoint)}</td>
          <td class="is-num">${p.models.length}</td>
        </tr>`;
    })
    .join("");

  const drawerCatalogRowsHTML = catalogRows.length
    ? catalogRows
        .map(({ provider: p, mod }) => {
          const fullKey = `${p.id}/${mod.id}`;
          const isMain = mainKey === fullKey;
          const isSub = subKey === fullKey;
          const isBg = bgKey === fullKey;
          const tags = [
            isMain ? `<span class="m-tier-tag">主</span>` : "",
            isSub ? `<span class="m-tier-tag is-amber">子</span>` : "",
            isBg ? `<span class="m-tier-tag">压</span>` : "",
          ]
            .filter(Boolean)
            .join("");
          return `
            <tr class="${isMain || isSub || isBg ? "is-on" : ""}">
              <td class="is-trunc" title="${escapeHtml(fullKey)}">${escapeHtml(mod.id)}</td>
              <td class="muted">${escapeHtml(p.id)}</td>
              <td>${tags || `<span class="muted">—</span>`}</td>
              <td class="is-num">
                <span class="m-cat-acts">
                  <button type="button" class="m-cat-btn ${isMain ? "is-on" : ""}" data-m-assign="main" data-m-prov="${escapeHtml(p.id)}" data-m-mod="${escapeHtml(mod.id)}" ${!p.available && !isMain ? "disabled" : ""}>主</button>
                  <button type="button" class="m-cat-btn ${isSub ? "is-on" : ""}" data-m-assign="subagent" data-m-prov="${escapeHtml(p.id)}" data-m-mod="${escapeHtml(mod.id)}" ${!p.available && !isSub ? "disabled" : ""}>子</button>
                  <button type="button" class="m-cat-btn ${isBg ? "is-on" : ""}" data-m-assign="background" data-m-prov="${escapeHtml(p.id)}" data-m-mod="${escapeHtml(mod.id)}" ${!p.available && !isBg ? "disabled" : ""}>压</button>
                </span>
              </td>
            </tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="muted">暂无可用模型目录</td></tr>`;

  setHtml(el, `
    ${stageHeaderHTML(
      "model",
      state,
      `<span class="m-row-right">
        <span class="mono muted m-guard-lbl">防漏发</span>
        <button type="button" class="px-switch ${m.replyGuard ? "is-on" : ""}" id="m-reply-guard" aria-label="防漏发"></button>
      </span>`,
    )}
    <div class="fs-canvas m-stagger" style="--row-i:1">
      <section class="fs-hero">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("主路由", m.current.id || "—", `${m.current.provider} · ${m.current.effort || "默认"}`, anyDirty ? "amber" : "accent")}
          ${fsHeroMetricHTML("就绪供应商", `${readyProviders.length}/${providers.length}`, readyProviderIds, readyProviders.length ? "accent" : "err")}
          ${fsHeroMetricHTML("路由覆盖", `${activeTierCount}/3`, "主对话 · 子任务 · 后台")}
          ${fsHeroMetricHTML("Codex 1455", codexMeta.label, activeAcc ? activeAcc.label : codexVaultOk ? "OAUTH_STORE_KEY 就绪" : "缺 OAUTH_STORE_KEY", codexMeta.heroTone)}
        </div>
        <div class="m-hero-actions">
          ${googleProvider ? `<button type="button" class="px-btn sm" id="m-google-refresh" ${!googleProvider.available ? "disabled" : ""}>刷新 Gemini</button>` : ""}
          ${anyDirty ? `<button type="button" class="px-btn sm" id="m-reset">重置</button>` : ""}
          <button type="button" class="px-btn sm accent" id="m-save">应用 r${m.revNum}</button>
        </div>
      </section>

      <section class="fs-card m-pcb-board">
        <div class="fs-card-head">
          <span class="fs-card-title">PCB 路由总线 · 供应商插槽 → 分层槽位</span>
          <span class="mono muted" style="font-size:11px">当前聚焦槽位: <strong style="color:var(--ice)">${escapeHtml(SLOT_LABELS[focusedSlot])}</strong></span>
        </div>

        <div class="m-pcb-grid">
          <div class="m-pcb-col">
            <div class="m-stage-lbl">
              <span>Stage 01 · 供应商插槽</span>
              <span>${readyProviders.length}/${providers.length}</span>
            </div>
            <div class="m-cartridge-list">${cartridgesHTML}</div>
          </div>

          <div class="m-pcb-bus">
            ${buildPcbBusSvg(providers, m.current.provider, subKey ? m.subagent.provider : "", bgKey ? m.background.provider : "", inspectedProvider?.id || "", focusedSlot)}
          </div>

          <div class="m-pcb-col">
            <div class="m-stage-lbl">
              <span>Stage 02 · 分层路由槽位</span>
              <span>点击槽位后选模型</span>
            </div>
            <div class="m-slot-list">
              <div class="m-slot-card ${focusedSlot === "main" ? "is-focused" : ""} ${mainDirty ? "is-dirty" : ""}" data-m-slot="main">
                <div class="hw-slot-top">
                  <span class="hw-kpi-lbl"><span class="p-pip ${mainDirty ? "amber" : ""}"></span>默认主对话</span>
                  <span class="px-badge ${mainDirty ? "warn" : "ok"}">${mainDirty ? "未保存" : "主力"}</span>
                </div>
                <div class="m-slot-controls">
                  <select class="px-select" id="m-main-sel" aria-label="默认主对话模型">${providerOpts(mainKey)}</select>
                  <div class="px-seg m-eff-seg">
                    ${EFFORTS.map((e) => `<button type="button" class="px-seg-btn ${m.current.effort === e ? "is-on" : ""}" data-m-eff="${e}">${e === "medium" ? "MED" : e.toUpperCase()}</button>`).join("")}
                  </div>
                </div>
              </div>

              <div class="m-slot-card ${focusedSlot === "subagent" ? "is-focused" : ""} ${subDirty ? "is-dirty" : ""}" data-m-slot="subagent">
                <div class="hw-slot-top">
                  <span class="hw-kpi-lbl"><span class="p-pip ${subDirty ? "amber" : subKey ? "" : "muted"}"></span>子任务委派</span>
                  <span class="px-badge ${subDirty ? "warn" : subKey ? "ok" : ""}">${subDirty ? "未保存" : subKey ? "独立覆盖" : "跟随主对话"}</span>
                </div>
                <div class="m-slot-controls">
                  <select class="px-select" id="m-sub-sel" aria-label="子任务委派模型">${providerOpts(subKey, true)}</select>
                  <select class="px-select" id="m-sub-eff" aria-label="子任务委派档位" ${!subKey ? "disabled" : ""}>${effortOpts(m.subagent.effort)}</select>
                </div>
              </div>

              <div class="m-slot-card ${focusedSlot === "background" ? "is-focused" : ""} ${bgDirty ? "is-dirty" : ""}" data-m-slot="background">
                <div class="hw-slot-top">
                  <span class="hw-kpi-lbl"><span class="p-pip ${bgDirty ? "amber" : bgKey ? "" : "muted"}"></span>后台 / 上下文压缩</span>
                  <span class="px-badge ${bgDirty ? "warn" : bgKey ? "ok" : ""}">${bgDirty ? "未保存" : bgKey ? "独立覆盖" : "跟随主对话"}</span>
                </div>
                <div class="m-slot-controls">
                  <select class="px-select" id="m-bg-sel" aria-label="后台压缩模型">${providerOpts(bgKey, true)}</select>
                  <select class="px-select" id="m-bg-eff" aria-label="后台压缩档位" ${!bgKey ? "disabled" : ""}>${effortOpts(m.background.effort)}</select>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="m-inspector-bar">
          <div class="m-inspector-info">
            <span class="m-inspector-title">${escapeHtml(inspectedProvider?.name || "—")}</span>
            <span>${escapeHtml(inspectedMeta.endpoint)}</span>
            <span class="px-badge ${inspectedAuth.badgeClass}">${escapeHtml(inspectedAuth.text)}</span>
            ${inspectedProvider?.id === "google" ? `<button type="button" class="px-btn sm" data-m-google-refresh ${!inspectedProvider.available ? "disabled" : ""}>刷新目录</button>` : ""}
          </div>
          ${inspectedModelsHTML}
        </div>
      </section>

      <section class="fs-card m-codex-card">
        <div class="fs-card-head">
          <span class="m-row-main">
            <span class="p-pip ${codexMeta.pip}"></span>
            <span class="fs-card-title">Codex OAuth · localhost:1455</span>
            <span class="px-badge ${codexMeta.badge}">${escapeHtml(codexMeta.label)}</span>
          </span>
          <span class="m-row-right">
            <button type="button" class="px-btn sm" id="m-codex-refresh">刷新</button>
            <button type="button" class="px-btn sm accent" id="m-codex-oauth">+ 授权</button>
            <button type="button" class="px-btn sm danger" id="m-codex-logout">登出</button>
          </span>
        </div>
        ${specGridHTML([
          ["协议", "OAuth 2.0 PKCE · 1455", m.codex.hasCredential ? "accent" : undefined],
          ["账号", activeAcc ? `${activeAcc.label} (${activeAcc.id})` : m.codex.email || "未登录", activeAcc || m.codex.email ? "accent" : "amber"],
          ["到期", m.codex.expiresAt || "—", m.codex.status === "refresh_due" ? "amber" : m.codex.status === "refresh_failed" || m.codex.status === "reauth_required" ? "err" : undefined],
          ["能力", `Responses SSE · ${codexProvider?.models.length ?? 0} 模型 · ${m.codex.imageGeneration ? "生图就绪" : "生图未开"}`, m.codex.imageGeneration ? "accent" : undefined],
        ])}
        ${
          m.codex.pendingTicket
            ? `<div class="m-pair-strip">
                <div class="hw-slot-top">
                  <span class="hw-kpi-lbl"><span class="hw-pulse-dot amber"></span>本地 1455 回调配对中</span>
                  <span class="hw-chip is-warn">ticket: ${escapeHtml(m.codex.pendingTicket)}</span>
                </div>
                <div class="m-pair-row">
                  <div class="m-pair-cmd">${escapeHtml(pairingCmd)}</div>
                  <button type="button" class="px-btn sm accent" id="m-dl-helper">↓ chatgpt-login.mjs</button>
                  <button type="button" class="px-btn sm" id="m-copy-cmd">复制命令</button>
                  <button type="button" class="px-btn sm" id="m-copy-ticket">复制 ${escapeHtml(m.codex.pendingTicket)}</button>
                </div>
              </div>`
            : ""
        }
        ${codexAccountsHTML}
      </section>

      <details class="fs-drawer" id="m-catalog-drawer" ${drawerOpen ? "open" : ""}>
        <summary>供应商凭据与全量模型目录 · ${providers.length} 供应商 / ${catalogRows.length} 模型</summary>
        <div class="fs-drawer-body">
          <div class="hw-slot-top">
            <span class="mono muted" style="font-size:11px">快速预设与凭据核对</span>
            <span class="m-row-right">
              <button type="button" class="px-btn sm" data-m-preset="balanced">均衡</button>
              <button type="button" class="px-btn sm" data-m-preset="frugal">省流</button>
              <button type="button" class="px-btn sm" data-m-preset="follow">全跟随</button>
            </span>
          </div>
          <div class="hd-table-wrap">
            <table class="hd-table">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>凭据绑定</th>
                  <th>状态</th>
                  <th>通道端点</th>
                  <th class="is-num">模型数</th>
                </tr>
              </thead>
              <tbody>${drawerProviderRowsHTML}</tbody>
            </table>
          </div>
          <div class="hd-table-wrap" style="max-height:220px">
            <table class="hd-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>供应商</th>
                  <th>当前绑定</th>
                  <th class="is-num">设为主/子/压</th>
                </tr>
              </thead>
              <tbody>${drawerCatalogRowsHTML}</tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
    ${stageJouleFootHTML(
      "model",
      [
        { label: "路由自检", prompt: "model_manage 自检", reply: `${mainKey} · 子 ${subKey || "跟随"} · 后台 ${bgKey || "跟随"}` },
        { label: "省流", prompt: "后台切 deepseek-flash + low", reply: "后台已切 faux/deepseek-flash (low)", action: "save_bg" },
      ],
      ctx.replies,
    )}`);

  el.querySelectorAll<HTMLElement>("[data-m-prov-pick]").forEach((card) =>
    card.addEventListener("click", () => {
      selectedProviderId = card.dataset.mProvPick || "";
      ctx.refresh();
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-m-slot]").forEach((slotCard) =>
    slotCard.addEventListener("click", (ev) => {
      if ((ev.target as Element | null)?.closest("select, button")) return;
      const next = slotCard.dataset.mSlot as RoutingTier | undefined;
      if (next && next !== focusedSlot) {
        focusedSlot = next;
        ctx.refresh();
      }
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-m-eff]").forEach((chip) =>
    chip.addEventListener("click", () => {
      m.current.effort = chip.dataset.mEff!;
      focusedSlot = "main";
      ctx.refresh();
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-m-pick-provider]").forEach((chip) =>
    chip.addEventListener("click", () => {
      const prov = chip.dataset.mPickProvider || "";
      const modId = chip.dataset.mPickModel || "";
      if (!prov || !modId) return;
      if (focusedSlot === "main") {
        m.current.provider = prov;
        m.current.id = modId;
      } else if (focusedSlot === "subagent") {
        m.subagent.provider = prov;
        m.subagent.id = modId;
      } else {
        m.background.provider = prov;
        m.background.id = modId;
      }
      ctx.refresh();
    }),
  );

  el.querySelector<HTMLSelectElement>("#m-main-sel")?.addEventListener("change", (ev) => {
    const parsed = splitModelKey((ev.target as HTMLSelectElement).value);
    m.current.provider = parsed.provider;
    m.current.id = parsed.id;
    focusedSlot = "main";
    selectedProviderId = parsed.provider || selectedProviderId;
    ctx.refresh();
  });

  el.querySelector<HTMLSelectElement>("#m-sub-sel")?.addEventListener("change", (ev) => {
    const parsed = splitModelKey((ev.target as HTMLSelectElement).value);
    m.subagent.provider = parsed.provider;
    m.subagent.id = parsed.id;
    if (!parsed.id) m.subagent.effort = "";
    focusedSlot = "subagent";
    if (parsed.provider) selectedProviderId = parsed.provider;
    ctx.refresh();
  });

  el.querySelector<HTMLSelectElement>("#m-sub-eff")?.addEventListener("change", (ev) => {
    m.subagent.effort = (ev.target as HTMLSelectElement).value;
    focusedSlot = "subagent";
    ctx.refresh();
  });

  el.querySelector<HTMLSelectElement>("#m-bg-sel")?.addEventListener("change", (ev) => {
    const parsed = splitModelKey((ev.target as HTMLSelectElement).value);
    m.background.provider = parsed.provider;
    m.background.id = parsed.id;
    if (!parsed.id) m.background.effort = "";
    focusedSlot = "background";
    if (parsed.provider) selectedProviderId = parsed.provider;
    ctx.refresh();
  });

  el.querySelector<HTMLSelectElement>("#m-bg-eff")?.addEventListener("change", (ev) => {
    m.background.effort = (ev.target as HTMLSelectElement).value;
    focusedSlot = "background";
    ctx.refresh();
  });

  el.querySelectorAll<HTMLElement>("[data-m-assign]").forEach((actionBtn) =>
    actionBtn.addEventListener("click", () => {
      const tier = actionBtn.dataset.mAssign as RoutingTier | undefined;
      const prov = actionBtn.dataset.mProv || "";
      const modId = actionBtn.dataset.mMod || "";
      if (!tier || !prov || !modId) return;
      if (tier === "main") {
        m.current.provider = prov;
        m.current.id = modId;
      } else if (tier === "subagent") {
        m.subagent.provider = prov;
        m.subagent.id = modId;
      } else {
        m.background.provider = prov;
        m.background.id = modId;
      }
      focusedSlot = tier;
      selectedProviderId = prov;
      ctx.refresh();
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-m-preset]").forEach((presetBtn) =>
    presetBtn.addEventListener("click", () => {
      const mode = presetBtn.dataset.mPreset;
      if (mode === "follow") {
        m.subagent = { provider: "", id: "", effort: "" };
        m.background = { provider: "", id: "", effort: "" };
        ctx.refresh();
        return;
      }
      if (mode === "balanced") {
        const flagship = findPresetTarget(providers, ["openai-codex/gpt-5.3-codex", "deepseek/deepseek-reasoner", "google/gemini-2.5-pro", "faux/gpt-5.3-codex"]);
        const fast = findPresetTarget(providers, ["deepseek/deepseek-chat", "google/gemini-2.5-flash", "faux/deepseek-flash"]);
        if (flagship) {
          m.current.provider = flagship.provider;
          m.current.id = flagship.id;
          m.current.effort = "medium";
          selectedProviderId = flagship.provider;
        }
        m.subagent = { provider: "", id: "", effort: "" };
        if (fast) {
          m.background = { provider: fast.provider, id: fast.id, effort: "low" };
        }
        ctx.refresh();
        return;
      }
      if (mode === "frugal") {
        const fast = findPresetTarget(providers, ["faux/deepseek-flash", "deepseek/deepseek-chat", "google/gemini-2.5-flash"]);
        if (fast) {
          m.subagent = { provider: fast.provider, id: fast.id, effort: "low" };
          m.background = { provider: fast.provider, id: fast.id, effort: "low" };
        }
        ctx.refresh();
      }
    }),
  );

  el.querySelector("#m-reset")?.addEventListener("click", () => {
    if (!savedBaseline) return;
    const mainParsed = splitModelKey(savedBaseline.mainKey);
    const subParsed = splitModelKey(savedBaseline.subKey);
    const bgParsed = splitModelKey(savedBaseline.bgKey);
    m.current = { provider: mainParsed.provider, id: mainParsed.id, effort: savedBaseline.mainEffort };
    m.subagent = { provider: subParsed.provider, id: subParsed.id, effort: savedBaseline.subEffort };
    m.background = { provider: bgParsed.provider, id: bgParsed.id, effort: savedBaseline.bgEffort };
    ctx.refresh();
    ctx.toast("已重置未保存变更");
  });

  el.querySelector("#m-reply-guard")?.addEventListener("click", () => {
    void ctx.sync.toggleReplyGuard(!m.replyGuard);
  });

  el.querySelector("#m-save")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    void ctx.sync.saveModel({
      model: { provider: m.current.provider, id: m.current.id, ...(m.current.effort ? { reasoningEffort: m.current.effort } : {}) },
      subagentModel: m.subagent.id ? { provider: m.subagent.provider, id: m.subagent.id, ...(m.subagent.effort ? { reasoningEffort: m.subagent.effort } : {}) } : null,
      backgroundModel: m.background.id ? { provider: m.background.provider, id: m.background.id, ...(m.background.effort ? { reasoningEffort: m.background.effort } : {}) } : null,
    });
  });

  el.querySelectorAll<HTMLElement>("[data-codex-pick]").forEach((row) =>
    row.addEventListener("click", () => void ctx.sync.selectCodexAccount(row.dataset.codexPick!)),
  );

  el.querySelector("#m-codex-refresh")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    void ctx.sync.refreshCodexCatalog();
  });

  el.querySelector("#m-google-refresh")?.addEventListener("click", (ev) => {
    ctx.burst(ev.currentTarget as Element);
    void ctx.sync.refreshGoogleCatalog();
  });

  el.querySelectorAll<HTMLElement>("[data-m-google-refresh]").forEach((btn) =>
    btn.addEventListener("click", (ev) => {
      ctx.burst(ev.currentTarget as Element);
      void ctx.sync.refreshGoogleCatalog();
    }),
  );

  el.querySelector("#m-codex-oauth")?.addEventListener("click", () => void ctx.sync.startCodexLogin(m.codex.activeId || undefined));
  el.querySelector("#m-codex-logout")?.addEventListener("click", () => void ctx.sync.logoutCodex());

  el.querySelector("#m-dl-helper")?.addEventListener("click", () => {
    const fallbackScript = `// Joule Codex pairing helper\nconsole.log("Pair with ticket: ${m.codex.pendingTicket}");\n`;
    if (state.devSimAvailable || location.protocol === "file:") {
      downloadBlob("chatgpt-login.mjs", fallbackScript, "text/javascript;charset=utf-8");
      ctx.toast("已下载脚本");
      return;
    }
    void fetch("/admin/model/oauth/codex/helper.mjs")
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error("helper_fetch_failed"))))
      .then((code) => {
        downloadBlob("chatgpt-login.mjs", code, "text/javascript;charset=utf-8");
        ctx.toast("已下载 chatgpt-login.mjs");
      })
      .catch(() => {
        downloadBlob("chatgpt-login.mjs", fallbackScript, "text/javascript;charset=utf-8");
        ctx.toast("已下载脚本");
      });
  });

  el.querySelector("#m-copy-cmd")?.addEventListener("click", () => {
    navigator.clipboard?.writeText(pairingCmd).catch(() => {});
    ctx.toast("已复制命令");
  });

  el.querySelector("#m-copy-ticket")?.addEventListener("click", () => {
    navigator.clipboard?.writeText(m.codex.pendingTicket).catch(() => {});
    ctx.toast("已复制配对码");
  });

  el.querySelector<HTMLDetailsElement>("#m-catalog-drawer")?.addEventListener("toggle", (ev) => {
    drawerOpen = (ev.currentTarget as HTMLDetailsElement).open;
  });

  return (cmd) => {
    if (cmd === "save_bg" || cmd.includes("low")) {
      void ctx.sync.saveModel({
        backgroundModel: { provider: "faux", id: "deepseek-flash", reasoningEffort: "low" },
      });
      return "后台已切 faux/deepseek-flash (low)";
    }
    return undefined;
  };
}
