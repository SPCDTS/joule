import type { CuaDeviceView, D7State } from "../d7-state";
import { formatCuaPairingCommand } from "../ops-format";
import {
  emptyPlateHTML,
  escapeHtml,
  fsHeroMetricHTML,
  setHtml,
  specGridHTML,
  stageHeaderHTML,
  stageJouleFootHTML,
  subtabsHTML,
  type ModCtx,
} from "./shared";

let armedDeleteServerId: string | null = null;
let armedDeleteCuaId: string | null = null;
let armedDeletePeerId: string | null = null;
let selectedCuaId: string | null = null;

function renderSubbarHTML(state: D7State): string {
  const m = state.mcp;
  const enabledSrvs = m.servers.filter((s) => s.enabled).length;
  const onDevs = m.cua.devices.filter((d) => d.online).length;
  const pendingCf = m.cloudflare.changes.filter((c) => c.status === "pending").length;
  const tabs = subtabsHTML(
    [
      ["servers", "MCP"],
      ["cua", "设备"],
      ["cf", "Cloudflare"],
      ["peers", "外部 Agent"],
    ],
    m.subtab,
    "data-mcptab",
  );
  return `
    <div class="mcp-subbar m-stagger" style="--row-i:1">
      ${tabs}
      <div class="mcp-subbar-meta">
        <span class="px-badge ${enabledSrvs > 0 ? "ok" : ""}">${enabledSrvs}/${m.servers.length} 服务在线</span>
        <span class="px-badge ${onDevs > 0 ? "ok" : ""}">${onDevs}/${m.cua.devices.length} 设备</span>
        <span class="px-badge ${m.cloudflare.authorized ? (pendingCf > 0 ? "warn" : "ok") : "warn"}">CF ${m.cloudflare.authorized ? (pendingCf > 0 ? `${pendingCf} 待核` : "已授权") : "未授权"}</span>
        <span class="px-badge ${m.peers.some((p) => p.enabled) ? "ok" : ""}">${m.peers.filter((p) => p.enabled).length}/${m.peers.length} Peer</span>
      </div>
    </div>`;
}

function renderServersCanvas(m: D7State["mcp"]): string {
  const servers = m.servers;
  const activeSrv =
    servers.find((s) => s.id === (m.selectedServerId ?? m.expandedId)) || servers[0] || null;
  if (activeSrv && armedDeleteServerId !== activeSrv.id) {
    armedDeleteServerId = null;
  }

  const cardsHTML = servers
    .map((s) => {
      const isSelected = activeSrv?.id === s.id;
      const needOAuth = s.auth === "oauth" && !s.credentialSet;
      const allowCount = s.tools.filter((t) => t.allow).length;
      const transportTag =
        s.transport === "reverse-websocket"
          ? s.online
            ? "WS 在线"
            : "WS 离线"
          : s.transport || "http";
      return `
        <div class="mcp-srv-card ${isSelected ? "is-on" : s.tone === "warn" ? "is-warn" : ""}" data-mcp-open="${escapeHtml(s.id)}">
          <div class="hw-slot-top">
            <div class="m-row-main">
              <span class="${s.enabled ? (s.tone === "warn" ? "hw-pulse-dot amber" : "hw-pulse-dot") : "p-pip muted"}"></span>
              <span class="mono mcp-row-title" title="${escapeHtml(s.id)}">${escapeHtml(s.id)}</span>
            </div>
            <div class="m-row-right">
              ${
                needOAuth
                  ? `<button type="button" class="px-btn sm accent" data-mcp-oauth="${escapeHtml(s.id)}">OAuth</button>`
                  : `<button type="button" class="px-btn sm" data-mcp-ref="${escapeHtml(s.id)}">探测</button>`
              }
              <button type="button" class="px-switch ${s.enabled ? "is-on" : ""}" data-mcp-tog="${escapeHtml(s.id)}" aria-label="${escapeHtml(s.id)}"></button>
            </div>
          </div>
          <div class="hw-slot-top">
            <div class="m-row-main" style="gap:6px">
              <span class="hw-sub-pill">${escapeHtml(transportTag)}</span>
              <span class="hw-sub-pill">${escapeHtml(s.auth || "none")}</span>
              ${s.tone === "warn" ? `<span class="px-badge warn">${needOAuth ? "需授权" : "离线"}</span>` : ""}
            </div>
            <span class="mono muted" style="font-size:10.5px">${allowCount}/${s.tools.length} 工具</span>
          </div>
        </div>`;
    })
    .join("");

  const detailHTML = (() => {
    if (!activeSrv) {
      return emptyPlateHTML(
        "MCP-NONE",
        "暂无已配置的 MCP 服务",
        "展开左侧「+ 添加 MCP Server」接入远程 HTTP 或反向 WS 端点",
      );
    }
    const needOAuth = activeSrv.auth === "oauth" && !activeSrv.credentialSet;
    const isManagedAuth = activeSrv.auth === "managed";
    const isReverseWs = activeSrv.transport === "reverse-websocket";
    const allowCount = activeSrv.tools.filter((t) => t.allow).length;
    const roCount = activeSrv.tools.filter((t) => t.readOnly).length;
    const rules = activeSrv.resourceAllow
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const credLabel = activeSrv.credentialSet
      ? "已配置"
      : activeSrv.auth === "none"
        ? "无需凭据"
        : "未配置";

    return `
      <div class="fs-card-head">
        <div class="m-row-main">
          <span class="${activeSrv.enabled ? (activeSrv.tone === "warn" ? "hw-pulse-dot amber" : "hw-pulse-dot") : "p-pip muted"}"></span>
          <span class="mono mcp-detail-title">${escapeHtml(activeSrv.id)}</span>
          <span class="px-badge ${activeSrv.tone === "warn" ? "warn" : activeSrv.enabled ? "ok" : ""}">${escapeHtml(activeSrv.status)}</span>
        </div>
        <div class="m-row-right">
          <button type="button" class="px-btn sm" data-mcp-ref="${escapeHtml(activeSrv.id)}">探测</button>
          ${
            activeSrv.auth === "oauth"
              ? `<button type="button" class="px-btn sm ${needOAuth ? "accent" : ""}" data-mcp-oauth="${escapeHtml(activeSrv.id)}">${needOAuth ? "OAuth 登录" : "重连 OAuth"}</button>`
              : ""
          }
          ${
            activeSrv.auth === "oauth" && activeSrv.credentialSet
              ? `<button type="button" class="px-btn sm" data-mcp-oauth-refresh="${escapeHtml(activeSrv.id)}">刷新目录</button>
                 <button type="button" class="px-btn sm" data-mcp-logout="${escapeHtml(activeSrv.id)}">登出 OAuth</button>`
              : ""
          }
          <button type="button" class="px-btn sm danger" data-mcp-del="${escapeHtml(activeSrv.id)}">${armedDeleteServerId === activeSrv.id ? "确认移除" : "移除"}</button>
        </div>
      </div>
      ${specGridHTML([
        ["端点地址", activeSrv.url || "(reverse-websocket)", activeSrv.online === false ? "amber" : undefined],
        ["传输模式", activeSrv.transport || "http", undefined],
        ["认证方式", activeSrv.credentialKind || activeSrv.auth || "none", undefined],
        ["凭据状态", credLabel, activeSrv.credentialSet ? "accent" : activeSrv.auth === "none" ? undefined : "amber"],
        ["配置修订", activeSrv.revision.slice(0, 12) || "—", undefined],
      ])}
      ${
        isManagedAuth
          ? `<details class="fs-drawer" ${!activeSrv.credentialSet ? "open" : ""}>
              <summary>凭据配置 · ${activeSrv.credentialSet ? "已写入" : "未设置"}</summary>
              <div class="fs-drawer-body">
                <form id="mcp-secret-form" class="mcp-form-stack" data-mcp-secret-srv="${escapeHtml(activeSrv.id)}">
                  <div class="mcp-secret-row">
                    <input class="px-input" id="mcp-secret-hdr" value="Authorization" placeholder="Header"${isReverseWs ? " readonly" : ""}>
                    <input class="px-input" id="mcp-secret-val" type="password" placeholder="${isReverseWs ? "输入 32~256 位 Bearer 令牌…" : "Bearer token 或密钥…"}">
                    <button type="submit" class="px-btn sm accent">保存凭据</button>
                  </div>
                </form>
              </div>
            </details>`
          : ""
      }
      <div class="m-sec-head">
        <span>工具 Schema 与权限 · ${activeSrv.tools.length}</span>
        <span class="mono muted">${allowCount} 允许 · ${roCount} 只读</span>
      </div>
      ${
        activeSrv.tools.length
          ? `<div class="mcp-tool-list">
              ${activeSrv.tools
                .map(
                  (t) => `
                <div class="mcp-tool-row">
                  <span class="mono mcp-tool-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
                  <div class="m-row-right">
                    <button type="button" class="px-btn sm ${t.allow ? "accent" : ""}" data-mcp-tool-allow="${escapeHtml(activeSrv.id)}:${escapeHtml(t.name)}">允许</button>
                    <button type="button" class="px-btn sm ${t.readOnly ? "is-on" : ""}" data-mcp-tool-ro="${escapeHtml(activeSrv.id)}:${escapeHtml(t.name)}">只读</button>
                  </div>
                </div>`,
                )
                .join("")}
            </div>`
          : emptyPlateHTML("TOOLS-0", "尚未探测到工具", "点击「探测」拉取服务端 tools/list 清单")
      }
      ${
        rules.length
          ? `<div class="m-sec-head"><span>资源放行前缀 · ${rules.length}</span></div>
             <div class="hw-chip-list">${rules.map((r) => `<span class="hw-chip is-on">${escapeHtml(r)}</span>`).join("")}</div>`
          : ""
      }`;
  })();

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <div class="fs-split is-fill">
        <div class="mcp-rail-col">
          <div class="fs-card mcp-card-fill">
            <div class="fs-card-head">
              <span class="fs-card-title">服务节点</span>
              <span class="mono muted" style="font-size:11px">${servers.length} 个</span>
            </div>
            <div class="fs-stream">
              ${cardsHTML || emptyPlateHTML("MCP-00", "暂无接入服务", "使用下方抽屉添加新的 MCP Server")}
            </div>
          </div>
          <details class="fs-drawer" ${servers.length === 0 ? "open" : ""}>
            <summary>+ 添加 MCP Server</summary>
            <div class="fs-drawer-body">
              <form id="mcp-add-form" class="mcp-form-stack">
                <div class="mcp-form-row">
                  <input class="px-input" id="mcp-new-id" placeholder="服务名 (如 linear)…" required>
                  <select class="px-select" id="mcp-new-auth">
                    <option value="oauth">OAuth</option>
                    <option value="token">Token</option>
                    <option value="none">无认证 (none)</option>
                    <option value="reverse-websocket">反向 WS</option>
                  </select>
                </div>
                <div class="mcp-form-row">
                  <input class="px-input" id="mcp-new-url" placeholder="https://mcp.example.com/mcp">
                  <button type="submit" class="px-btn sm accent">保存</button>
                </div>
                <input class="px-input" id="mcp-new-scope" placeholder="OAuth Scope (仅 OAuth 可选)…">
              </form>
            </div>
          </details>
        </div>
        <div class="fs-card mcp-detail-col">
          ${detailHTML}
        </div>
      </div>
    </div>`;
}

function renderCuaCanvas(m: D7State["mcp"]): string {
  const cua = m.cua;
  const editingArc = cua.editingArcId ? cua.devices.find((d) => d.id === cua.editingArcId && d.id.startsWith("android:")) ?? null : null;
  const devs = cua.devices.filter(
    (d) =>
      (cua.filter === "all" || (cua.filter === "online") === d.online) &&
      (!cua.query ||
        d.name.toLowerCase().includes(cua.query.toLowerCase()) ||
        d.id.toLowerCase().includes(cua.query.toLowerCase())),
  );
  const activeDev: CuaDeviceView | null =
    devs.find((d) => d.id === selectedCuaId) ||
    cua.devices.find((d) => d.id === selectedCuaId) ||
    devs[0] ||
    cua.devices[0] ||
    null;

  if (activeDev && armedDeleteCuaId && !devs.some((d) => d.id === armedDeleteCuaId)) {
    armedDeleteCuaId = null;
  }

  const spotlightHTML = activeDev
    ? (() => {
        const isAndroid = activeDev.id.startsWith("android:");
        const osLabel = activeDev.os || (isAndroid ? "Android" : "Desktop");
        const endpoint = activeDev.url || cua.bridgeUrl || "(reverse-websocket)";
        return `
          <div class="mcp-spotlight-stage">
            <div class="hw-slot-top">
              <div class="m-row-main">
                <span class="${activeDev.online ? "hw-pulse-dot" : "p-pip muted"}"></span>
                <span class="mono mcp-detail-title">${escapeHtml(activeDev.name)}</span>
                <span class="hw-sub-pill">${escapeHtml(osLabel)}</span>
              </div>
              <span class="px-badge ${activeDev.online ? "ok" : "warn"}">${activeDev.online ? "在线" : "离线"}</span>
            </div>
            ${specGridHTML([
              ["设备 ID", activeDev.id, undefined],
              ["认证模式", activeDev.auth || (isAndroid ? "token" : "relay"), undefined],
              ["端点", endpoint, activeDev.online ? "accent" : undefined],
              ["延迟 / 状态", activeDev.online ? activeDev.rtt : "离线", activeDev.online ? "accent" : "amber"],
            ])}
            <div class="hw-slot-top">
              <div class="m-row-right">
                ${
                  cua.renamingId === activeDev.id
                    ? `<input class="px-input mcp-ren-in" data-ren-in="${escapeHtml(activeDev.id)}" value="${escapeHtml(activeDev.alias ?? "")}" placeholder="别名，留空恢复默认…"><button type="button" class="px-btn sm accent" data-ren-save="${escapeHtml(activeDev.id)}">✓</button>`
                    : `<button type="button" class="px-btn sm" data-ren-open="${escapeHtml(activeDev.id)}">改名</button>`
                }
                <button type="button" class="px-btn sm" data-cua-ping="${escapeHtml(activeDev.id)}">测速</button>
                ${
                  isAndroid
                    ? `<button type="button" class="px-btn sm" data-cua-edit="${escapeHtml(activeDev.id)}">编辑</button>`
                    : ""
                }
                ${
                  isAndroid && activeDev.auth === "oauth"
                    ? `<button type="button" class="px-btn sm ${activeDev.ready ? "" : "accent"}" data-cua-oauth="${escapeHtml(activeDev.id)}">${activeDev.ready ? "重连 OAuth" : "OAuth 授权"}</button>`
                    : ""
                }
              </div>
              ${
                isAndroid
                  ? `<button type="button" class="px-btn sm danger" data-cua-del="${escapeHtml(activeDev.id)}">${armedDeleteCuaId === activeDev.id ? "确认移除" : "移除"}</button>`
                  : `<span class="mono muted" style="font-size:10.5px">cua-spacesd 托管</span>`
              }
            </div>
          </div>`;
      })()
    : emptyPlateHTML("NODE-00", "暂无设备节点", "在右侧生成桌面配对脚本，或展开下方 Android ARC 接入");

  const deviceCardsHTML = devs
    .map((d) => {
      const isSelected = activeDev?.id === d.id;
      const isAndroid = d.id.startsWith("android:");
      const osLabel = d.os || (isAndroid ? "Android" : "Desktop");
      return `
        <div class="mcp-dev-card ${isSelected ? "is-on" : ""}" data-cua-sel="${escapeHtml(d.id)}">
          <div class="hw-slot-top">
            <div class="m-row-main">
              <span class="${d.online ? "hw-pulse-dot" : "p-pip muted"}"></span>
              <span class="mono mcp-row-title">${escapeHtml(d.name)}</span>
              <span class="hw-sub-pill">${escapeHtml(osLabel)}</span>
            </div>
            <span class="mono muted" style="font-size:11px">${d.online ? escapeHtml(d.rtt) : "离线"}</span>
          </div>
          <div class="mono muted" style="font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(d.url || d.id)}</div>
        </div>`;
    })
    .join("");

  const pendingHTML = cua.pendingCards
    .map(
      (pc) => `
      <div class="mcp-spotlight-stage">
        <div class="hw-slot-top">
          <span class="px-badge warn">待领配对券 · ${escapeHtml(pc.ticket.slice(0, 10))}</span>
          <div class="m-row-right">
            <select class="px-select" data-pc-plat="${escapeHtml(pc.id)}">
              <option value="mac" ${pc.platform === "mac" ? "selected" : ""}>macOS</option>
              <option value="win" ${pc.platform === "win" ? "selected" : ""}>Windows</option>
            </select>
            <button type="button" class="px-btn sm accent" data-pc-copy="${escapeHtml(pc.id)}">复制脚本</button>
            <button type="button" class="px-btn sm" data-pc-del="${escapeHtml(pc.id)}">×</button>
          </div>
        </div>
        <div class="mono mcp-cmd-box">${escapeHtml(pc.cmd)}</div>
      </div>`,
    )
    .join("");

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <div class="fs-split is-equal is-fill">
        <div class="mcp-rail-col">
          <div class="fs-card">
            <div class="fs-card-head">
              <span class="fs-card-title">设备焦点</span>
              <span class="mono muted" style="font-size:11px">${cua.online ? "WS 中继在线" : cua.configured ? "WS 待机" : "未配对"}</span>
            </div>
            ${spotlightHTML}
          </div>
          <div class="fs-card mcp-card-fill">
            <div class="fs-card-head">
              <span class="fs-card-title">已接入节点 · ${devs.length}/${cua.devices.length}</span>
              <div class="m-row-right">
                <div class="px-seg">
                  ${([["all", "全部"], ["online", "在线"], ["offline", "离线"]] as const)
                    .map(
                      ([k, lbl]) =>
                        `<button type="button" class="px-seg-btn ${cua.filter === k ? "is-on" : ""}" data-cua-f="${k}">${lbl}</button>`,
                    )
                    .join("")}
                </div>
                <input class="px-input mcp-search-in" id="cua-q" value="${escapeHtml(cua.query)}" placeholder="筛选设备…">
              </div>
            </div>
            <div class="fs-stream">
              ${deviceCardsHTML || emptyPlateHTML("FILTER-0", "无匹配设备", "调整过滤条件或新增配对设备")}
            </div>
          </div>
        </div>

        <div class="mcp-rail-col">
          <div class="fs-card">
            <div class="fs-card-head">
              <span class="fs-card-title">桌面配对 · 反向 WS</span>
              <button type="button" class="px-btn sm accent" id="cua-pair-btn">+ 生成配对命令</button>
            </div>
            ${specGridHTML([
              ["Bridge URL", cua.bridgeUrl || "未配置", cua.online ? "accent" : undefined],
              ["配对状态", cua.setupState || "new", cua.setupState === "managed" ? "accent" : "amber"],
              ["macOS 脚本", "/cua/join/mac.sh", undefined],
              ["Windows 脚本", "/cua/join/windows.ps1", undefined],
            ])}
            ${
              pendingHTML ||
              `<div class="mono muted" style="font-size:11px">点击右上「+ 生成配对命令」签发一次性 macOS / Windows 接入脚本。</div>`
            }
            ${
              cua.setupState === "new" || !cua.configured
                ? `<form id="cua-setup-form" class="mcp-form-stack" style="margin-top:8px">
                    <div class="mcp-form-row">
                      <input class="px-input" id="cua-setup-token" type="password" placeholder="首次启用：输入 32~256 位 Cua 桥令牌…" autocomplete="off" required>
                      <button type="submit" class="px-btn sm accent">保存桥令牌</button>
                    </div>
                  </form>`
                : `<details class="fs-drawer" style="margin-top:8px">
                    <summary>更新 Cua 桥令牌</summary>
                    <div class="fs-drawer-body">
                      <form id="cua-setup-form" class="mcp-form-stack">
                        <div class="mcp-form-row">
                          <input class="px-input" id="cua-setup-token" type="password" placeholder="输入新的 32~256 位 Cua 桥令牌…" autocomplete="off" required>
                          <button type="submit" class="px-btn sm accent">保存桥令牌</button>
                        </div>
                      </form>
                    </div>
                  </details>`
            }
          </div>

          <details class="fs-drawer" id="cua-arc-drawer" ${cua.devices.every((d) => !d.id.startsWith("android:")) || editingArc ? "open" : ""}>
            <summary>${editingArc ? `编辑 Android ARC · ${escapeHtml(editingArc.id)}` : `Android ARC 接入与设备工具 · ${cua.tools.length} 工具`}</summary>
            <div class="fs-drawer-body">
              <div class="hw-slot-top">
                <span class="mono muted" style="font-size:11px">${editingArc ? `修改 ${escapeHtml(editingArc.id)} 配置与启停` : "注册 Android ARC MCP 端点"}</span>
              </div>
              <form id="cua-arc-form" class="mcp-arc-grid">
                <input class="px-input" id="arc-in-id" value="${escapeHtml(editingArc ? editingArc.id : "")}" placeholder="空间 ID (如 pixel-9)…" ${editingArc ? "readonly" : ""} required>
                <input class="px-input" id="arc-in-name" value="${escapeHtml(editingArc ? editingArc.name : "")}" placeholder="设备别名 (可选，如 Pixel 9)…">
                <input class="px-input mcp-arc-wide" id="arc-in-url" value="${escapeHtml(editingArc?.url ?? "")}" placeholder="https://arc.example.test/mcp" required>
                <select class="px-select" id="arc-in-auth">
                  <option value="token" ${editingArc?.auth !== "oauth" ? "selected" : ""}>Bearer Token</option>
                  <option value="oauth" ${editingArc?.auth === "oauth" ? "selected" : ""}>OAuth</option>
                </select>
                <input class="px-input" id="arc-in-token" type="password" placeholder="${editingArc ? "留空保留已有 Token…" : "ARC Token…"}">
                <input class="px-input mcp-arc-wide" id="arc-in-scope" value="${escapeHtml(editingArc?.scope ?? "")}" placeholder="OAuth Scope (OAuth 可选)…">
                <div class="mcp-arc-wide" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <label class="mono" style="font-size:11px;display:inline-flex;align-items:center;gap:5px"><input type="checkbox" id="arc-in-enabled" ${editingArc ? (editingArc.enabled !== false ? "checked" : "") : "checked"}><span>启用设备</span></label>
                  <div class="m-row-right">
                    ${editingArc ? `<button type="button" class="px-btn sm" id="cua-arc-cancel">取消编辑</button>` : ""}
                    <button type="submit" class="px-btn sm accent">${editingArc ? "保存设备修改" : "接入 ARC 设备"}</button>
                  </div>
                </div>
              </form>
              ${
                cua.tools.length
                  ? `<div class="hw-chip-list">${cua.tools.map((t) => `<span class="hw-chip is-on">${escapeHtml(t)}</span>`).join("")}</div>`
                  : ""
              }
            </div>
          </details>
        </div>
      </div>
    </div>`;
}

function renderCloudflareCanvas(m: D7State["mcp"]): string {
  const cf = m.cloudflare;
  const hasDomain = Boolean(cf.domain && cf.domain !== "—");
  const pendingCount = cf.changes.filter((c) => c.status === "pending").length;
  const activeChg = cf.changes.find((c) => c.id === cf.selectedChangeId) || cf.changes[0] || null;

  const changeCardsHTML = cf.changes
    .map((c) => {
      const isPending = c.status === "pending";
      const isSelected = activeChg?.id === c.id;
      return `
        <div class="mcp-chg-card ${isSelected ? "is-on" : isPending ? "is-warn" : ""}" data-cf-sel="${escapeHtml(c.id)}">
          <div class="hw-slot-top">
            <div class="m-row-main">
              <span class="${isPending ? "hw-pulse-dot amber" : "p-pip"}"></span>
              <span class="mono mcp-row-title">${escapeHtml(c.action)}</span>
            </div>
            <div class="m-row-right">
              ${
                isPending
                  ? `<button type="button" class="px-btn sm accent" data-cf-act="approve" data-cf-id="${escapeHtml(c.id)}">批准</button><button type="button" class="px-btn sm danger" data-cf-act="reject" data-cf-id="${escapeHtml(c.id)}">拒绝</button>`
                  : `<span class="px-badge ${c.status === "rejected" ? "err" : "ok"}">${escapeHtml(c.status)}</span>`
              }
            </div>
          </div>
          <div class="mono muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.target)}</div>
        </div>`;
    })
    .join("");

  const detailHTML = activeChg
    ? (() => {
        const isPending = activeChg.status === "pending";
        return `
          <div class="fs-card-head">
            <span class="fs-card-title">2-Phase 变更核验</span>
            <span class="px-badge ${isPending ? "warn" : activeChg.status === "rejected" ? "err" : "ok"}">${escapeHtml(activeChg.status)}</span>
          </div>
          ${specGridHTML([
            ["变更 ID", activeChg.id, undefined],
            ["动作", activeChg.action, "accent"],
            ["目标", activeChg.target, undefined],
            ["当前状态", isPending ? "待人工批准" : activeChg.status, isPending ? "amber" : activeChg.status === "rejected" ? "err" : "accent"],
          ])}
          <div class="mono mcp-phase-box">
            ${
              isPending
                ? "Phase 1 预览已生成；批准后将进入 Phase 2 向 Cloudflare API 执行变更，未批准前不产生实际写入。"
                : `该变更单已处于 ${escapeHtml(activeChg.status)} 终态。`
            }
          </div>
          ${
            isPending
              ? `<div class="mcp-cf-actions">
                  <button type="button" class="px-btn danger" data-cf-act="reject" data-cf-id="${escapeHtml(activeChg.id)}">拒绝变更</button>
                  <button type="button" class="px-btn accent" data-cf-act="approve" data-cf-id="${escapeHtml(activeChg.id)}">批准执行</button>
                </div>`
              : ""
          }`;
      })()
    : `
        <div class="fs-card-head">
          <span class="fs-card-title">2-Phase 变更核验</span>
          <span class="hw-sub-pill">2-Phase</span>
        </div>
        ${emptyPlateHTML("CF-AUDIT", "未选中变更单", "选择左侧变更项查看目标与审批操作")}`;

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <div class="fs-hero">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("Cloudflare Zone", cf.domain || "—", hasDomain ? "已绑定单 Zone" : "等待 OAuth 授权", hasDomain ? "accent" : "amber")}
          ${fsHeroMetricHTML("OAuth 状态", cf.authorized ? "已授权" : cf.reauth ? "需重授" : "未授权", `${cf.scopes.length} Scopes`, cf.authorized ? "accent" : "amber")}
          ${fsHeroMetricHTML("待核变更", String(pendingCount), `${cf.changes.length} 总计`, pendingCount > 0 ? "amber" : "")}
        </div>
        <div class="m-row-right">
          <button type="button" class="px-btn sm accent" id="cf-auth-btn">${cf.authorized ? "重授" : "授权"}</button>
        </div>
        ${
          cf.scopes.length
            ? `<div class="hw-chip-list" style="width:100%">${cf.scopes.map((sc) => `<span class="hw-chip is-on">${escapeHtml(sc)}</span>`).join("")}</div>`
            : ""
        }
      </div>

      <div class="fs-split is-equal is-fill">
        <div class="fs-card mcp-card-fill">
          <div class="fs-card-head">
            <span class="fs-card-title">待核变更队列</span>
            <span class="mono muted" style="font-size:11px">${pendingCount} 待审 / ${cf.changes.length}</span>
          </div>
          <div class="fs-stream">
            ${changeCardsHTML || emptyPlateHTML("CF-QUEUE-0", "暂无待核 Cloudflare 变更", "DNS / Cache / Bucket 写操作会在此排队等待批准")}
          </div>
        </div>
        <div class="fs-card">
          ${detailHTML}
        </div>
      </div>
    </div>`;
}

function renderPeersCanvas(m: D7State["mcp"]): string {
  const peers = m.peers;
  const activePeer = peers.find((p) => p.id === m.selectedPeerId) || peers[0] || null;
  if (activePeer && armedDeletePeerId !== activePeer.id) {
    armedDeletePeerId = null;
  }
  const enabledCount = peers.filter((p) => p.enabled).length;
  const endpoint = m.peerEndpoint || `${location.origin}/mcp/peer`;

  const revealedHTML = m.peerRevealed
    ? `
      <div class="mcp-spotlight-stage">
        <div class="hw-slot-top">
          <span class="px-badge warn">一次性令牌 · ${escapeHtml(m.peerRevealed.id)}</span>
          <div class="m-row-right">
            <button type="button" class="px-btn sm accent" id="peer-copy-cfg">复制配置</button>
            <button type="button" class="px-btn sm" id="peer-copy-tok">复制令牌</button>
            <button type="button" class="px-btn sm" id="peer-hide-tok">隐藏</button>
          </div>
        </div>
        <pre class="mono" style="margin:0;padding:10px;border:1px solid var(--line);overflow:auto;font-size:11px;line-height:1.45">${escapeHtml(m.peerRevealed.config)}</pre>
        <div class="muted" style="font-size:11px">请立即保存。关闭或刷新后服务端不再回显明文令牌，遗失可点「轮换令牌」。</div>
      </div>`
    : "";

  const listHTML = peers
    .map((p) => {
      const isSelected = activePeer?.id === p.id;
      const pendingCount = p.pendingCount ?? 0;
      return `
        <div class="mcp-srv-card ${isSelected ? "is-on" : ""}" data-peer-sel="${escapeHtml(p.id)}">
          <div class="hw-slot-top">
            <div class="m-row-main">
              <span class="${p.online ? "hw-pulse-dot" : "p-pip muted"}"></span>
              <span class="mono mcp-row-title" title="${escapeHtml(p.id)}">${escapeHtml(p.name)}</span>
            </div>
            <div class="m-row-right">
              <button type="button" class="px-switch ${p.enabled ? "is-on" : ""}" data-peer-tog="${escapeHtml(p.id)}" aria-label="${escapeHtml(p.id)}"></button>
            </div>
          </div>
          <div class="hw-slot-top">
            <div class="m-row-main" style="gap:6px">
              <span class="hw-sub-pill">${escapeHtml(p.id)}</span>
              <span class="px-badge ${p.trust === "trusted" ? "warn" : ""}">${p.trust === "trusted" ? "trusted" : "sandboxed"}</span>
              ${p.online ? `<span class="px-badge ok">在线值班</span>` : ""}
              ${pendingCount > 0 ? `<span class="px-badge warn">待收 ${pendingCount}</span>` : ""}
            </div>
            <span class="mono muted" style="font-size:10.5px">${escapeHtml(p.tokenPrefix)}…</span>
          </div>
        </div>`;
    })
    .join("");

  const detailHTML = activePeer
    ? `
      <div class="fs-card-head">
        <div class="m-row-main">
          <span class="${activePeer.online ? "hw-pulse-dot" : "p-pip muted"}"></span>
          <span class="mono mcp-detail-title">${escapeHtml(activePeer.name)}</span>
          <span class="px-badge ${activePeer.enabled ? "ok" : ""}">${activePeer.enabled ? "已启用" : "已停用"}</span>
          ${activePeer.online ? `<span class="px-badge ok">在线值班</span>` : ""}
        </div>
        <div class="m-row-right">
          <button type="button" class="px-btn sm" data-peer-rot="${escapeHtml(activePeer.id)}">轮换令牌</button>
          <button type="button" class="px-btn sm danger" data-peer-del="${escapeHtml(activePeer.id)}">${armedDeletePeerId === activePeer.id ? "确认移除" : "移除"}</button>
        </div>
      </div>
      ${specGridHTML([
        ["Peer ID", activePeer.id, undefined],
        ["信任等级", activePeer.trust === "trusted" ? "trusted（可信己方 Agent）" : "sandboxed（外部隔离 Agent）", activePeer.trust === "trusted" ? "amber" : undefined],
        ["值班状态", activePeer.online ? "在线监听中" : "离线（留言将暂存信箱）", activePeer.online ? "accent" : undefined],
        ["待签收消息", String(activePeer.pendingCount ?? 0), (activePeer.pendingCount ?? 0) > 0 ? "amber" : undefined],
        ["令牌前缀", `${activePeer.tokenPrefix}…`, undefined],
        ["MCP 端点", endpoint, "accent"],
      ])}
      <div class="mcp-spotlight-stage">
        <div class="muted" style="font-size:11.5px">在 Claude Code、Codex 或其他支持 Streamable HTTP MCP 的客户端中配置 POST 端点并携带 Bearer 令牌即可调用 ask_joule 与 poll_joule；配合仓库内 skills/joule-peer/ 与 /peer/watch、/peer/inbox 可接收 Joule 主动投递的离线或实时消息。</div>
      </div>`
    : emptyPlateHTML("PEER-00", "暂无外部 Agent 接入", "在左侧创建 Peer 令牌后，把 MCP 配置贴入对方客户端即可双向对话");

  return `
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <div class="fs-hero">
        <div class="fs-hero-metrics">
          ${fsHeroMetricHTML("MCP 端点", endpoint, "无状态 Streamable HTTP", "accent")}
          ${fsHeroMetricHTML("已启用 Peer", `${enabledCount}/${peers.length}`, "Bearer Token", enabledCount > 0 ? "accent" : "")}
        </div>
      </div>
      ${revealedHTML}
      <div class="fs-split is-equal is-fill">
        <div class="fs-card mcp-card-fill">
          <div class="fs-card-head">
            <span class="fs-card-title">已登记外部 Agent</span>
            <span class="mono muted" style="font-size:11px">${peers.length} 个</span>
          </div>
          <form id="peer-add-form" style="display:flex;flex-direction:column;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--line)">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <input class="px-input" id="peer-in-id" placeholder="ID，如 claude-code" pattern="[a-z][a-z0-9_-]{0,47}" required>
              <input class="px-input" id="peer-in-name" placeholder="显示名称，如 Claude Code" maxlength="64" required>
            </div>
            <div style="display:flex;gap:8px;align-items:center">
              <select class="px-select" id="peer-in-trust" style="flex:1">
                <option value="trusted">trusted（可信己方 Agent · 禁控制面，Tier 2 需审批）</option>
                <option value="sandboxed">sandboxed（外部隔离 Agent · 独立沙箱与公开记忆）</option>
              </select>
              <button type="submit" class="px-btn sm accent">+ 创建令牌</button>
            </div>
          </form>
          <div class="fs-stream">
            ${listHTML || emptyPlateHTML("PEER-EMPTY", "尚未创建令牌", "创建后仅显示一次明文令牌")}
          </div>
        </div>
        <div class="fs-card">
          ${detailHTML}
        </div>
      </div>
    </div>`;
}

export function renderMcp(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  const m = state.mcp;
  const subCanvasHTML =
    m.subtab === "servers"
      ? renderServersCanvas(m)
      : m.subtab === "cua"
        ? renderCuaCanvas(m)
        : m.subtab === "peers"
          ? renderPeersCanvas(m)
          : renderCloudflareCanvas(m);

  setHtml(el, `
    ${stageHeaderHTML("mcp", state)}
    ${renderSubbarHTML(state)}
    ${subCanvasHTML}
    ${stageJouleFootHTML("mcp", [{ label: "测连通", prompt: "检测 MCP 与 Cua", reply: `${m.servers.filter((s) => s.enabled).length}/${m.servers.length} MCP · ${m.cua.devices.length} 设备` }], ctx.replies)}`);

  el.querySelectorAll<HTMLElement>("[data-mcptab]").forEach((tabEl) =>
    tabEl.addEventListener("click", () => {
      armedDeleteServerId = null;
      armedDeleteCuaId = null;
      armedDeletePeerId = null;
      if (tabEl.dataset.mcptab !== "peers") m.peerRevealed = null;
      ctx.setSubtab("mcp", tabEl.dataset.mcptab!);
    }),
  );

  if (m.subtab === "servers") {
    el.querySelectorAll<HTMLElement>("[data-mcp-open]").forEach((rowEl) =>
      rowEl.addEventListener("click", (ev) => {
        if ((ev.target as Element).closest("button, input, select")) return;
        const id = rowEl.dataset.mcpOpen!;
        m.selectedServerId = id;
        m.expandedId = id;
        armedDeleteServerId = null;
        ctx.refresh();
      }),
    );

    const applySelection = (srv: D7State["mcp"]["servers"][number]) =>
      ctx.sync.mcpManageAction("activate", {
        id: srv.id,
        expectedRevision: srv.revision,
        selection: {
          allow: srv.tools.filter((t) => t.allow).map((t) => t.name),
          readOnly: srv.tools.filter((t) => t.readOnly).map((t) => t.name),
          resourceAllow: srv.resourceAllow.split(/\r?\n/).filter(Boolean),
        },
      });

    el.querySelectorAll<HTMLElement>("[data-mcp-tog]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const s = m.servers.find((x) => x.id === ctrl.dataset.mcpTog);
        if (!s) return;
        if (s.enabled) void ctx.sync.mcpManageAction("disable", { id: s.id, expectedRevision: s.revision });
        else void applySelection(s);
      }),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-oauth]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => void ctx.sync.loginMcpServer(ctrl.dataset.mcpOauth!)),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-oauth-refresh]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => void ctx.sync.refreshMcpOAuth(ctrl.dataset.mcpOauthRefresh!)),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-logout]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => void ctx.sync.logoutMcpServer(ctrl.dataset.mcpLogout!)),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-ref]").forEach((ctrl) =>
      ctrl.addEventListener("click", (ev) => {
        ctx.burst(ev.currentTarget as Element);
        const s = m.servers.find((x) => x.id === ctrl.dataset.mcpRef);
        if (s) void ctx.sync.mcpManageAction("probe", { id: s.id, expectedRevision: s.revision });
      }),
    );

    const parseToolPair = (raw: string): [string, string] => {
      const idx = raw.indexOf(":");
      return idx === -1 ? [raw, ""] : [raw.slice(0, idx), raw.slice(idx + 1)];
    };

    el.querySelectorAll<HTMLElement>("[data-mcp-tool-allow]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const [sid, tn] = parseToolPair(ctrl.dataset.mcpToolAllow!);
        const srv = m.servers.find((s) => s.id === sid);
        const tool = srv?.tools.find((t) => t.name === tn);
        if (srv && tool) {
          tool.allow = !tool.allow;
          void applySelection(srv);
        }
      }),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-tool-ro]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const [sid, tn] = parseToolPair(ctrl.dataset.mcpToolRo!);
        const srv = m.servers.find((s) => s.id === sid);
        const tool = srv?.tools.find((t) => t.name === tn);
        if (srv && tool) {
          tool.readOnly = !tool.readOnly;
          void applySelection(srv);
        }
      }),
    );

    el.querySelectorAll<HTMLElement>("[data-mcp-del]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const id = ctrl.dataset.mcpDel!;
        const srv = m.servers.find((s) => s.id === id);
        if (!srv) return;
        if (armedDeleteServerId !== id) {
          armedDeleteServerId = id;
          ctx.refresh();
          return;
        }
        armedDeleteServerId = null;
        void ctx.sync.mcpManageAction("remove", { id: srv.id, expectedRevision: srv.revision });
      }),
    );

    el.querySelector<HTMLFormElement>("#mcp-secret-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const formEl = ev.currentTarget as HTMLFormElement;
      const sid = formEl.dataset.mcpSecretSrv || "";
      const srv = m.servers.find((s) => s.id === sid);
      const hdr = el.querySelector<HTMLInputElement>("#mcp-secret-hdr")?.value.trim() || "Authorization";
      const val = el.querySelector<HTMLInputElement>("#mcp-secret-val")?.value.trim() ?? "";
      if (!srv || !val) return;
      void ctx.sync.saveMcpSecret(srv.id, srv.revision, hdr, val);
    });

    el.querySelector("#mcp-add-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const id = el.querySelector<HTMLInputElement>("#mcp-new-id")?.value.trim() ?? "";
      const auth = el.querySelector<HTMLSelectElement>("#mcp-new-auth")?.value ?? "token";
      const url = el.querySelector<HTMLInputElement>("#mcp-new-url")?.value.trim() ?? "";
      const scope = el.querySelector<HTMLInputElement>("#mcp-new-scope")?.value.trim() ?? "";
      if (!id) return;
      if (auth !== "reverse-websocket" && !url) return;
      void ctx.sync.mcpManageAction("put", {
        expectedRevision: "absent",
        server:
          auth === "reverse-websocket"
            ? { id, transport: "reverse-websocket" }
            : { id, url, auth, ...(auth === "oauth" && scope ? { scope } : {}) },
      });
    });
  } else if (m.subtab === "cua") {
    const cua = m.cua;
    el.querySelectorAll<HTMLElement>("[data-cua-f]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        cua.filter = ctrl.dataset.cuaF as D7State["mcp"]["cua"]["filter"];
        ctx.refresh();
      }),
    );
    el.querySelector<HTMLInputElement>("#cua-q")?.addEventListener("input", (ev) => {
      cua.query = (ev.target as HTMLInputElement).value;
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-cua-sel]").forEach((rowEl) =>
      rowEl.addEventListener("click", () => {
        selectedCuaId = rowEl.dataset.cuaSel!;
        armedDeleteCuaId = null;
        ctx.refresh();
      }),
    );
    el.querySelector("#cua-pair-btn")?.addEventListener("click", () => void ctx.sync.cuaPair());
    el.querySelector<HTMLFormElement>("#cua-setup-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const token = el.querySelector<HTMLInputElement>("#cua-setup-token")?.value.trim() ?? "";
      if (!token) return;
      void ctx.sync.cuaSetup(token);
    });
    el.querySelectorAll<HTMLElement>("[data-cua-edit]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        cua.editingArcId = ctrl.dataset.cuaEdit!;
        ctx.refresh();
      }),
    );
    el.querySelector("#cua-arc-cancel")?.addEventListener("click", () => {
      cua.editingArcId = null;
      ctx.refresh();
    });
    el.querySelector<HTMLFormElement>("#cua-arc-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const rawId = el.querySelector<HTMLInputElement>("#arc-in-id")?.value.trim() ?? "";
      const name = el.querySelector<HTMLInputElement>("#arc-in-name")?.value.trim() ?? "";
      const url = el.querySelector<HTMLInputElement>("#arc-in-url")?.value.trim() ?? "";
      const auth = el.querySelector<HTMLSelectElement>("#arc-in-auth")?.value === "oauth" ? "oauth" : "token";
      const token = el.querySelector<HTMLInputElement>("#arc-in-token")?.value.trim() ?? "";
      const scope = el.querySelector<HTMLInputElement>("#arc-in-scope")?.value.trim() ?? "";
      const enabledEl = el.querySelector<HTMLInputElement>("#arc-in-enabled");
      const enabled = enabledEl ? enabledEl.checked : true;
      if (!rawId || !url) return;
      const spaceId = rawId.startsWith("android:") ? rawId : `android:${rawId}`;
      const existing = cua.editingArcId === spaceId ? cua.devices.find((x) => x.id === spaceId) : null;
      void ctx.sync.saveAndroidDevice({
        id: spaceId,
        name: name || rawId,
        url,
        auth,
        ...(auth === "token" && token ? { token } : {}),
        ...(auth === "oauth" && scope ? { scope } : {}),
        enabled,
        expectedRevision: existing?.revision || "absent",
      });
    });
    el.querySelectorAll<HTMLSelectElement>("[data-pc-plat]").forEach((selectEl) =>
      selectEl.addEventListener("change", () => {
        const pc = cua.pendingCards.find((x) => x.id === selectEl.dataset.pcPlat);
        if (pc) {
          pc.platform = selectEl.value as "mac" | "win";
          const origin = pc.origin || location.origin;
          pc.cmd = formatCuaPairingCommand(pc.platform, origin, pc.ticket);
          ctx.refresh();
        }
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-pc-copy]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const pc = cua.pendingCards.find((x) => x.id === ctrl.dataset.pcCopy);
        if (pc) {
          navigator.clipboard?.writeText(pc.cmd).catch(() => {});
          ctx.toast("已复制");
        }
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-pc-del]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        cua.pendingCards = cua.pendingCards.filter((x) => x.id !== ctrl.dataset.pcDel);
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-ren-open]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        cua.renamingId = ctrl.dataset.renOpen!;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-ren-save]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const id = ctrl.dataset.renSave!;
        const val = el.querySelector<HTMLInputElement>(`[data-ren-in="${id}"]`)?.value.trim() ?? "";
        const d = cua.devices.find((x) => x.id === id);
        if (d) void ctx.sync.cuaRename(id, val, d.alias ?? "", cua.revision || "");
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-cua-ping]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => void ctx.sync.cuaTestDevice(ctrl.dataset.cuaPing!)),
    );
    el.querySelectorAll<HTMLElement>("[data-cua-oauth]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => void ctx.sync.startAndroidOAuth(ctrl.dataset.cuaOauth!)),
    );
    el.querySelectorAll<HTMLElement>("[data-cua-del]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const id = ctrl.dataset.cuaDel!;
        const d = cua.devices.find((x) => x.id === id);
        if (!d || !id.startsWith("android:")) return;
        if (armedDeleteCuaId !== id) {
          armedDeleteCuaId = id;
          ctx.refresh();
          return;
        }
        armedDeleteCuaId = null;
        if (selectedCuaId === id) selectedCuaId = null;
        void ctx.sync.deleteAndroidDevice(id, d.revision || "absent");
      }),
    );
  } else if (m.subtab === "peers") {
    el.querySelector<HTMLFormElement>("#peer-add-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const id = el.querySelector<HTMLInputElement>("#peer-in-id")?.value.trim() ?? "";
      const name = el.querySelector<HTMLInputElement>("#peer-in-name")?.value.trim() ?? "";
      const trust = el.querySelector<HTMLSelectElement>("#peer-in-trust")?.value === "sandboxed" ? "sandboxed" : "trusted";
      if (!id || !name) return;
      void ctx.sync.createAgentPeer({ id, name, trust });
    });
    el.querySelector("#peer-copy-cfg")?.addEventListener("click", () => {
      if (m.peerRevealed) {
        void navigator.clipboard?.writeText(m.peerRevealed.config).then(() => ctx.toast("已复制 MCP 配置"), () => ctx.toast("复制失败，请手动选择文本"));
      }
    });
    el.querySelector("#peer-copy-tok")?.addEventListener("click", () => {
      if (m.peerRevealed) {
        void navigator.clipboard?.writeText(m.peerRevealed.token).then(() => ctx.toast("已复制令牌"), () => ctx.toast("复制失败，请手动选择文本"));
      }
    });
    el.querySelector("#peer-hide-tok")?.addEventListener("click", () => {
      m.peerRevealed = null;
      ctx.refresh();
    });
    el.querySelectorAll<HTMLElement>("[data-peer-sel]").forEach((rowEl) =>
      rowEl.addEventListener("click", (ev) => {
        if ((ev.target as Element).closest("button")) return;
        m.selectedPeerId = rowEl.dataset.peerSel!;
        armedDeletePeerId = null;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-peer-tog]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const p = m.peers.find((x) => x.id === ctrl.dataset.peerTog);
        if (!p) return;
        void ctx.sync.updateAgentPeer(p.id, { expectedRevision: p.revision, enabled: !p.enabled });
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-peer-rot]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const p = m.peers.find((x) => x.id === ctrl.dataset.peerRot);
        if (!p) return;
        void ctx.sync.updateAgentPeer(p.id, { expectedRevision: p.revision, rotateToken: true });
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-peer-del]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const id = ctrl.dataset.peerDel!;
        if (armedDeletePeerId !== id) {
          armedDeletePeerId = id;
          ctx.refresh();
          return;
        }
        armedDeletePeerId = null;
        void ctx.sync.deleteAgentPeer(id);
      }),
    );
  } else {
    const cf = m.cloudflare;
    el.querySelector("#cf-auth-btn")?.addEventListener("click", () => void ctx.sync.startCloudflare());
    el.querySelectorAll<HTMLElement>("[data-cf-sel]").forEach((rowEl) =>
      rowEl.addEventListener("click", (ev) => {
        if ((ev.target as Element).closest("button")) return;
        cf.selectedChangeId = rowEl.dataset.cfSel!;
        ctx.refresh();
      }),
    );
    el.querySelectorAll<HTMLElement>("[data-cf-act]").forEach((ctrl) =>
      ctrl.addEventListener("click", () => {
        const dec = ctrl.dataset.cfAct;
        const id = ctrl.dataset.cfId;
        if (id && (dec === "approve" || dec === "reject")) void ctx.sync.cloudflareDecision(id, dec);
      }),
    );
  }
}
