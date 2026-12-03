import type { Env } from "../env";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { LocalPart } from "./model";

const Rule = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  actions: Type.Array(Type.Object({ type: Type.String(), value: Type.Optional(Type.Array(Type.String())) })),
  matchers: Type.Array(Type.Object({ type: Type.String(), field: Type.Optional(Type.String()), value: Type.Optional(Type.String()) })),
});
const Page = Type.Object({ success: Type.Literal(true), result: Type.Array(Rule) });
const Created = Type.Object({ success: Type.Literal(true), result: Rule });
export function routingConfigured(env: Env) {
  return !!(env.MAIL_ROUTING_TOKEN && /^[a-f0-9]{32}$/.test(env.MAIL_ZONE_ID ?? "") &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(env.MAIL_DOMAIN ?? "") && env.MAIL_WORKER && env.MAILER);
}
export async function ensureRoute(env: Env, local: string) {
  if (!Check(LocalPart, local)) throw new Error("mail_invalid");
  if (!routingConfigured(env)) throw new Error("mail_unconfigured");
  const address = local + "@" + env.MAIL_DOMAIN;
  if (address.length > 90) throw new Error("mail_address_too_long");
  const endpoint = "https://api.cloudflare.com/client/v4/zones/" + env.MAIL_ZONE_ID + "/email/routing/rules";
  const headers = { Authorization: "Bearer " + env.MAIL_ROUTING_TOKEN, "Content-Type": "application/json" };
  const request = async (url: string, init?: RequestInit) => {
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    } catch { throw new Error("mail_route_unavailable"); }
    if (!response.ok) throw new Error(response.status === 403 || response.status === 401 ? "mail_route_permission" : "mail_route_unavailable");
    return response.json();
  };
  const owned = (rule: Static<typeof Rule>) => rule.enabled === true && rule.matchers.length === 1 &&
    rule.actions.length === 1 && rule.actions[0].type === "worker" && rule.actions[0].value?.length === 1 && rule.actions[0].value[0] === env.MAIL_WORKER;
  // 扫描精确匹配规则，保留现有转发与其他 Worker 的地址。重试可以认领上次已经创建的规则。
  let found = false;
  for (let page = 1; page <= 100; page++) {
    const data = await request(endpoint + "?per_page=50&page=" + page);
    if (!Check(Page, data)) throw new Error("mail_route_unavailable");
    for (const rule of data.result) {
      if (!rule.matchers.some(m => m.type === "literal" && m.field === "to" && m.value?.toLowerCase() === address)) continue;
      if (!owned(rule)) throw new Error("mail_address_taken");
      found = true;
    }
    if (data.result.length < 50) {
      if (found) return address;
      const matchers = [{ type: "literal", field: "to", value: address }];
      const actions = [{ type: "worker", value: [env.MAIL_WORKER] }];
      const result = await request(endpoint, { method: "POST", body: JSON.stringify({ name: "Joule " + address, enabled: true, actions, matchers }) });
      if (!Check(Created, result) || !owned(result.result) || result.result.matchers[0].value !== address) throw new Error("mail_route_unavailable");
      return address;
    }
  }
  throw new Error("mail_route_unavailable");
}
