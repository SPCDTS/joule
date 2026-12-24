import type { Env } from "../env";
import { createWorkspaceAdminApi } from "../sandbox/do";

export type AdminContext = { env: Env; ctx?: ExecutionContext; request: Request; url: URL; params: Record<string, string> };
export type AdminRoute = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string | RegExp;
  public?: true;
  handle(ctx: AdminContext): Promise<Response>;
};

export const threadView = (env: Env, thread: string) => env.THREAD.getByName(thread);

export function workspaceView(env: Env, thread: string) {
  return createWorkspaceAdminApi({ sandbox: () => env.SANDBOX.getByName(thread) });
}
