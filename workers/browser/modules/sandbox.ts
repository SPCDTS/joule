import type { D7State, SandboxFileView, SandboxResourceView } from "../d7-state";
import type { LayerfsColdStartView, LayerfsCommitStatus, LayerfsOpDetailView, LayerfsPercentileStats, LayerfsWarmGroupView, LayerfsWarmSummaryView } from "../types";
import {
  emptyPlateHTML,
  escapeHtml,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
  type ModCtx,
} from "./shared";

type ExtTone = "img" | "code" | "doc" | "bin";

interface FolderGroup {
  dir: string;
  items: SandboxFileView[];
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  md: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  json: "application/json",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  html: "text/html",
  py: "text/x-python",
  sh: "text/x-shellscript",
  yml: "application/yaml",
  yaml: "application/yaml",
  toml: "application/toml",
};

let renamingKey: string | null = null;

function fileExtension(key: string): string {
  const slash = key.lastIndexOf("/");
  const base = slash >= 0 ? key.slice(slash + 1) : key;
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : "";
}

function getExtMeta(file: SandboxFileView): { badge: string; tone: ExtTone; mime: string } {
  const rawExt = fileExtension(file.key);
  const badge = rawExt ? rawExt.toUpperCase().slice(0, 4) : file.kind === "image" ? "IMG" : file.kind === "binary" ? "BIN" : "TXT";
  const mime =
    MIME_BY_EXT[rawExt] ??
    (file.kind === "image" ? "image/*" : file.kind === "binary" ? "application/octet-stream" : "text/plain");
  if (file.kind === "image") return { badge, tone: "img", mime };
  if (file.kind === "binary") return { badge, tone: "bin", mime };
  if (rawExt === "md" || rawExt === "txt" || rawExt === "log" || rawExt === "csv") return { badge, tone: "doc", mime };
  if (["json", "ts", "tsx", "js", "jsx", "mjs", "py", "sh", "css", "html", "yml", "yaml", "toml"].includes(rawExt)) {
    return { badge, tone: "code", mime };
  }
  return { badge, tone: "doc", mime };
}

function formatPoolLabel(res: SandboxResourceView): string {
  return res.isDefault && !res.label.includes("默认") ? `${res.label} (默认)` : res.label;
}

function formatByteCount(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function computeTextStats(text: string): { lines: number; chars: number; bytesLabel: string } {
  const lines = text.length === 0 ? 1 : text.split("\n").length;
  const bytes = new TextEncoder().encode(text).length;
  return { lines, chars: text.length, bytesLabel: formatByteCount(bytes) };
}

function lineNumbersHTML(lineCount: number): string {
  const count = Math.max(1, lineCount);
  let out = "";
  for (let idx = 1; idx <= count; idx++) out += `<span>${idx}</span>`;
  return out;
}

function groupFilesByFolder(files: SandboxFileView[]): FolderGroup[] {
  const map = new Map<string, SandboxFileView[]>();
  for (const file of files) {
    const slash = file.key.lastIndexOf("/");
    const dir = slash > 0 ? file.key.slice(0, slash) : "/";
    const list = map.get(dir);
    if (list) list.push(file);
    else map.set(dir, [file]);
  }
  return Array.from(map.entries(), ([dir, items]) => ({ dir, items }));
}

function renderBreadcrumb(key: string): string {
  const parts = key.split("/");
  const fileName = parts.pop() ?? key;
  const dirs = parts.length ? `<span class="sb-crumb-dir">${parts.map((p) => escapeHtml(p)).join(" / ")} /</span>` : "";
  return `${dirs}<span class="sb-crumb-file">${escapeHtml(fileName)}</span>`;
}

const COMMIT_STATUS_META: Record<LayerfsCommitStatus, { label: string; tone: string }> = {
  committed: { label: "实际提交", tone: "ok" },
  unchanged: { label: "无变更", tone: "muted" },
  skipped: { label: "未调用", tone: "dim" },
  failed: { label: "提交失败", tone: "err" },
  unknown: { label: "结果未知", tone: "warn" },
};

const OP_GROUP_LABELS: Record<"read" | "exec" | "mutate", string> = {
  read: "只读 read",
  exec: "命令 exec",
  mutate: "写入/编辑",
};

const fmtMs = (n?: number): string => (typeof n === "number" && Number.isFinite(n) ? `${Math.round(n * 10) / 10} ms` : "—");
const fmtPair = (s?: LayerfsPercentileStats): string => (s ? `P50 ${fmtMs(s.p50)} · P95 ${fmtMs(s.p95)}` : "—");

function formatCliStepsTokens(detail?: LayerfsOpDetailView): string {
  const s = detail?.cliSteps;
  if (!s) return "";
  const parts: string[] = [];
  if (s.dispatchMs !== undefined) parts.push(`dispatch ${fmtMs(s.dispatchMs)}`);
  if (s.byNameMs !== undefined) parts.push(`byName ${fmtMs(s.byNameMs)}`);
  if (s.recordsMs !== undefined) parts.push(`records ${fmtMs(s.recordsMs)}`);
  if (s.hostArgsMs !== undefined) parts.push(`hostArgs ${fmtMs(s.hostArgsMs)}`);
  if (s.storeOpenMs !== undefined) parts.push(`storeOpen ${fmtMs(s.storeOpenMs)}`);
  if (s.commitRpcMs !== undefined) parts.push(`commitRpc(余) ${fmtMs(s.commitRpcMs)}`);
  if (s.closeStoresMs !== undefined) parts.push(`closeStores ${fmtMs(s.closeStoresMs)}`);
  if (s.closeSessionsMs !== undefined) parts.push(`closeSess ${fmtMs(s.closeSessionsMs)}`);
  return parts.join(" · ");
}

function formatOpDetailTokens(detail?: LayerfsOpDetailView): string {
  if (!detail) return "";
  const parts: string[] = [];
  if (detail.startupMs !== undefined) parts.push(`启动 ${fmtMs(detail.startupMs)}`);
  if (detail.helperMs !== undefined) parts.push(`助手 ${fmtMs(detail.helperMs)}`);
  if (detail.ipcMs !== undefined) parts.push(`IPC ${fmtMs(detail.ipcMs)}`);
  if (detail.cliMs !== undefined) parts.push(`CLI ${fmtMs(detail.cliMs)}`);
  const stepStr = formatCliStepsTokens(detail);
  if (stepStr) parts.push(`[${stepStr}]`);
  if (detail.daemonMs !== undefined) parts.push(`daemon ${fmtMs(detail.daemonMs)}`);
  if (detail.commandMs !== undefined) parts.push(`命令 ${fmtMs(detail.commandMs)}`);
  if (detail.resolveMs !== undefined) parts.push(`解析 ${fmtMs(detail.resolveMs)}`);
  if (detail.ioMs !== undefined) parts.push(`FUSE I/O ${fmtMs(detail.ioMs)}`);
  return parts.join(" · ");
}

function renderColdStartBlock(cold: LayerfsColdStartView | null, title = "最近冷启动"): string {
  if (!cold) return `<div class="sb-diag-col"><div class="sb-diag-sub">最近冷启动</div><div class="muted mono">暂无冷启动记录</div></div>`;
  const meta = COMMIT_STATUS_META[cold.commitStatus] ?? COMMIT_STATUS_META.unknown;
  const phases = (["reset", "credentials", "mount", "execute", "commit"] as const)
    .filter((k) => cold.phases[k] !== undefined)
    .map((k) => `${k} ${fmtMs(cold.phases[k])}`)
    .join(" · ");
  const execTokens = formatOpDetailTokens(cold.executeDetail);
  const commitTokens = formatOpDetailTokens(cold.commitDetail);
  const mountTokens = [
    ...(cold.mountLockWaitMs !== undefined ? [`等锁 ${fmtMs(cold.mountLockWaitMs)}`] : []),
    ...(cold.mountLockHoldMs !== undefined ? [`持锁 ${fmtMs(cold.mountLockHoldMs)}`] : []),
    ...(cold.helper ? [`助手 ${fmtMs(cold.helper.ms)}`] : []),
    ...(cold.helper?.startupMs !== undefined ? [`启动 ${fmtMs(cold.helper.startupMs)}`] : []),
    ...(cold.helper?.ipcMs !== undefined ? [`IPC ${fmtMs(cold.helper.ipcMs)}`] : []),
    ...(cold.helper?.steps ?? []).map(step => `${step.name} ${fmtMs(step.ms)}`),
  ].join(" · ");
  const setup = cold.setupFailure;
  const failure = setup
    ? `<div class="sb-diag-err mono">挂载失败：${escapeHtml(setup.failedStep)}${setup.subStep ? ` · 子步骤 ${escapeHtml(setup.subStep)}` : ""}（上一步 ${escapeHtml(setup.lastCompletedStep)} · ${escapeHtml(setup.errorClass)}${setup.cliCode ? ` · ${escapeHtml(setup.cliCode)}` : ""}）</div>`
    : cold.commitFailure
      ? `<div class="sb-diag-err mono">提交异常：${escapeHtml(cold.commitFailure.stage)}（${escapeHtml(cold.commitFailure.errorClass)}${cold.commitFailure.cliCode ? ` · ${escapeHtml(cold.commitFailure.cliCode)}` : ""}${cold.commitFailure.oomKilled ? " · OOM" : ""}）</div>`
      : cold.failedAt
        ? `<div class="sb-diag-err mono">失败阶段：${escapeHtml(cold.failedAt)}</div>`
        : "";
  return `
    <div class="sb-diag-col">
      <div class="sb-diag-sub">
        <span>${escapeHtml(title)}</span>
        <span class="sb-diag-badge is-${meta.tone}">${escapeHtml(meta.label)}</span>
        <span class="mono muted">${escapeHtml(cold.operation)} · ${escapeHtml(fmtMs(cold.totalMs))}</span>
      </div>
      ${phases ? `<div class="sb-diag-line mono">阶段：${escapeHtml(phases)}</div>` : ""}
      ${mountTokens ? `<div class="sb-diag-line mono muted">挂载拆分：${escapeHtml(mountTokens)}</div>` : ""}
      ${execTokens ? `<div class="sb-diag-line mono muted">执行拆分：${escapeHtml(execTokens)}</div>` : ""}
      ${commitTokens ? `<div class="sb-diag-line mono muted">提交拆分：${escapeHtml(commitTokens)}</div>` : ""}
      ${failure}
    </div>`;
}

function renderWarmGroupRow(label: string, group: LayerfsWarmGroupView): string {
  const b = group.breakdown;
  const split = [
    b.startupMs ? `启动 P50 ${fmtMs(b.startupMs.p50)}` : "",
    b.cliMs ? `CLI P50 ${fmtMs(b.cliMs.p50)}` : "",
    b.byNameMs ? `byName ${fmtMs(b.byNameMs.p50)}` : "",
    b.storeOpenMs ? `open ${fmtMs(b.storeOpenMs.p50)}` : "",
    b.commitRpcMs ? `rpc(余) ${fmtMs(b.commitRpcMs.p50)}` : "",
    b.closeSessionsMs ? `close ${fmtMs(b.closeSessionsMs.p50)}` : "",
    b.daemonMs ? `daemon P50 ${fmtMs(b.daemonMs.p50)}` : "",
    b.ioMs ? `I/O P50 ${fmtMs(b.ioMs.p50)}` : "",
    b.cgroupMemKb ? `mem ${Math.round(b.cgroupMemKb.p50 / 1024)} MiB` : "",
    b.daemonRssKb ? `daemonRSS ${Math.round(b.daemonRssKb.p50 / 1024)} MiB` : "",
  ].filter(Boolean).join(" · ");
  return `
    <div class="sb-diag-row mono">
      <span class="sb-diag-row-k">${escapeHtml(label)} (${group.count})</span>
      <span class="sb-diag-row-v">${escapeHtml(fmtPair(group.totalMs))}${group.commitMs ? ` · 提交 ${escapeHtml(fmtPair(group.commitMs))}` : ""}${split ? ` · ${escapeHtml(split)}` : ""}</span>
    </div>`;
}

function renderWarmBlock(warm: LayerfsWarmSummaryView | null): string {
  if (!warm) return "";
  const opRows = (["read", "exec", "mutate"] as const)
    .filter((k) => Boolean(warm.byOperation[k]))
    .map((k) => renderWarmGroupRow(OP_GROUP_LABELS[k], warm.byOperation[k]!))
    .join("");
  const statusRows = (["committed", "unchanged", "skipped", "failed", "unknown"] as const)
    .filter((k) => Boolean(warm.byCommitStatus[k]))
    .map((k) => renderWarmGroupRow(COMMIT_STATUS_META[k].label, warm.byCommitStatus[k]!))
    .join("");
  const overhead = warm.samplingOverheadMs ? `采样开销 ${fmtPair(warm.samplingOverheadMs)}` : "";
  const modeNote = warm.commitModes
    ? `内联 ${warm.commitModes.inline ?? 0} / 独立 ${warm.commitModes.separate ?? 0} / 跳过 ${warm.commitModes.skipped ?? 0}`
    : "";
  return `
    <div class="sb-diag-col">
      <div class="sb-diag-sub">
        <span>热调用聚合</span>
        <span class="mono muted">${warm.totalOps} 次（窗口 ${warm.windowSize} · 冷启动 ${warm.coldStarts}）</span>
        ${overhead ? `<span class="mono muted">· ${escapeHtml(overhead)}</span>` : ""}
        ${modeNote ? `<span class="mono muted">· ${escapeHtml(modeNote)}</span>` : ""}
      </div>
      ${opRows || `<div class="muted mono">暂无热调用样本</div>`}
      ${statusRows ? `<div class="sb-diag-split-rows">${statusRows}</div>` : ""}
    </div>`;
}

function formatResourceLine(res: import("../types").SandboxResourceSnapshotView | null, stats: import("../types").SandboxDaemonStatsView | null): string {
  const parts: string[] = [];
  if (res?.cgroupMemoryBytes !== undefined) {
    const cur = formatByteCount(res.cgroupMemoryBytes);
    const peak = res.cgroupMemoryPeakBytes !== undefined ? ` / 峰值 ${formatByteCount(res.cgroupMemoryPeakBytes)}` : "";
    const lim = res.cgroupMemoryLimitBytes !== undefined ? ` / 上限 ${formatByteCount(res.cgroupMemoryLimitBytes)}` : "";
    parts.push(`cgroup 内存 ${cur}${peak}${lim}`);
  }
  if (res?.cgroupCpuUsageMs !== undefined) {
    const th = res.cgroupNrThrottled ? ` · 限流 ${res.cgroupNrThrottled} 次 (${fmtMs(res.cgroupThrottledMs)})` : "";
    parts.push(`cgroup CPU ${fmtMs(res.cgroupCpuUsageMs)}${th}`);
  }
  if (res?.cgroupPidsCurrent !== undefined) parts.push(`进程数 ${res.cgroupPidsCurrent}`);
  if (res?.daemonPid !== undefined) {
    const rss = res.daemonRssKb !== undefined ? ` RSS ${formatByteCount(res.daemonRssKb * 1024)}` : "";
    const hwm = res.daemonHwmKb !== undefined ? ` (HWM ${formatByteCount(res.daemonHwmKb * 1024)})` : "";
    const thr = res.daemonThreads !== undefined ? ` ${res.daemonThreads}t` : "";
    parts.push(`daemon #${res.daemonPid}${rss}${hwm}${thr}`);
  }
  if (stats) {
    const slots = stats.poolRunning !== undefined || stats.poolVacant !== undefined
      ? `槽位 run ${stats.poolRunning ?? 0}/vac ${stats.poolVacant ?? 0}`
      : "";
    if (slots) parts.push(slots);
    if (stats.overlayBytes !== undefined) parts.push(`overlay ${formatByteCount(stats.overlayBytes)}`);
  }
  return parts.join(" · ");
}

function renderWorkspaceDiagnosticsHTML(
  storageMode: "scratch" | "layerfs",
  cold: LayerfsColdStartView | null,
  lastColdStartFailure: LayerfsColdStartView | null,
  warm: LayerfsWarmSummaryView | null,
  subMounts: readonly { mountKey: string; mountPath: string; branch: string; readOnly: boolean }[] = [],
  instanceInfo: import("../types").WorkspaceInstanceView | null = null,
  resourceSnapshot: import("../types").SandboxResourceSnapshotView | null = null,
  daemonStats: import("../types").SandboxDaemonStatsView | null = null,
): string {
  const res = resourceSnapshot ?? warm?.lastResources ?? null;
  if (!cold && !lastColdStartFailure && !warm && !subMounts.length && !res && !daemonStats && !instanceInfo?.restartRequired) return "";
  const showFailure = lastColdStartFailure && JSON.stringify(lastColdStartFailure) !== JSON.stringify(cold);
  const counts: Record<LayerfsCommitStatus, number> = { committed: 0, unchanged: 0, skipped: 0, failed: 0, unknown: 0 };
  if (warm) {
    for (const key of Object.keys(counts) as LayerfsCommitStatus[]) {
      counts[key] = (warm.commitCounts[key] ?? 0) + (warm.coldCommitCounts[key] ?? 0);
    }
  } else if (cold) {
    counts[cold.commitStatus] = 1;
  }
  const pills = (Object.keys(counts) as LayerfsCommitStatus[])
    .map((k) => {
      const m = COMMIT_STATUS_META[k];
      return `<span class="sb-diag-badge is-${m.tone}">${escapeHtml(m.label)} ${counts[k]}</span>`;
    })
    .join("");
  const subMountPills = subMounts
    .map((m) => `<span class="hw-sub-pill mono" title="${escapeHtml(m.mountPath)}">${escapeHtml(m.branch)}${m.readOnly ? " (ro)" : ""}</span>`)
    .join("");
  const instanceBadges = instanceInfo
    ? [
        `<span class="hw-sub-pill mono">规格 ${escapeHtml(instanceInfo.active ?? instanceInfo.configured)}${instanceInfo.active ? " (运行中)" : " (目标)"}</span>`,
        ...(storageMode === "layerfs" ? [`<span class="hw-sub-pill mono">${instanceInfo.inlineCommit ? "内联 exec+commit" : "双调用 exec+commit"}</span>`] : []),
        ...(instanceInfo.restartRequired ? [`<span class="sb-diag-badge is-warn">配置 ${escapeHtml(instanceInfo.configured)} 将于下次冷启动生效</span>`] : []),
      ].join("")
    : "";
  const resLine = formatResourceLine(res, daemonStats);
  const title = storageMode === "layerfs" ? "LayerFS 提交与分段计时" : "工作区执行与分段计时 (/scratch)";
  return `
    <section class="fs-card sb-layerfs-diag m-stagger" style="--row-i:1">
      <div class="sb-diag-head">
        <span class="sb-diag-title">${escapeHtml(title)}</span>
        <div class="sb-diag-pills">${instanceBadges}${pills}</div>
      </div>
      ${resLine ? `<div class="sb-diag-line mono muted">容器资源：${escapeHtml(resLine)}</div>` : ""}
      ${subMountPills ? `<div class="sb-diag-line mono">活跃子分支挂载 (${subMounts.length})：${subMountPills}</div>` : ""}
      ${cold || warm ? `<div class="sb-diag-grid">${renderColdStartBlock(cold)}${renderWarmBlock(warm)}</div>` : ""}
      ${showFailure ? renderColdStartBlock(lastColdStartFailure, "最近冷启动失败") : ""}
    </section>`;
}

export function renderSandbox(el: HTMLElement, state: D7State, ctx: ModCtx): void {
  const sb = state.sandbox;
  const activeWs = sb.resources.find((r) => r.id === sb.activeId) || sb.resources[0]!;
  const wsAllFiles = sb.files.filter((f) => f.ws === activeWs.id);
  const homeCount = wsAllFiles.filter((f) => f.key.startsWith("home/")).length;
  const otherCount = wsAllFiles.length - homeCount;
  const wsFiles = wsAllFiles.filter((f) => {
    if (sb.scope === "home" && !f.key.startsWith("home/")) return false;
    if (sb.scope === "other" && f.key.startsWith("home/")) return false;
    if (sb.query && !f.key.toLowerCase().includes(sb.query.toLowerCase())) return false;
    return true;
  });
  const activeFile = wsFiles.find((f) => f.key === sb.selectedKey) || wsFiles[0] || null;
  if (activeFile && sb.selectedKey !== activeFile.key) {
    sb.selectedKey = activeFile.key;
    sb.editing = false;
  }
  if (!activeFile || activeFile.key !== renamingKey) renamingKey = null;

  const activeRunning = activeWs.status === "运行中";
  const storageMode = sb.activeStorage || activeWs.storage;
  const isBorrowedLayerfs = Boolean(sb.layerfsBorrowed || activeWs.parentSandboxId || activeWs.branch);
  const canResetLayerfs = storageMode === "layerfs" && !isBorrowedLayerfs;
  const storageRoot = storageMode === "layerfs" ? "r2://layerfs" : "/scratch";
  const curDirPath = activeFile
    ? (activeFile.key.includes("/") ? activeFile.key.slice(0, activeFile.key.lastIndexOf("/")) : "/")
    : sb.scope === "home"
      ? "home"
      : "/";

  const lc = sb.lifecycle;
  const lcPhaseText = !lc ? "" : lc.phase === "running_keepalive" ? "保温中" : lc.phase === "running_prewarmed" ? "已预热" : lc.phase === "running_base" ? "基线 3m" : lc.phase === "unavailable" ? "不可用" : "已停止";
  const lcBadgeHTML = lc
    ? `<span class="hw-sub-pill sb-lifecycle-pill" title="冷启 ${lc.coldStartCount}/${lc.workspaceOpCount} · 保温命中 ${lc.keepaliveHitCount} (+${lc.keepaliveExtraSec}s) · 预热 命中 ${lc.prewarmHits}/浪费 ${lc.prewarmWasted}/失败 ${lc.prewarmFailures} (+${lc.prewarmExtraSec}s) · 首条 P50 ${lc.firstOpP50Ms ?? "—"}ms / P95 ${lc.firstOpP95Ms ?? "—"}ms">${escapeHtml(lcPhaseText)} · 冷启 ${Math.round(lc.coldStartRatio * 100)}% · P50 ${lc.firstOpP50Ms ?? "—"}ms · +${lc.extraContainerSeconds}s</span>`
    : "";
  const sbHeadRight = `
    ${lcBadgeHTML}
    <span class="hw-sub-pill sb-head-status">
      <span class="${activeRunning ? "hw-pulse-dot" : "p-pip muted"}"></span>
      <span>${escapeHtml(activeWs.status)}</span>
      ${
        storageMode === "layerfs"
          ? `<span class="muted">· ${sb.layerfsObjects} 对象 (${formatByteCount(sb.layerfsBytes)})</span>`
          : sb.scratchHasBackup
            ? `<span class="muted">· 快照 ${escapeHtml(sb.scratchUpdatedAt)}</span>`
            : ""
      }
    </span>
    <button type="button" class="px-btn sm ${sb.confirmAction === "stop" ? "danger" : ""}" id="sb-stop">${sb.confirmAction === "stop" ? "确认停止" : "停止"}</button>
    ${
      storageMode === "layerfs"
        ? `<button type="button" class="px-btn sm ${sb.confirmAction === "gc" ? "danger" : ""}" id="sb-gc">${sb.confirmAction === "gc" ? "确认 GC" : "GC"}</button>${canResetLayerfs ? `<button type="button" class="px-btn sm danger" id="sb-reset-layerfs">重置 LayerFS 存储</button>` : ""}`
        : `<button type="button" class="px-btn sm ${sb.confirmAction === "clear" ? "danger" : ""}" id="sb-clear">${sb.confirmAction === "clear" ? "确认清理" : "清空"}</button>`
    }`;

  const poolSwitcherHTML = sb.resources
    .map((r) => {
      const isAct = r.id === activeWs.id;
      const running = r.status === "运行中";
      const canDel = !r.isDefault && r.runningSubagents === 0 && (r.activeBranches ?? 0) === 0;
      const modeTag = r.storage === "layerfs"
        ? (r.branch ? `r2://·${r.branch}${r.readOnly ? "(ro)" : ""}` : "r2://")
        : "/scratch";
      return `
        <span class="sb-pool-item">
          <button type="button" class="px-seg-btn sb-pool-btn ${isAct ? "is-on" : ""}" data-ws="${escapeHtml(r.id)}" title="${escapeHtml(`${formatPoolLabel(r)} · ${modeTag}`)}">
            <span class="${running ? "hw-pulse-dot" : "p-pip muted"}"></span>
            <span>${escapeHtml(formatPoolLabel(r))}</span>
            <span class="sb-pool-mode">${modeTag}</span>
          </button>
          ${canDel ? `<button type="button" class="sb-pool-del" data-ws-del="${escapeHtml(r.id)}" aria-label="删除隔离池" title="删除隔离池">×</button>` : ""}
        </span>`;
    })
    .join("");

  const folderGroups = groupFilesByFolder(wsFiles);
  const treeHTML = folderGroups.length
    ? folderGroups
        .map(
          (grp) => `
          <div class="sb-folder-group">
            <div class="sb-folder-head">
              <span class="sb-folder-left">
                <span class="sb-folder-badge">DIR</span>
                <span class="sb-folder-name" title="${escapeHtml(grp.dir)}">${escapeHtml(grp.dir)}</span>
              </span>
              <span class="sb-folder-cnt">${grp.items.length}</span>
            </div>
            <div class="sb-folder-items">
              ${grp.items
                .map((f) => {
                  const extMeta = getExtMeta(f);
                  const slash = f.key.lastIndexOf("/");
                  const fileName = slash >= 0 ? f.key.slice(slash + 1) : f.key;
                  const isSel = activeFile?.key === f.key;
                  return `
                    <button type="button" class="m-tree-item sb-file-row ${isSel ? "is-on" : ""}" data-sb-file="${escapeHtml(f.key)}" title="${escapeHtml(f.key)}">
                      <span class="sb-file-main">
                        <span class="sb-ext-badge is-${extMeta.tone}">${escapeHtml(extMeta.badge)}</span>
                        <span class="sb-file-name">${escapeHtml(fileName)}</span>
                      </span>
                      <span class="sb-file-size">${escapeHtml(f.size)}</span>
                    </button>`;
                })
                .join("")}
            </div>
          </div>`,
        )
        .join("")
    : `<div class="sb-tree-empty muted">暂无匹配文件</div>`;

  const scopeItems = [
    ["all", `全部 ${wsAllFiles.length}`],
    ["home", `home/ ${homeCount}`],
    ["other", `其他 ${otherCount}`],
  ] as const;

  let editorPaneHTML = "";
  if (activeFile) {
    const extMeta = getExtMeta(activeFile);
    const editorVal = sb.editing ? sb.draftText : activeFile.content;
    const stats = computeTextStats(editorVal);
    const hasSafeBlob = Boolean(activeFile.blobUrl && activeFile.blobUrl.startsWith("blob:"));
    const isRenaming = renamingKey === activeFile.key;

    let canvasBody = "";
    if (activeFile.kind === "image") {
      canvasBody = `
        <div class="sb-img-preview" id="sb-drop-canvas">
          ${
            hasSafeBlob
              ? `<div class="sb-img-frame"><img src="${escapeHtml(activeFile.blobUrl)}" alt="${escapeHtml(activeFile.key)}"></div>
                 <div class="sb-img-preview-meta">
                   <span data-sb-img-dim>${escapeHtml(extMeta.badge)}</span>
                   <span>·</span>
                   <span>${escapeHtml(activeFile.size)}</span>
                   ${activeFile.uploadedAt ? `<span>·</span><span>${escapeHtml(activeFile.uploadedAt)}</span>` : ""}
                 </div>`
              : `<span class="muted mono" style="font-size:12px">正在从 Worker 拉取图像…</span>`
          }
        </div>`;
    } else if (activeFile.kind === "binary") {
      canvasBody = `
        <div class="sb-binary-wrap" id="sb-drop-canvas">
          ${emptyPlateHTML("BINARY_OBJECT", activeFile.key, `${activeFile.size} (${activeFile.bytes} B) · ${extMeta.mime}`)}
        </div>`;
    } else {
      canvasBody = `
        <div class="sb-code-wrap" id="sb-drop-canvas">
          <div class="sb-gutter" aria-hidden="true">${lineNumbersHTML(stats.lines)}</div>
          <textarea class="sb-code-area" id="sb-editor" spellcheck="false">${escapeHtml(editorVal)}</textarea>
        </div>
        <div class="sb-editor-foot">
          <span class="mono" data-sb-stat>${stats.lines} 行 · ${stats.chars} 字符 · ${stats.bytesLabel}</span>
          <span class="mono ${sb.editing ? "sb-dirty-flag" : "muted"}">${sb.editing ? "未保存修改" : "已同步"}</span>
        </div>`;
    }

    editorPaneHTML = `
      <div class="sb-editor-head">
        <div class="sb-editor-info">
          ${
            isRenaming
              ? `<form class="sb-rename-form" id="sb-rename-form">
                   <input type="text" class="px-input sb-rename-input" id="sb-rename-input" value="${escapeHtml(activeFile.key)}" spellcheck="false">
                   <button type="submit" class="px-btn sm accent">确认</button>
                   <button type="button" class="px-btn sm" id="sb-rename-cancel">取消</button>
                 </form>`
              : `<div class="sb-breadcrumb" title="${escapeHtml(activeFile.key)}">${renderBreadcrumb(activeFile.key)}</div>`
          }
          <div class="sb-file-meta-bar">
            <span class="sb-ext-badge is-${extMeta.tone}">${escapeHtml(extMeta.badge)}</span>
            <span class="hw-sub-pill">${escapeHtml(activeFile.size)}</span>
            <span class="hw-sub-pill">${escapeHtml(activeFile.uploadedAt || "—")}</span>
            <span class="hw-sub-pill">${escapeHtml(extMeta.mime)}</span>
          </div>
        </div>
        <div class="m-row-right sb-editor-actions">
          ${activeFile.kind === "text" ? `<button type="button" class="px-btn sm accent" id="sb-save-file">保存</button>` : ""}
          ${activeFile.kind === "text" && !isRenaming ? `<button type="button" class="px-btn sm" id="sb-rename-file">重命名</button>` : ""}
          <button type="button" class="px-btn sm" id="sb-dl-file">下载</button>
          <button type="button" class="px-btn sm danger" id="sb-del-file">删除</button>
        </div>
      </div>
      ${canvasBody}`;
  } else {
    const isFiltered = Boolean(sb.query) || sb.scope !== "all";
    editorPaneHTML = `
      <div class="sb-empty-canvas" id="sb-drop-canvas">
        ${emptyPlateHTML(
          isFiltered ? "FILTER_EMPTY" : "WORKSPACE_EMPTY",
          isFiltered ? "当前筛选无匹配文件" : "工作区目录为空",
          isFiltered ? "清空过滤词或切换路径范围" : "点击顶部「新建」/「上传」，或拖入文件至此",
        )}
      </div>`;
  }

  setHtml(
    el,
    `
    ${stageHeaderHTML("sandbox", state, sbHeadRight)}
    <section class="sb-topbar m-stagger" style="--row-i:1">
      <div class="sb-topbar-left">
        <div class="px-seg sb-pool-seg">
          ${poolSwitcherHTML}
          <button type="button" class="px-seg-btn sb-pool-add" id="sb-new-pool" ${sb.resources.length >= sb.capacity ? "disabled" : ""}>+ 新建池</button>
          ${sb.layerfsConfigured ? `<button type="button" class="px-seg-btn sb-pool-add" id="sb-new-layerfs" ${sb.resources.length >= sb.capacity ? "disabled" : ""}>+ LayerFS 池</button>` : ""}
        </div>
        <div class="px-seg sb-mode-seg">
          <button type="button" class="px-seg-btn ${storageMode === "scratch" ? "is-on" : ""}" data-sb-mode="scratch">/scratch</button>
          <button type="button" class="px-seg-btn ${storageMode === "layerfs" ? "is-on" : ""}" data-sb-mode="layerfs">r2:// LayerFS</button>
        </div>
        <div class="sb-path-pill" title="${escapeHtml(`${storageRoot}/${activeWs.id}/${curDirPath}`)}">
          <span class="sb-path-root">${escapeHtml(storageRoot)}</span>
          <span class="sb-path-sep">/</span>
          <span class="sb-path-cur">${escapeHtml(curDirPath === "/" ? "" : curDirPath)}</span>
          <span class="sb-path-count">${wsFiles.length} / ${wsAllFiles.length} 项 · ${escapeHtml(sb.sizeLabel)}</span>
        </div>
      </div>
      <div class="sb-topbar-actions">
        <input type="file" id="sb-file-input" hidden>
        <button type="button" class="px-btn sm" id="sb-new-file">+ 新建</button>
        <button type="button" class="px-btn sm accent" id="sb-upload">上传</button>
        <button type="button" class="px-btn sm" id="sb-refresh">刷新</button>
      </div>
    </section>
    ${
      canResetLayerfs && sb.confirmAction === "reset_layerfs"
        ? `<section class="fs-card sb-reset-confirm m-stagger" style="--row-i:1" role="alertdialog" aria-labelledby="sb-reset-confirm-title">
             <div class="sb-reset-confirm-body">
               <div class="sb-reset-confirm-title" id="sb-reset-confirm-title">确认重置 LayerFS 存储？</div>
               <div class="sb-reset-confirm-desc">此操作会清空当前工作区 LayerFS 提交历史并切换到全新存储对象，但保留 <code>r2://</code> 持久文件。如需保留工作区文件，请先保存至 <code>r2://</code> 或下载到本地。</div>
             </div>
             <div class="m-row-right sb-reset-confirm-actions">
               <button type="button" class="px-btn sm" id="sb-reset-layerfs-cancel">取消</button>
               <button type="button" class="px-btn sm danger" id="sb-reset-layerfs-confirm">确认重置 LayerFS</button>
             </div>
           </section>`
        : ""
    }
    ${renderWorkspaceDiagnosticsHTML(
      storageMode,
      storageMode === "layerfs" ? sb.layerfsLastColdStart : sb.scratchLastColdStart,
      storageMode === "layerfs" ? sb.layerfsLastColdStartFailure : sb.scratchLastColdStartFailure,
      storageMode === "layerfs" ? sb.layerfsWarm : sb.scratchWarm,
      storageMode === "layerfs" ? sb.subMounts : [],
      sb.instanceInfo,
      sb.resourceSnapshot,
      sb.daemonStats,
    )}
    <div class="fs-canvas is-fill m-stagger" style="--row-i:2">
      <div class="fs-split is-fill sb-split">
        <aside class="fs-card sb-tree-pane">
          <div class="sb-tree-controls">
            <input type="search" class="px-input" id="sb-q" value="${escapeHtml(sb.query)}" placeholder="搜索文件或目录…">
            <div class="px-seg sb-scope-seg">
              ${scopeItems
                .map(([k, lbl]) => `<button type="button" class="px-seg-btn ${sb.scope === k ? "is-on" : ""}" data-sb-sc="${k}">${escapeHtml(lbl)}</button>`)
                .join("")}
            </div>
          </div>
          <div class="sb-tree-scroll" data-scroll-key="sb-files">
            ${treeHTML}
          </div>
          <button type="button" class="sb-dropzone" id="sb-dropzone">
            <span class="sb-dropzone-title">拖入或点击上传文件</span>
            <span class="sb-dropzone-sub">写入 home/uploads/</span>
          </button>
        </aside>
        <section class="fs-card sb-editor-pane">
          ${editorPaneHTML}
        </section>
      </div>
    </div>
    ${stageJouleFootHTML("sandbox", [{ label: "查占用", prompt: "检查 r2 与 scratch", reply: `${wsAllFiles.length} 文件 · ${activeWs.size} (${activeWs.storage})` }], ctx.replies)}`,
  );

  el.querySelectorAll<HTMLElement>("[data-ws-del]").forEach((delEl) =>
    delEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const targetId = delEl.dataset.wsDel;
      if (targetId) void ctx.sync.deleteSandboxResource(targetId);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-ws]").forEach((poolEl) =>
    poolEl.addEventListener("click", () => {
      const targetId = poolEl.dataset.ws;
      if (!targetId) return;
      sb.selectedKey = null;
      sb.editing = false;
      sb.confirmAction = null;
      renamingKey = null;
      void ctx.sync.loadWorkspace(targetId);
    }),
  );
  el.querySelector("#sb-new-pool")?.addEventListener("click", () => {
    void ctx.sync.createSandboxResource(`沙箱-${sb.resources.length + 1}`, "scratch");
  });
  el.querySelector("#sb-new-layerfs")?.addEventListener("click", () => {
    void ctx.sync.createSandboxResource(`LayerFS-${sb.resources.length + 1}`, "layerfs");
  });
  el.querySelectorAll<HTMLElement>("[data-sb-mode]").forEach((modeEl) =>
    modeEl.addEventListener("click", () => {
      const mode = modeEl.dataset.sbMode;
      if (mode === "scratch" || mode === "layerfs") void ctx.sync.changeSandboxStorage(mode);
    }),
  );
  el.querySelectorAll<HTMLElement>("[data-sb-sc]").forEach((scEl) =>
    scEl.addEventListener("click", () => {
      const nextScope = scEl.dataset.sbSc;
      if (nextScope === "all" || nextScope === "home" || nextScope === "other") {
        sb.scope = nextScope;
        ctx.refresh();
      }
    }),
  );
  el.querySelector<HTMLInputElement>("#sb-q")?.addEventListener("input", (e) => {
    sb.query = (e.target as HTMLInputElement).value;
    ctx.refresh();
  });
  el.querySelectorAll<HTMLElement>("[data-sb-file]").forEach((rowEl) =>
    rowEl.addEventListener("click", () => {
      const key = rowEl.dataset.sbFile;
      if (key) {
        renamingKey = null;
        void ctx.sync.loadWorkspaceFile(key);
      }
    }),
  );

  const editorEl = el.querySelector<HTMLTextAreaElement>("#sb-editor");
  const gutterEl = el.querySelector<HTMLElement>(".sb-gutter");
  const statEl = el.querySelector<HTMLElement>("[data-sb-stat]");
  const dirtyEl = el.querySelector<HTMLElement>(".sb-editor-foot > :last-child");
  let lastLineCount = editorEl ? (editorEl.value.length === 0 ? 1 : editorEl.value.split("\n").length) : 0;

  editorEl?.addEventListener("scroll", () => {
    if (gutterEl) gutterEl.scrollTop = editorEl.scrollTop;
  });
  editorEl?.addEventListener("input", (e) => {
    const val = (e.target as HTMLTextAreaElement).value;
    sb.editing = true;
    sb.draftText = val;
    const stats = computeTextStats(val);
    if (gutterEl && stats.lines !== lastLineCount) {
      lastLineCount = stats.lines;
      setHtml(gutterEl, lineNumbersHTML(stats.lines));
    }
    if (statEl) statEl.textContent = `${stats.lines} 行 · ${stats.chars} 字符 · ${stats.bytesLabel}`;
    if (dirtyEl) {
      dirtyEl.textContent = "未保存修改";
      dirtyEl.className = "mono sb-dirty-flag";
    }
  });

  el.querySelector("#sb-save-file")?.addEventListener("click", (e) => {
    if (!activeFile) return;
    ctx.burst(e.currentTarget as Element);
    const val = editorEl?.value ?? "";
    void ctx.sync.saveWorkspaceFile(activeFile.key, val);
  });
  el.querySelector("#sb-rename-file")?.addEventListener("click", () => {
    if (!activeFile || activeFile.kind !== "text") return;
    renamingKey = activeFile.key;
    ctx.refresh();
    el.querySelector<HTMLInputElement>("#sb-rename-input")?.select?.();
  });
  el.querySelector("#sb-rename-cancel")?.addEventListener("click", () => {
    renamingKey = null;
    ctx.refresh();
  });
  el.querySelector("#sb-rename-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!activeFile) return;
    const renameEl = el.querySelector<HTMLInputElement>("#sb-rename-input");
    const nextKey = renameEl?.value.trim().replace(/^\/+/, "") ?? "";
    renamingKey = null;
    if (!nextKey || nextKey === activeFile.key) {
      ctx.refresh();
      return;
    }
    const content = sb.editing ? sb.draftText : activeFile.content;
    const oldKey = activeFile.key;
    void (async () => {
      const saved = await ctx.sync.saveWorkspaceFile(nextKey, content);
      if (saved) await ctx.sync.deleteWorkspaceFile(oldKey);
    })();
  });
  el.querySelector("#sb-dl-file")?.addEventListener("click", () => {
    if (activeFile) void ctx.sync.downloadWorkspaceFile(activeFile.key);
  });
  el.querySelector("#sb-del-file")?.addEventListener("click", () => {
    if (activeFile) void ctx.sync.deleteWorkspaceFile(activeFile.key);
  });
  el.querySelector("#sb-new-file")?.addEventListener("click", () => {
    const key = `home/notes/note-${Date.now().toString().slice(-3)}.md`;
    void ctx.sync.saveWorkspaceFile(key, "# Note\n");
  });
  el.querySelector("#sb-refresh")?.addEventListener("click", () => {
    void ctx.sync.loadWorkspace(activeWs.id);
  });

  const uploadFileEl = el.querySelector<HTMLInputElement>("#sb-file-input");
  el.querySelector("#sb-upload")?.addEventListener("click", () => uploadFileEl?.click());
  const dropzoneEl = el.querySelector<HTMLElement>("#sb-dropzone");
  dropzoneEl?.addEventListener("click", () => uploadFileEl?.click());
  uploadFileEl?.addEventListener("change", () => {
    const fileObj = uploadFileEl.files?.[0];
    if (!fileObj) return;
    void ctx.sync.uploadWorkspaceFile(`home/uploads/${fileObj.name}`, fileObj, fileObj.type || "application/octet-stream");
  });

  const bindDropTarget = (targetEl: HTMLElement | null) => {
    if (!targetEl) return;
    targetEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      targetEl.classList.add("is-dragover");
    });
    targetEl.addEventListener("dragleave", () => {
      targetEl.classList.remove("is-dragover");
    });
    targetEl.addEventListener("drop", (e) => {
      e.preventDefault();
      targetEl.classList.remove("is-dragover");
      const fileObj = e.dataTransfer?.files?.[0];
      if (!fileObj) return;
      void ctx.sync.uploadWorkspaceFile(`home/uploads/${fileObj.name}`, fileObj, fileObj.type || "application/octet-stream");
    });
  };
  bindDropTarget(dropzoneEl);
  bindDropTarget(el.querySelector<HTMLElement>("#sb-drop-canvas"));

  el.querySelector("#sb-stop")?.addEventListener("click", () => {
    if (sb.confirmAction !== "stop") {
      sb.confirmAction = "stop";
      ctx.refresh();
      return;
    }
    void ctx.sync.resetSandboxRuntime();
  });
  el.querySelector("#sb-clear")?.addEventListener("click", () => {
    if (sb.confirmAction !== "clear") {
      sb.confirmAction = "clear";
      ctx.refresh();
      return;
    }
    void ctx.sync.clearSandboxScratch();
  });
  el.querySelector("#sb-gc")?.addEventListener("click", () => {
    if (sb.confirmAction !== "gc") {
      sb.confirmAction = "gc";
      ctx.refresh();
      return;
    }
    void ctx.sync.gcSandbox();
  });
  el.querySelector("#sb-reset-layerfs")?.addEventListener("click", () => {
    sb.confirmAction = sb.confirmAction === "reset_layerfs" ? null : "reset_layerfs";
    ctx.refresh();
  });
  el.querySelector("#sb-reset-layerfs-cancel")?.addEventListener("click", () => {
    sb.confirmAction = null;
    ctx.refresh();
  });
  el.querySelector("#sb-reset-layerfs-confirm")?.addEventListener("click", () => {
    void ctx.sync.resetSandboxLayerfs();
  });

  const imgEl = el.querySelector<HTMLImageElement>(".sb-img-preview img");
  const imgDimEl = el.querySelector<HTMLElement>("[data-sb-img-dim]");
  if (imgEl && imgDimEl) {
    const syncImgDims = () => {
      if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
        imgDimEl.textContent = `${imgEl.naturalWidth}×${imgEl.naturalHeight}`;
      }
    };
    if (imgEl.complete) syncImgDims();
    else imgEl.addEventListener("load", syncImgDims, { once: true });
  }
}
