// workerd 只有合成口令。真实 key 由 Node 在最后一跳加入，仅允许模型推理。
export function modelGateway({ live, model, key, maxCalls }, transport = fetch) {
  let count = 0, exhausted = false, problem = "";
  return {
    calls: () => count,
    exhausted: () => exhausted,
    problem: () => problem,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        !live || !key || req.method !== "POST" || url.origin !== "https://api.deepseek.com" ||
        !["/chat/completions", "/responses", "/v1/chat/completions", "/v1/responses"].includes(url.pathname) ||
        url.search
      ) {
        return new Response("eval_egress_denied", { status: 403 });
      }
      if (count >= maxCalls) {
        exhausted = true;
        return new Response("eval_call_budget", { status: 429 });
      }
      const body = await req.json();
      if (body.model !== model) return new Response("eval_model_denied", { status: 403 });
      const cap = url.pathname.endsWith("responses") ? "max_output_tokens" : "max_tokens";
      body[cap] = Math.min(Number(body[cap]) || 2048, 2048);
      const payload = JSON.stringify(body);
      if (payload.length > 180_000) {
        exhausted = true;
        return new Response("eval_input_budget", { status: 413 });
      }
      // 解析请求体时其他调用可能已领取额度。
      if (count >= maxCalls) {
        exhausted = true;
        return new Response("eval_call_budget", { status: 429 });
      }
      count++;
      try {
        const res = await transport(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + key },
          body: payload,
          redirect: "error",
          signal: AbortSignal.timeout(55_000),
        });
        problem = res.ok ? "" : "模型供应商 HTTP " + res.status;
        return res;
      } catch {
        problem = "模型供应商连接失败";
        return new Response(problem, { status: 502 });
      }
    },
  };
}
