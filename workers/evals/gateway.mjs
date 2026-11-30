// workerd 只有合成口令。真实 key 由 Node 在最后一跳加入，仅允许模型推理。
export function modelGateway({ live, model, key, maxCalls, subscription, reasoningEffort }, transport = fetch) {
  let count = 0, exhausted = false, problem = "";
  return {
    calls: () => count,
    exhausted: () => exhausted,
    problem: () => problem,
    async fetch(req) {
      const url = new URL(req.url);
      const allowed = subscription
        ? url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/codex/responses"
        : key && url.origin === "https://api.deepseek.com" &&
          ["/chat/completions", "/responses", "/v1/chat/completions", "/v1/responses"].includes(url.pathname);
      if (!live || !allowed || req.method !== "POST" || url.search || url.username || url.password) {
        return new Response("eval_egress_denied", { status: 403 });
      }
      if (count >= maxCalls) {
        exhausted = true;
        return new Response("eval_call_budget", { status: 429 });
      }
      const body = await req.json();
      if (body.model !== model) return new Response("eval_model_denied", { status: 403 });
      if (reasoningEffort) body.reasoning = { ...body.reasoning, effort: reasoningEffort };
      const cap = url.pathname.endsWith("responses") ? "max_output_tokens" : "max_tokens";
      // Codex 不支持 max_output_tokens；沿用生产 provider 的原生请求形态。
      if (!subscription) body[cap] = Math.min(Number(body[cap]) || 2048, 2048);
      const payload = JSON.stringify(body);
      if (payload.length > 180_000) {
        exhausted = true;
        return new Response("eval_input_budget", { status: 413 });
      }
      const headers = { "content-type": "application/json" };
      if (subscription) {
        let auth;
        try {
          auth = await subscription();
        } catch {}
        if (!auth) {
          problem = "本地 Codex 订阅登录不可用，请通过 Codex 更新登录";
          return new Response(problem, { status: 401 });
        }
        headers.authorization = "Bearer " + auth.token;
        headers["chatgpt-account-id"] = auth.account;
        for (const name of ["accept", "openai-beta", "originator", "version", "session-id", "x-client-request-id"]) {
          const value = req.headers.get(name);
          if (value) headers[name] = value;
        }
      } else headers.authorization = "Bearer " + key;
      // 解析请求体或读取登录时，其他调用可能已领取额度。
      if (count >= maxCalls) {
        exhausted = true;
        return new Response("eval_call_budget", { status: 429 });
      }
      count++;
      try {
        const res = await transport(url, {
          method: "POST",
          headers,
          body: payload,
          redirect: "error",
          signal: AbortSignal.timeout(55_000),
        });
        problem = res.ok ? "" : "模型供应商 HTTP " + res.status;
        if (subscription && res.status === 401) problem += "，请通过 Codex 更新本地登录";
        return res;
      } catch {
        problem = "模型供应商连接失败";
        return new Response(problem, { status: 502 });
      }
    },
  };
}
