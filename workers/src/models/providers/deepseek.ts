import type { ProviderStreams } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { isRecord } from "../../shared/guards";
import { withResponsesSearch } from "../hosted-search";
import { withProviderFetch, type ProviderSpec } from "../types";

export const DEEPSEEK_PROVIDER = "deepseek";

export function withDeepSeekSearch(regular: ProviderStreams, responses: ProviderStreams = openAIResponsesApi()): ProviderStreams {
  return withResponsesSearch(regular, responses, {
    wireModel: model => ({ ...model, api: "openai-responses" }),
    patchPayload(payload, model) {
      const flash = model.id === "deepseek-flash", type = flash ? "deepseek_web_search" : "web_search";
      const tools = Array.isArray(payload.tools) ? payload.tools.filter(t => !isRecord(t) || t.type !== type) : [];
      const reasoning = isRecord(payload.reasoning) ? payload.reasoning : {};
      return { ...payload, tools: [...tools, { type }], ...(flash && (!reasoning.effort || reasoning.effort === "none") ? { reasoning: { ...reasoning, effort: "low" } } : {}) };
    },
  });
}

export const DEEPSEEK_SPEC: ProviderSpec = {
  name: "DeepSeek", listed: () => true, unavailable: "missing_key", secretName: "DEEPSEEK_API_KEY",
  create: ({ fetch } = {}) => { const provider = deepseekProvider(); return { ...provider, ...withProviderFetch(withDeepSeekSearch(provider), fetch) }; },
};
