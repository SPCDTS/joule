import { $, el } from "./dom";
import { adminDownload, api, readApi } from "./api";
import { bytes, describe } from "./ui-utils";
import { WorkspaceSummarySchema, type WorkspaceObject, type WorkspaceSummary } from "./integration-contracts";
import { paginateChildren } from "./pagination";

export const thread = () => $("workspace-thread").value.trim(), base = (t: string) => "/admin/threads/" + encodeURIComponent(t) + "/workspace";
export const status = (message: string, bad = false) => { $("workspace-state").textContent = message; $("workspace-state").style.color = bad ? "var(--bad-fg)" : "var(--ok-fg)"; };
export const fail = (error: unknown) => status(describe(error), true);

export async function action(button: HTMLButtonElement, work: () => Promise<unknown>) {
  button.disabled = true;
  try { await work(); } catch (error) { fail(error); } finally { button.disabled = false; }
}

export function download(t: string, file: WorkspaceObject) {
  const query = new URLSearchParams({ key: file.key });
  return adminDownload(base(t) + "/file?" + query, file.key.split("/").pop() ?? "download");
}

const formatTime = (ms: number | null) => ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—";

function renderSummary(t: string, summary: WorkspaceSummary) {
  const containerLabel = summary.container === "running" ? "运行中" : summary.container === "stopped" ? "已停止" : "不可用";
  const scratchLabel = summary.scratch.hasBackup
    ? `/scratch ${bytes(summary.scratch.sizeBytes)} · 过期 ${formatTime(summary.scratch.expiresAt)}`
    : "/scratch 无备份";
  const truncatedNote = summary.objects.truncated ? "（仅显示前 500 条）" : "";
  $("workspace-stop").disabled = summary.container !== "running";
  $("workspace-current").textContent = `${t} · 容器${containerLabel} · ${scratchLabel} · 持久对象 ${summary.objects.files.length} 个 (${bytes(summary.objects.totalBytes)})${truncatedNote}`;
  const box = $("workspace-files"); box.replaceChildren();
  if (!summary.objects.files.length) {
    box.append(el("div", { className: "workspace-empty", text: "暂无持久对象（r2://）。" })); paginateChildren(box); return;
  }
  const table = el("table"), body = el("tbody"); table.append(body);
  for (const file of summary.objects.files) {
    const row = el("tr"), name = el("td", { className: "workspace-path", text: "r2://" + file.key }), size = el("td", { text: bytes(file.bytes) }), cell = el("td", { className: "row" });
    const downloadButton = el("button", { className: "btn compact", text: "下载" }), deleteButton = el("button", { className: "btn compact danger", text: "删除" });
    downloadButton.onclick = () => action(downloadButton, () => download(t, file));
    deleteButton.className = "btn compact danger"; deleteButton.onclick = () => action(deleteButton, async () => {
      if (!window.confirm("确认删除持久对象 r2://" + file.key + " ？删除后不可恢复。")) return;
      await api("DELETE", base(t) + "/file?" + new URLSearchParams({ key: file.key }));
      const next = await readApi(WorkspaceSummarySchema, "GET", base(t));
      renderSummary(t, next);
      status("已删除 r2://" + file.key);
    });
    cell.append(downloadButton, deleteButton); row.append(name, size, cell); body.append(row);
  }
  box.append(table); paginateChildren(body, { key: "workspace-files:" + t });
}

export async function loadWorkspace() {
  const t = thread() || "owner";
  if (!$("workspace-thread").value.trim()) $("workspace-thread").value = t;
  await action($("workspace-load"), async () => {
    const summary = await readApi(WorkspaceSummarySchema, "GET", base(t));
    renderSummary(t, summary);
    status("已加载工作区状态。");
  });
}

export function initWorkspace() {
  $("workspace-load").onclick = () => { void loadWorkspace(); };
  $("workspace-stop").onclick = () => {
    const t = thread();
    if (!window.confirm("确认停止当前会话 " + t + " 的沙箱容器？运行中的进程会终止，R2 持久对象与有效 /scratch 备份会保留。")) return;
    void action($("workspace-stop"), async () => {
      await api("POST", base(t) + "/reset-runtime", {});
      const summary = await readApi(WorkspaceSummarySchema, "GET", base(t));
      renderSummary(t, summary);
      status("容器已停止，R2 持久对象与有效 /scratch 备份仍保留。");
    });
  };
}
