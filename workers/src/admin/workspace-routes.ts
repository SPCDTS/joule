import type { AdminRoute, AdminContext } from "./routes";
import { API_HEADERS as headers, adminJson as json } from "./http";
import type { WorkspaceAdminApi } from "../sandbox/admin";
import { logDiag } from "../shared/diagnostics";

const CLIENT_ERROR_CODES = new Set(["invalid_request", "path_denied", "too_large"]);

/** 在现有 handleAdmin 鉴权后挂载；写操作须经 ThreadDO 绑定命名空间。 */
export function workspaceRoutes(deps: { forThread(thread: string, context: AdminContext): Promise<WorkspaceAdminApi> }): AdminRoute[] {
  const base = "/admin/threads/(?<thread>owner|group:[1-9][0-9]{0,15}|private:[1-9][0-9]{0,15})/workspace";
  const routes: AdminRoute[] = [
    { method: "GET", path: new RegExp(`^${base}$`), handle: async c => json(await (await deps.forThread(c.params.thread!, c)).summary()) },
    { method: "GET", path: new RegExp(`^${base}/file$`), handle: async c => {
      const file = await (await deps.forThread(c.params.thread!, c)).download({ key: c.url.searchParams.get("key") ?? "" });
      return new Response(file.bytes, { headers: { ...headers, "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` } });
    } },
    { method: "DELETE", path: new RegExp(`^${base}/file$`), handle: async c =>
      json(await (await deps.forThread(c.params.thread!, c)).remove({ key: c.url.searchParams.get("key") ?? "" })) },
    { method: "POST", path: new RegExp(`^${base}/reset-runtime$`), handle: async c =>
      json(await (await deps.forThread(c.params.thread!, c)).resetRuntime()) },
  ];
  return routes.map(route => ({ ...route, handle: async c => {
    try { return await route.handle(c); }
    catch (error) {
      const code = error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : "workspace_error";
      if (/denied|owner|forbidden/.test(code)) return json({ error: code }, 403);
      if (code === "not_found") return json({ error: code }, 404);
      if (code === "sandbox_unavailable") return json({ error: code }, 503);
      if (CLIENT_ERROR_CODES.has(code)) return json({ error: code }, 400);
      logDiag(c.env, c.ctx, { subsystem: "admin", thread: c.params.thread, event: "workspace_admin_error", code, error });
      return json({ error: "workspace_error" }, 500);
    }
  } }));
}
