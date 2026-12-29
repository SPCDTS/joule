import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

const str = (minLength: number, maxLength: number, pattern?: string) => Type.String({ minLength, maxLength, ...(pattern ? { pattern } : {}) });
const rev = str(1, 64), strict = { additionalProperties: false } as const;
const displayName = Type.String({ maxLength: 64, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069]*$' });
export const CuaBridgeToken = str(32, 256, '^[A-Za-z0-9._~-]+$');
export const CuaSetupInput = Type.Object({ token: CuaBridgeToken }, strict);
export const CUA_DEVICE_ID_PATTERN = '^(?:android:[a-z0-9][a-z0-9-]{0,47}|relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\\[[0-9a-fA-F:]+\\]):[0-9]{1,5})$';
export const CuaDeviceId = Type.String({ maxLength: 256, pattern: CUA_DEVICE_ID_PATTERN });
export const CuaNameInput = Type.Object({ space: CuaDeviceId, name: displayName, expectedName: displayName, expectedRevision: rev }, strict);
export type CuaNameInput = Static<typeof CuaNameInput>;
export const CuaNameResult = Type.Object({ name: displayName });
export const Card = Type.Object({ id: Type.String(), name: Type.String(), os: Type.String(), status: Type.String() });
export type CuaCard = Static<typeof Card>;
export const deviceAlias = (names: Record<string, string>, id: string): string | undefined => Object.hasOwn(names, id) ? names[id] : undefined;
const ArcDeviceSummary = Type.Object({ url: Type.String(), auth: Type.Union([Type.Literal('token'), Type.Literal('oauth')]), scope: Type.Optional(Type.String()), enabled: Type.Boolean(), revision: Type.String(), credentialSet: Type.Boolean(), ready: Type.Boolean(), oauthStatus: Type.Optional(Type.Union([Type.Literal('ok'), Type.Literal('needed'), Type.Literal('error'), Type.Literal('unconfigured')])) });
export const CuaDirectory = Type.Object({
  setup: Type.Optional(Type.Union([Type.Literal('new'), Type.Literal('pending'), Type.Literal('managed')])), bridgeUrl: Type.Optional(Type.String()),
  configured: Type.Boolean(), online: Type.Boolean(), enabled: Type.Boolean(), available: Type.Boolean(), error: Type.Optional(Type.Literal('directory_unavailable')),
  tools: Type.Optional(Type.Array(Type.String())), revision: Type.String(),
  devices: Type.Array(Type.Object({ ...Card.properties, defaultName: Type.Optional(Type.String()), alias: Type.Optional(displayName), arc: Type.Optional(ArcDeviceSummary) })),
});
export type CuaDirectory = Static<typeof CuaDirectory>;
const RawCard = Type.Object({ id: str(1, 256), name: Type.String(), display_name: Type.Optional(Type.String()), os: Type.Optional(Type.String()), phase: Type.Optional(Type.String()), power_state: Type.Optional(Type.String()), status: Type.Optional(Type.String()) });
export type CuaSpaceFilter = { spaces: readonly string[]; desktop?: boolean };
export function cuaSpacePermitted(space: string, filter?: readonly string[] | CuaSpaceFilter): boolean {
  if (!filter) return true;
  if (Array.isArray(filter)) return filter.includes(space);
  const f = filter as CuaSpaceFilter;
  if (space.startsWith('android:')) return f.spaces.includes(space);
  return Boolean(f.desktop) || f.spaces.includes(space);
}
export function cuaCards(result: CallToolResult, allowed?: readonly string[] | CuaSpaceFilter): CuaCard[] {
  const block = result.content[0];
  if (result.isError || result.content.length !== 1 || block?.type !== 'text') throw new Error('cua_directory_invalid');
  const rows: unknown = JSON.parse(block.text);
  if (!Check(Type.Array(RawCard), rows)) throw new Error('cua_directory_invalid');
  const seen = new Set<string>(), cards: CuaCard[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) throw new Error('cua_directory_ambiguous');
    seen.add(row.id);
    if (cuaSpacePermitted(row.id, allowed)) cards.push({ id: row.id, name: row.name || row.display_name || row.id, os: row.os ?? '', status: row.status || row.power_state || row.phase || '' });
  }
  return cards;
}
