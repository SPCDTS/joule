import { createModels, type Models, type MutableModels } from "@earendil-works/pi-ai/models";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { Env } from "../env";
import type { ModelSelection } from "../settings";
import { DEEPSEEK_PROVIDER, DEEPSEEK_SPEC } from "./providers/deepseek";
import { GOOGLE_PROVIDER, GOOGLE_SPEC, googleModel, type GoogleCatalogEntry } from "./providers/google";
import { CODEX_PROVIDER, CODEX_SPEC, codexModel, type CodexCatalogEntry } from "./providers/codex";
import { FAUX_PROVIDER } from "./providers/faux";
import type { ProviderCatalogs, ProviderSpec } from "./types";

export type { ProviderCatalogs, ProviderSpec } from "./types";
export { MAX_MODEL_REQUEST_BYTES, ModelAlarm, withAlarmWaitObserver } from "./alarm";
export { MODEL_CREDENTIALS_SCHEMA, SqlCredentialStore, remoteCredentials, type CredentialLease } from "./credentials";
export { agentSearchOption, hostedSearchSteps } from "./hosted-search";
export {
  BYTE_COMPACT_KEEP_RECENT_BYTES, BYTE_COMPACT_THRESHOLD_BYTES, clampCompactionContext, compactAndSwitchModel, compactWithTimeout, DEFAULT_SWITCH_COMPACT_TIMEOUT_MS,
  estimateContextBytes, estimateMessageBytes, estimateMessagesBytes, estimateTextTokens, isModelCallable, modelChange, planByteCompaction, prepareCompactionRequest,
  selectCompactionModel, selectionFromAgent, shouldSwitchCompact,
  type SwitchCompactHooks, type SwitchCompactOptions, type SwitchCompactRuntime,
} from "./switch-compact";

export const MODEL_PROVIDERS: Record<string, ProviderSpec> = {
  [DEEPSEEK_PROVIDER]: DEEPSEEK_SPEC,
  [GOOGLE_PROVIDER]: GOOGLE_SPEC,
  [CODEX_PROVIDER]: CODEX_SPEC,
  ...(FAUX_PROVIDER ? { faux: FAUX_PROVIDER } : {}),
};
export const PROVIDER_SECRET_NAMES = Object.values(MODEL_PROVIDERS).flatMap(spec => spec.secretName ? [spec.secretName] : []);
export const usesDynamicCatalog = (provider: string): boolean => !!MODEL_PROVIDERS[provider]?.dynamicCatalog;
export const hydrateCatalogs = (snapshot: { catalog?: readonly CodexCatalogEntry[]; googleCatalog?: readonly GoogleCatalogEntry[] }): ProviderCatalogs => ({
  [CODEX_PROVIDER]: (snapshot.catalog ?? []).map(codexModel),
  [GOOGLE_PROVIDER]: (snapshot.googleCatalog ?? []).map(googleModel),
});
export const loadProviderCatalogs = async (
  registry: { codexCatalog(): Promise<readonly CodexCatalogEntry[]>; googleCatalog(): Promise<readonly GoogleCatalogEntry[]> },
  requiredProvider?: string,
): Promise<ProviderCatalogs> => {
  const codex = registry.codexCatalog(), google = registry.googleCatalog();
  const [catalog, googleCatalog] = await Promise.all([
    requiredProvider === CODEX_PROVIDER ? codex : codex.catch(() => []),
    requiredProvider === GOOGLE_PROVIDER ? google : google.catch(() => []),
  ]);
  return hydrateCatalogs({ catalog, googleCatalog });
};

export function openModels(env: Env, credentials: CredentialStore, fetch?: typeof globalThis.fetch, catalogs?: () => ProviderCatalogs): MutableModels {
  const models = createModels({
    credentials,
    authContext: {
      env: async name => { const v: unknown = (env as unknown as Record<string, unknown>)[name]; return typeof v === "string" && v.trim() ? v : undefined; },
      fileExists: async () => false,
    },
  });
  for (const spec of Object.values(MODEL_PROVIDERS)) if (spec.listed(env)) models.setProvider(spec.create({ fetch, catalogs }));
  return models;
}

export type ProviderStatus = { id: string; name: string; available: boolean; reason?: string; models: { id: string; name: string }[] };
export async function providerStatuses(models: Models): Promise<ProviderStatus[]> {
  return Promise.all(models.getProviders().map(async provider => {
    const spec = MODEL_PROVIDERS[provider.id], available = !!await models.checkAuth(provider.id).catch(() => undefined);
    const list = spec?.credentialScopedModels ? (available ? await models.getAvailable(provider.id) : []) : models.getModels(provider.id);
    return { id: provider.id, name: spec?.name ?? provider.name, available, ...(available ? {} : { reason: spec?.unavailable ?? "unavailable" }),
      models: list.map(m => ({ id: m.id, name: m.name })) };
  }));
}

export function selectionProblem(providers: readonly ProviderStatus[], selection: ModelSelection): string | undefined {
  const provider = providers.find(p => p.id === selection.provider);
  if (!provider) return "unknown_provider";
  if (!provider.available) return provider.reason;
  return provider.models.some(m => m.id === selection.id) ? undefined : "unknown_model";
}

export const sameSelection = (a: ModelSelection, b: ModelSelection) => a.provider === b.provider && a.id === b.id && a.reasoningEffort === b.reasoningEffort;
