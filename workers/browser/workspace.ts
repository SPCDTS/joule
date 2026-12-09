import { adminDownload, adminFetch, ApiError, api, readApi, readToken, writeToken } from "./api";
import { $, area, btn, el, frm, inp } from "./dom";
import { runtimeHooks } from "./state";
import { G, type WorkspaceObject, type WorkspaceResourceItem, type WorkspaceResourcesResponse, type WorkspaceSummary } from "./types";
import { accessRun, bjTime, bytes, describe } from "./utils";

const TEXT_PREVIEW_LIMIT = 512 * 1024;
const FILE_MAX_BYTES = 10 * 1024 * 1024;

type ScopeFilter = "all" | "home" | "other";

const ws = {
  resources: null as WorkspaceResourcesResponse | null,
  activeSandboxId: undefined as string | undefined,
  summary: null as WorkspaceSummary | null,
  scope: "all" as ScopeFilter,
  query: "",
  selectedKey: null as string | null,
  editing: false,
  loadedText: "",
  isTextFile: false,
  previewUrl: null as string | null,
  viewSeq: 0,
  expandedDirs: new Set<string>(),
  treeSeededFor: null as string | null,
  visibleDirs: [] as string[],
};

function currentResource(): WorkspaceResourceItem | undefined {
  const list = ws.resources?.resources ?? [];
  if (!ws.activeSandboxId) return list.find(r => r.isDefault) ?? list[0];
  return list.find(r => r.id === ws.activeSandboxId) ?? list.find(r => r.isDefault) ?? list[0];
}

function wsUrl(suffix: string, extra?: Record<string, string>): string {
  const res = currentResource();
  const params = new URLSearchParams(extra ?? {});
  if (res && !res.isDefault) params.set("sandboxId", res.id);
  const qs = params.toString();
  return "/admin/threads/owner/workspace" + suffix + (qs ? "?" + qs : "");
}

function wsStatus(msg: string, bad = false) {
  const elState = $("workspace-state");
  elState.textContent = msg;
  elState.style.color = bad ? "var(--bad-fg)" : "var(--ok-fg)";
}

function revokePreviewUrl() {
  if (ws.previewUrl) {
    URL.revokeObjectURL(ws.previewUrl);
    ws.previewUrl = null;
  }
  const img = $("workspace-file-image") as HTMLImageElement;
  img.removeAttribute("src");
}

function confirmDiscardIfDirty(): boolean {
  if (!ws.editing) return true;
  if (area("workspace-file-editor").value === ws.loadedText) return true;
  return confirm("当前文件有未保存的修改，确认放弃并切换？");
}

function setInspectorMode(mode: "empty" | "new" | "detail") {
  $("workspace-empty-view").hidden = mode !== "empty";
  $("workspace-new-view").hidden = mode !== "new";
  $("workspace-detail-view").hidden = mode !== "detail";
}

function normalizeR2Key(raw: string): string {
  return raw.trim().replace(/^r2:\/\//, "").replace(/^\/+/, "");
}

function syncScopeChips() {
  const map: Record<ScopeFilter, string> = { all: "workspace-scope-all", home: "workspace-scope-home", other: "workspace-scope-other" };
  for (const [k, id] of Object.entries(map) as [ScopeFilter, string][]) {
    const active = ws.scope === k;
    const node = btn(id);
    node.classList.toggle("is-active", active);
    node.setAttribute("aria-pressed", String(active));
  }
}

function renderResources() {
  const data = ws.resources;
  const box = $("workspace-switcher");
  box.replaceChildren();
  if (!data) {
    $("workspace-capacity").textContent = "-";
    return;
  }
  $("workspace-capacity").textContent = `${data.resources.length} / ${data.capacity}`;
  const active = currentResource();
  for (const r of data.resources) {
    const isActive = active ? active.id === r.id : r.isDefault;
    const label = r.isDefault ? "主工作区 (owner)" : (r.label || r.id.slice(0, 14));
    const subMeta = r.isDefault ? "默认共享工作区" : r.runningSubagents > 0 ? `运行中子任务 ${r.runningSubagents}` : `创建于 ${bjTime(r.createdAt)}`;
    const card = el("div", { className: "ws-chip" + (isActive ? " is-active" : "") }, [
      el("button", {
        type: "button", className: "ws-chip-main",
        "aria-pressed": String(isActive),
        onclick: () => {
          if (isActive || !confirmDiscardIfDirty()) return;
          ws.activeSandboxId = r.isDefault ? undefined : r.id;
          ws.selectedKey = null;
          ws.editing = false;
          void loadWorkspace();
        },
      }, [
        el("span", { className: "ws-chip-title" }, [
          el("strong", { text: label }),
          r.isDefault ? el("span", { className: "pill ok", text: "默认" }) : null,
          el("span", { className: "pill " + (r.storage === "layerfs" ? "ok" : "neutral"), text: r.storage === "layerfs" ? "持久化 LayerFS" : "暂存 /scratch" }),
          r.runningSubagents > 0 ? el("span", { className: "pill warn", text: `${r.runningSubagents} 任务` }) : null,
        ]),
        el("span", { className: "muted small mono", text: `${r.isDefault ? "owner" : r.id.slice(0, 16)} · ${subMeta}` }),
      ]),
      !r.isDefault ? el("button", {
        type: "button", className: "btn compact danger ws-chip-del", text: "回收",
        disabled: r.runningSubagents > 0,
        title: r.runningSubagents > 0 ? "仍有子任务运行，无法回收" : "删除并清空该隔离沙箱",
        onclick: () => {
          const modeText = r.storage === "layerfs" ? "LayerFS 持久化数据（/workspace）" : "/scratch 临时数据";
          if (!confirm(`确认回收隔离沙箱「${label}」？\n容器、${modeText}与该沙箱内所有 r2:// 对象将被永久清空。`)) return;
          void accessRun(null, async () => {
            await api("DELETE", "/admin/threads/owner/workspace/resources/" + encodeURIComponent(r.id));
            if (ws.activeSandboxId === r.id) ws.activeSandboxId = undefined;
            ws.selectedKey = null;
            ws.editing = false;
            await loadWorkspace();
            wsStatus(`已回收沙箱 ${label}。`);
          });
        },
      }) : null,
    ]);
    box.append(card);
  }
}

function renderSummary() {
  const s = ws.summary, res = currentResource();
  const displayName = !res || res.isDefault ? "主工作区 (owner)" : (res.label || res.id.slice(0, 14));
  $("workspace-current").textContent = displayName;
  $("workspace-current-id").textContent = !res || res.isDefault ? "owner" : res.id;

  const pillNode = $("workspace-container-pill");
  const storagePill = $("workspace-storage-pill");
  const toggleBtn = btn("workspace-storage-toggle");
  const clearBtn = btn("workspace-clear-scratch");
  const gcBtn = btn("workspace-gc-btn");
  if (!s) {
    pillNode.textContent = "-";
    pillNode.className = "pill neutral";
    storagePill.textContent = "-";
    storagePill.className = "pill neutral";
    toggleBtn.disabled = true;
    btn("workspace-stop").disabled = true;
    $("workspace-scratch-label").textContent = "/scratch 临时台";
    $("workspace-scratch-size").textContent = "-";
    $("workspace-scratch-meta").textContent = "-";
    clearBtn.hidden = false;
    clearBtn.disabled = true;
    gcBtn.hidden = true;
    $("workspace-objects-total").textContent = "-";
    $("workspace-objects-meta").textContent = "-";
    return;
  }

  const running = s.container === "running";
  pillNode.textContent = running ? "运行中" : s.container === "stopped" ? "已停止" : "不可用";
  pillNode.className = "pill " + (running ? "ok" : s.container === "stopped" ? "neutral" : "bad");
  btn("workspace-stop").disabled = !running;

  const isLayerfs = (s.storage ?? res?.storage ?? "scratch") === "layerfs";
  storagePill.textContent = isLayerfs ? "持久化 LayerFS" : "暂存 /scratch";
  storagePill.className = "pill " + (isLayerfs ? "ok" : "neutral");
  toggleBtn.disabled = Boolean(res && res.runningSubagents > 0);
  toggleBtn.textContent = isLayerfs ? "切换为暂存 /scratch" : "切换为持久化 LayerFS";

  if (isLayerfs) {
    $("workspace-scratch-label").textContent = "LayerFS 持久化（/workspace）";
    const lfs = s.layerfs;
    $("workspace-scratch-size").textContent = lfs ? `${bytes(lfs.bytes)} / ${bytes(lfs.maxBytes)}` : "持久化已开启";
    $("workspace-scratch-meta").textContent = lfs
      ? `${lfs.objects} 个对象 · 永久保留（无 48h 过期）` + (lfs.configured ? "" : " · 存储服务未配置")
      : "永久保留（无 48h 过期）";
    clearBtn.hidden = true;
    clearBtn.disabled = true;
    gcBtn.hidden = false;
    gcBtn.disabled = !lfs?.configured;
  } else {
    $("workspace-scratch-label").textContent = "/scratch 临时台";
    $("workspace-scratch-size").textContent = s.scratch.hasBackup ? bytes(s.scratch.sizeBytes) : "无备份";
    $("workspace-scratch-meta").textContent = s.scratch.expiresAt ? `过期 ${bjTime(s.scratch.expiresAt)}` : (running ? "容器临时工作台运行中" : "空闲停机后保留 48 小时");
    clearBtn.hidden = false;
    clearBtn.disabled = !s.scratch.hasBackup && !running;
    gcBtn.hidden = true;
  }

  $("workspace-objects-total").textContent = `${s.objects.files.length} 个 · ${bytes(s.objects.totalBytes)}`;
  $("workspace-objects-meta").textContent = s.objects.truncated ? "列表已截断（仅显示前 500 项）" : "跨容器重置长期保留";
}

function filterFiles(files: WorkspaceObject[]): WorkspaceObject[] {
  const q = ws.query.trim().toLowerCase();
  return files.filter(f => {
    if (ws.scope === "home" && !f.key.startsWith("home/")) return false;
    if (ws.scope === "other" && f.key.startsWith("home/")) return false;
    if (q && !f.key.toLowerCase().includes(q)) return false;
    return true;
  });
}

type TreeDir = { name: string; path: string; dirs: Map<string, TreeDir>; files: WorkspaceObject[]; totalFiles: number };

function buildFileTree(files: WorkspaceObject[]): TreeDir {
  const root: TreeDir = { name: "", path: "", dirs: new Map(), files: [], totalFiles: 0 };
  for (const f of files) {
    const parts = f.key.split("/").filter(Boolean);
    const fileName = parts.pop();
    if (!fileName) continue;
    let node = root;
    node.totalFiles += 1;
    let curPath = "";
    for (const seg of parts) {
      curPath = curPath ? `${curPath}/${seg}` : seg;
      let child = node.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: curPath, dirs: new Map(), files: [], totalFiles: 0 };
        node.dirs.set(seg, child);
      }
      child.totalFiles += 1;
      node = child;
    }
    node.files.push(f);
  }
  return root;
}

function collectDirPaths(node: TreeDir, out: string[] = []): string[] {
  for (const d of node.dirs.values()) {
    out.push(d.path);
    collectDirPaths(d, out);
  }
  return out;
}

function sortedDirs(node: TreeDir): TreeDir[] {
  return [...node.dirs.values()].sort((a, b) => {
    if (!node.path) {
      if (a.name === "home" && b.name !== "home") return -1;
      if (b.name === "home" && a.name !== "home") return 1;
    }
    return a.name.localeCompare(b.name);
  });
}

function renderTreeFile(f: WorkspaceObject, label: string): HTMLElement {
  const active = ws.selectedKey === f.key;
  return el("button", {
    type: "button",
    className: "ws-file-row" + (active ? " is-active" : ""),
    title: `r2://${f.key} · ${bytes(f.bytes)} · ${bjTime(f.uploadedAt)}`,
    ...(active ? { "aria-current": "true" } : {}),
    onclick: () => void openFile(f),
  }, [
    el("span", { className: "ws-file-name mono", text: label }),
    el("span", { className: "ws-file-meta muted", text: bytes(f.bytes) }),
  ]);
}

function renderTreeNode(node: TreeDir, forceExpand: boolean): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const dir of sortedDirs(node)) {
    const expanded = forceExpand || ws.expandedDirs.has(dir.path);
    out.push(el("div", { className: "ws-tree-group" }, [
      el("button", {
        type: "button",
        className: "ws-tree-dir",
        "aria-expanded": String(expanded),
        title: `r2://${dir.path}/ (${dir.totalFiles})`,
        onclick: () => {
          if (ws.expandedDirs.has(dir.path)) ws.expandedDirs.delete(dir.path);
          else ws.expandedDirs.add(dir.path);
          renderFileTree();
        },
      }, [
        el("span", { className: "ws-tree-caret", "aria-hidden": "true", text: expanded ? "▾" : "▸" }),
        el("span", { className: "ws-tree-dir-name mono", text: dir.name + "/" }),
        el("span", { className: "ws-tree-count", text: String(dir.totalFiles) }),
      ]),
      el("div", { className: "ws-tree-children", hidden: !expanded }, renderTreeNode(dir, forceExpand)),
    ]));
  }
  const sortedFiles = [...node.files].sort((a, b) => a.key.localeCompare(b.key));
  for (const f of sortedFiles) {
    const idx = f.key.lastIndexOf("/");
    out.push(renderTreeFile(f, idx >= 0 ? f.key.slice(idx + 1) : f.key));
  }
  return out;
}

function expandAncestors(key: string) {
  const parts = key.split("/").filter(Boolean);
  parts.pop();
  let cur = "";
  for (const seg of parts) {
    cur = cur ? `${cur}/${seg}` : seg;
    ws.expandedDirs.add(cur);
  }
}

function renderFileTree() {
  const box = $("workspace-files");
  box.replaceChildren();
  const files = ws.summary?.objects.files ?? [];
  const resKey = currentResource()?.id ?? "owner";
  if (ws.summary && ws.treeSeededFor !== resKey) {
    ws.treeSeededFor = resKey;
    ws.expandedDirs.clear();
    const fullTree = buildFileTree(files);
    if (files.length <= 20) {
      for (const p of collectDirPaths(fullTree)) ws.expandedDirs.add(p);
    } else {
      const homeDir = fullTree.dirs.get("home");
      if (homeDir) {
        ws.expandedDirs.add(homeDir.path);
        if (homeDir.totalFiles <= 25) for (const p of collectDirPaths(homeDir)) ws.expandedDirs.add(p);
      }
    }
  }

  const toggleBtn = btn("workspace-tree-toggle");
  const filtered = filterFiles(files);
  if (!files.length) {
    ws.visibleDirs = [];
    toggleBtn.disabled = true;
    toggleBtn.textContent = "展开全部";
    box.append(el("div", { className: "workspace-empty", text: "当前工作区暂无持久对象（r2://）。点击右上角「新建文件」或「上传文件」开始使用。" }));
    return;
  }
  if (!filtered.length) {
    ws.visibleDirs = [];
    toggleBtn.disabled = true;
    toggleBtn.textContent = "展开全部";
    box.append(el("div", { className: "workspace-empty", text: "没有匹配当前筛选条件的文件。" }));
    return;
  }

  const tree = buildFileTree(filtered);
  const dirs = collectDirPaths(tree);
  ws.visibleDirs = dirs;
  const forceExpand = Boolean(ws.query.trim());
  const allExpanded = dirs.length > 0 && (forceExpand || dirs.every(d => ws.expandedDirs.has(d)));
  toggleBtn.disabled = dirs.length === 0 || forceExpand;
  toggleBtn.textContent = allExpanded ? "收起全部" : "展开全部";
  box.append(...renderTreeNode(tree, forceExpand));
}

async function readErrorBody(res: Response): Promise<unknown> {
  try { return await res.json(); } catch { return { error: "request_failed" }; }
}

async function assertAdminResponse(res: Response, token: string | null): Promise<void> {
  if (res.status === 401) {
    if (readToken() === token) {
      writeToken(null);
      runtimeHooks.showLogin?.("口令无效或已失效，请重新输入");
    }
    throw new ApiError(401, null);
  }
  if (!res.ok) throw new ApiError(res.status, await readErrorBody(res));
}

function showDetailEditMode(edit: boolean) {
  ws.editing = edit;
  $("workspace-file-preview").hidden = edit;
  $("workspace-file-editor").hidden = !edit;
  btn("workspace-file-mode").textContent = edit ? "预览" : "编辑";
  btn("workspace-file-save").hidden = !edit;
  if (edit) {
    area("workspace-file-editor").value = ws.loadedText;
    btn("workspace-file-save").disabled = true;
  }
}

async function openFile(file: WorkspaceObject) {
  if (ws.selectedKey !== file.key && !confirmDiscardIfDirty()) return;
  ws.selectedKey = file.key;
  ws.editing = false;
  ws.isTextFile = false;
  ws.loadedText = "";
  const seq = ++ws.viewSeq;
  revokePreviewUrl();
  renderFileTree();
  setInspectorMode("detail");

  $("workspace-file-path").textContent = "r2://" + file.key;
  $("workspace-file-meta").textContent = `${bytes(file.bytes)} · 更新于 ${bjTime(file.uploadedAt)}`;
  btn("workspace-file-mode").hidden = true;
  btn("workspace-file-save").hidden = true;
  btn("workspace-file-save").disabled = true;
  $("workspace-file-preview").hidden = true;
  $("workspace-file-editor").hidden = true;
  $("workspace-file-image-wrap").hidden = true;
  $("workspace-file-binary").hidden = true;
  $("workspace-file-loading").hidden = false;

  const likelyImage = /\.(png|jpe?g|gif|webp)$/i.test(file.key);
  if (!likelyImage && file.bytes > TEXT_PREVIEW_LIMIT) {
    $("workspace-file-loading").hidden = true;
    $("workspace-file-binary").textContent = `文件较大（${bytes(file.bytes)}），暂不支持在线预览，请点击右上角「下载」查看。`;
    $("workspace-file-binary").hidden = false;
    return;
  }

  try {
    const token = readToken();
    const res = await adminFetch(wsUrl("/file", { key: file.key, inline: "1" }));
    if (seq !== ws.viewSeq) return;
    await assertAdminResponse(res, token);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    $("workspace-file-loading").hidden = true;

    if (ct.startsWith("image/")) {
      const blob = await res.blob();
      if (seq !== ws.viewSeq) return;
      const url = URL.createObjectURL(blob);
      if (seq !== ws.viewSeq) { URL.revokeObjectURL(url); return; }
      ws.previewUrl = url;
      ($("workspace-file-image") as HTMLImageElement).src = url;
      $("workspace-file-image-wrap").hidden = false;
      return;
    }

    if (file.bytes > TEXT_PREVIEW_LIMIT) {
      $("workspace-file-binary").textContent = `文件较大（${bytes(file.bytes)}），暂不支持在线预览，请点击右上角「下载」查看。`;
      $("workspace-file-binary").hidden = false;
      return;
    }

    const buf = new Uint8Array(await res.arrayBuffer());
    if (seq !== ws.viewSeq) return;
    if (buf.includes(0)) {
      $("workspace-file-binary").textContent = `二进制文件（${bytes(buf.byteLength)}），请点击右上角「下载」查看。`;
      $("workspace-file-binary").hidden = false;
      return;
    }

    const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
    ws.isTextFile = true;
    ws.loadedText = text;
    $("workspace-file-preview").textContent = text || "(空文件)";
    $("workspace-file-preview").hidden = false;
    btn("workspace-file-mode").hidden = false;
    btn("workspace-file-mode").textContent = "编辑";
  } catch (error) {
    if (seq !== ws.viewSeq) return;
    $("workspace-file-loading").hidden = true;
    $("workspace-file-binary").textContent = "读取文件内容失败：" + describe(error);
    $("workspace-file-binary").hidden = false;
  }
}

async function putObject(key: string, body: string | File, contentType: string): Promise<void> {
  const token = readToken();
  const res = await adminFetch(wsUrl("/file", { key }), {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body,
  });
  await assertAdminResponse(res, token);
}

async function refreshSummaryOnly() {
  ws.summary = await readApi(G.workspace, "GET", wsUrl(""));
  renderSummary();
  renderFileTree();
}

export async function loadWorkspace(): Promise<void> {
  await accessRun(btn("workspace-refresh"), async () => {
    const resources = await readApi(G.workspaceResources, "GET", "/admin/threads/owner/workspace/resources");
    ws.resources = resources;
    if (ws.activeSandboxId && !resources.resources.some(r => r.id === ws.activeSandboxId)) ws.activeSandboxId = undefined;
    renderResources();

    const summary = await readApi(G.workspace, "GET", wsUrl(""));
    ws.summary = summary;
    renderSummary();
    renderFileTree();

    const selected = ws.selectedKey ? summary.objects.files.find(f => f.key === ws.selectedKey) : undefined;
    if (selected) await openFile(selected);
    else {
      ws.selectedKey = null;
      ws.editing = false;
      revokePreviewUrl();
      setInspectorMode("empty");
    }
    wsStatus("已同步工作区状态。");
  });
}

function startNewFile() {
  if (!confirmDiscardIfDirty()) return;
  ws.selectedKey = null;
  ws.editing = false;
  revokePreviewUrl();
  renderFileTree();
  setInspectorMode("new");
  inp("workspace-new-path").value = "home/notes/note.md";
  area("workspace-new-content").value = "";
  inp("workspace-new-path").focus();
}

async function handleUpload(file: File) {
  if (file.size > FILE_MAX_BYTES) {
    wsStatus("文件大小超过 10 MiB 上限", true);
    return;
  }
  const cleanName = file.name.replace(/[\\/\x00-\x1f]/g, "_") || "upload.bin";
  const raw = prompt("上传到持久存储（r2:// 路径，建议 home/ 开头）：", "home/" + cleanName);
  if (!raw) return;
  const key = normalizeR2Key(raw);
  if (!key) { wsStatus("路径不能为空", true); return; }
  await accessRun(btn("workspace-upload-btn"), async () => {
    await putObject(key, file, "application/octet-stream");
    expandAncestors(key);
    await refreshSummaryOnly();
    const created = ws.summary?.objects.files.find(f => f.key === key);
    if (created) await openFile(created);
    wsStatus("已上传 r2://" + key);
  });
}

let boundDoc: Document | undefined;
export function initWorkspace() {
  if (boundDoc === document) return;
  boundDoc = document;

  btn("workspace-refresh").onclick = () => void loadWorkspace();

  frm("workspace-create-form").onsubmit = e => {
    e.preventDefault();
    const label = inp("workspace-create-label").value.trim();
    const storageSelect = $("workspace-create-storage") as HTMLSelectElement;
    const storage = storageSelect.value === "layerfs" ? "layerfs" : "scratch";
    void accessRun(btn("workspace-create-btn"), async () => {
      const created = await api("POST", "/admin/threads/owner/workspace/resources", { ...(label ? { label } : {}), storage }) as WorkspaceResourceItem;
      inp("workspace-create-label").value = "";
      storageSelect.value = "scratch";
      ws.activeSandboxId = created.id;
      ws.selectedKey = null;
      ws.editing = false;
      await loadWorkspace();
      wsStatus(`已创建隔离沙箱 ${created.label || created.id.slice(0, 14)}（${created.storage === "layerfs" ? "持久化 LayerFS" : "暂存 /scratch"}）。`);
    });
  };

  btn("workspace-storage-toggle").onclick = () => {
    const s = ws.summary, res = currentResource();
    if (!s) return;
    const current = s.storage ?? res?.storage ?? "scratch";
    const next = current === "layerfs" ? "scratch" : "layerfs";
    const nextLabel = next === "layerfs" ? "持久化 LayerFS（/workspace，无 48h 过期）" : "暂存 /scratch（空闲 48h 过期）";
    if (!confirm(`确认将当前工作区存储模式切换为「${nextLabel}」？\n切换会重置运行中的容器；原有另一种模式中的数据不会被删除。`)) return;
    void accessRun(btn("workspace-storage-toggle"), async () => {
      await api("PUT", wsUrl("/storage"), { storage: next });
      await loadWorkspace();
      wsStatus(`工作区已切换为${next === "layerfs" ? "持久化 LayerFS（/workspace）" : "暂存 /scratch"}。`);
    });
  };

  btn("workspace-gc-btn").onclick = () => {
    if (!confirm("确认触发 LayerFS 存储回收？\n将清理已无引用且超出保留宽限期的包对象。")) return;
    void accessRun(btn("workspace-gc-btn"), async () => {
      await api("POST", wsUrl("/gc"), {});
      await refreshSummaryOnly();
      wsStatus("已触发 LayerFS 存储回收。");
    });
  };

  btn("workspace-stop").onclick = () => {
    const res = currentResource();
    const label = !res || res.isDefault ? "owner" : (res.label || res.id.slice(0, 14));
    const isLfs = (ws.summary?.storage ?? res?.storage ?? "scratch") === "layerfs";
    const persistHint = isLfs ? "LayerFS（/workspace）持久化数据与 r2://home/ 文件不受影响。" : "/scratch 会按契约保留备份，r2://home/ 持久文件不受影响。";
    if (!confirm(`确认停止工作区「${label}」的沙箱容器？\n${persistHint}`)) return;
    void accessRun(btn("workspace-stop"), async () => {
      await api("POST", wsUrl("/reset-runtime"), {});
      await refreshSummaryOnly();
      wsStatus("沙箱容器已停止。");
    });
  };

  btn("workspace-clear-scratch").onclick = () => {
    if (!confirm("确认清空当前工作区的 /scratch 临时工作台与 R2 备份？\n此操作不影响 r2://home/ 下的持久文件。")) return;
    void accessRun(btn("workspace-clear-scratch"), async () => {
      await api("POST", wsUrl("/clear-scratch"), {});
      await refreshSummaryOnly();
      wsStatus("已清空 /scratch 临时工作台。");
    });
  };

  inp("workspace-search").oninput = () => {
    ws.query = inp("workspace-search").value;
    renderFileTree();
  };

  btn("workspace-tree-toggle").onclick = () => {
    if (!ws.visibleDirs.length) return;
    const allExpanded = ws.visibleDirs.every(d => ws.expandedDirs.has(d));
    if (allExpanded) ws.expandedDirs.clear();
    else for (const d of ws.visibleDirs) ws.expandedDirs.add(d);
    renderFileTree();
  };

  for (const [scope, id] of [["all", "workspace-scope-all"], ["home", "workspace-scope-home"], ["other", "workspace-scope-other"]] as const) {
    btn(id).onclick = () => {
      ws.scope = scope;
      syncScopeChips();
      renderFileTree();
    };
  }

  btn("workspace-new-file").onclick = startNewFile;
  btn("workspace-empty-new").onclick = startNewFile;
  btn("workspace-new-cancel").onclick = () => setInspectorMode("empty");

  frm("workspace-new-view").onsubmit = e => {
    e.preventDefault();
    const key = normalizeR2Key(inp("workspace-new-path").value);
    const content = area("workspace-new-content").value;
    if (!key) { wsStatus("请输入有效的 r2:// 路径", true); return; }
    void accessRun(btn("workspace-new-save"), async () => {
      await putObject(key, content, "text/plain; charset=utf-8");
      expandAncestors(key);
      await refreshSummaryOnly();
      const created = ws.summary?.objects.files.find(f => f.key === key);
      if (created) await openFile(created);
      else setInspectorMode("empty");
      wsStatus("已创建 r2://" + key);
    });
  };

  const triggerUpload = () => inp("workspace-upload-input").click();
  btn("workspace-upload-btn").onclick = triggerUpload;
  btn("workspace-empty-upload").onclick = triggerUpload;
  inp("workspace-upload-input").onchange = () => {
    const inputEl = inp("workspace-upload-input");
    const file = inputEl.files?.[0];
    inputEl.value = "";
    if (file) void handleUpload(file);
  };

  btn("workspace-file-mode").onclick = () => {
    if (!ws.isTextFile) return;
    if (ws.editing && !confirmDiscardIfDirty()) return;
    showDetailEditMode(!ws.editing);
  };

  area("workspace-file-editor").oninput = () => {
    btn("workspace-file-save").disabled = area("workspace-file-editor").value === ws.loadedText;
  };
  area("workspace-file-editor").onkeydown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (!btn("workspace-file-save").disabled) btn("workspace-file-save").click();
    }
  };

  btn("workspace-file-save").onclick = () => {
    const key = ws.selectedKey;
    if (!key || !ws.editing) return;
    const nextText = area("workspace-file-editor").value;
    void accessRun(btn("workspace-file-save"), async () => {
      await putObject(key, nextText, "text/plain; charset=utf-8");
      ws.loadedText = nextText;
      $("workspace-file-preview").textContent = nextText || "(空文件)";
      btn("workspace-file-save").disabled = true;
      await refreshSummaryOnly();
      wsStatus("已保存 r2://" + key);
    });
  };

  btn("workspace-file-download").onclick = () => {
    const key = ws.selectedKey;
    if (!key) return;
    void adminDownload(wsUrl("/file", { key }), key.split("/").pop() ?? "download").catch(e => wsStatus(describe(e), true));
  };

  btn("workspace-file-delete").onclick = () => {
    const key = ws.selectedKey;
    if (!key) return;
    if (!confirm("确认永久删除 r2://" + key + "？")) return;
    void accessRun(btn("workspace-file-delete"), async () => {
      await api("DELETE", wsUrl("/file", { key }));
      ws.selectedKey = null;
      ws.editing = false;
      revokePreviewUrl();
      await refreshSummaryOnly();
      setInspectorMode("empty");
      wsStatus("已删除 r2://" + key);
    });
  };
}
