import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { Env } from "../env";

export type ProviderCatalogs = Partial<Record<string, readonly Model<Api>[]>>;
export type ProviderOptions = { fetch?: typeof globalThis.fetch; catalogs?: () => ProviderCatalogs };
export const withProviderFetch = (streams: ProviderStreams, fetch?: typeof globalThis.fetch): ProviderStreams => fetch ? {
  stream: (m, c, o) => streams.stream(m, c, { ...o, fetch }),
  streamSimple: (m, c, o) => streams.streamSimple(m, c, { ...o, fetch }),
} : streams;
export type ProviderSpec = {
  name: string;
  listed(env: Env): boolean;
  create(options?: ProviderOptions): Provider;
  unavailable: string;
  secretName?: keyof Env;
  dynamicCatalog?: boolean;
  credentialScopedModels?: boolean;
};
