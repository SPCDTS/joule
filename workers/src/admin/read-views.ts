import type { Env } from "../env";
import { viewName } from "../requests/projection";
import { createWorkspaceAdminApi } from "../sandbox/admin";

export const threadView = (env: Env, thread: string) => env.REQUESTS.getByName(viewName("thread:" + thread));

export function workspaceView(env: Env, thread: string) {
  return createWorkspaceAdminApi({ sandbox: () => env.SANDBOX.getByName(thread) });
}
