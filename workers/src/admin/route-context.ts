import type { Env } from "../env";

export type AdminContext = { env: Env; ctx?: ExecutionContext; request: Request; url: URL; params: Record<string, string> };
export type AdminRoute = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string | RegExp;
  // 静态资源无需口令；bridge 路由在处理函数中校验短期配对票据。
  public?: true;
  handle(ctx: AdminContext): Promise<Response>;
};
