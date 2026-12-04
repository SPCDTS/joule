import { $, adminFetch, ApiError, api, describe, el, readToken, showLogin, writeToken } from "./app";
import { readApi } from "./api";
import { WorkspaceSummarySchema, type WorkspaceObject, type WorkspaceSummary } from "./integration-contracts";
import { paginateChildren } from "./pagination";

export const get = $;
export const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => el(tag, text === undefined ? {} : { text });
export const thread = () => get("workspace-thread").value.trim(), base = (t: string) => "/admin/threads/" + encodeURIComponent(t) + "/workspace";
export const status = (message: string, bad = false) => { get("workspace-state").textContent = message; get("workspace-state").style.color = bad ? "var(--bad-fg)" : "var(--ok-fg)"; };
export const fail = (error: unknown) => status(typeof describe === "function" ? describe(error) : "工作区操作失败。", true);

export async function action(button: HTMLButtonElement, work: () => Promise<unknown>) {
  button.disabled = true;
  try { await work(); } catch (error) { fail(error); } finally { button.disabled = false; }
}

export async function download(t: string, file: WorkspaceObject) {
  if (!readToken()) { showLogin(""); throw new ApiError(401, null); }
  const query = new URLSearchParams({ key: file.key }), response = await adminFetch(base(t) + "/file?" + query);
  if (response.status === 401) { writeToken(null); showLogin("口令无效或已失效，请重新输入"); throw new ApiError(401, null); }
  if (!response.ok) throw new Error("下载失败，请重新登录或加载工作区。");
  const url = URL.createObjectURL(await response.blob()), link = make("a");
  link.href = url; link.download = file.key.split("/").pop() ?? "download"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const formatTime = (ms: number | null) => ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—";

export function renderSummary(t: string, summary: WorkspaceSummary) {
  const containerLabel = summary.container === "running" ? "运行中" : summary.container === "stopped" ? "已停止" : "不可用";
  const scratchLabel = summary.scratch.hasBackup
    ? `/scratch ${(summary.scratch.sizeBytes / 1048576).toFixed(2)}MiB · 过期 ${formatTime(summary.scratch.expiresAt)}`
    : "/scratch 无备份";
  const truncatedNote = summary.objects.truncated ? "（仅显示前 500 条）" : "";
  get("workspace-stop").disabled = summary.container !== "running";
  get("workspace-current").textContent = `${t} · 容器${containerLabel} · ${scratchLabel} · 持久对象 ${summary.objects.files.length} 个 (${(summary.objects.totalBytes / 1048576).toFixed(2)}MiB)${truncatedNote}`;
  const box = get("workspace-files"); box.replaceChildren();
  if (!summary.objects.files.length) {
    const empty = make("div", "暂无持久对象（r2://）。"); empty.className = "workspace-empty"; box.append(empty); paginateChildren(box); return;
  }
  const table = make("table"), body = make("tbody"); table.append(body);
  for (const file of summary.objects.files) {
    const row = make("tr"), name = make("td", "r2://" + file.key), size = make("td", (file.bytes / 1024).toFixed(1) + "KiB"), cell = make("td");
    const downloadButton = make("button", "下载"), deleteButton = make("button", "删除");
    name.className = "workspace-path";
    cell.className = "row";
    downloadButton.className = "btn compact"; downloadButton.onclick = () => action(downloadButton, () => download(t, file));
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
  if (!get("workspace-thread").value.trim()) get("workspace-thread").value = t;
  await action(get("workspace-load"), async () => {
    const summary = await readApi(WorkspaceSummarySchema, "GET", base(t));
    renderSummary(t, summary);
    status("已加载工作区状态。");
  });
}

export function initWorkspace() {
  get("workspace-load").onclick = () => { void loadWorkspace(); };
  get("workspace-stop").onclick = () => {
    const t = thread();
    if (!window.confirm("确认停止当前会话 " + t + " 的沙箱容器？运行中的进程会终止，R2 持久对象与有效 /scratch 备份会保留。")) return;
    void action(get("workspace-stop"), async () => {
      await api("POST", base(t) + "/reset-runtime", {});
      const summary = await readApi(WorkspaceSummarySchema, "GET", base(t));
      renderSummary(t, summary);
      status("容器已停止，R2 持久对象与有效 /scratch 备份仍保留。");
    });
  };
}
