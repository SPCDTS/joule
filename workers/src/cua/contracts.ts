import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { QqConversationScope } from '../shared/qq-scope';

export const CuaBridgeToken = Type.String({ minLength:32, maxLength:256, pattern:'^[A-Za-z0-9._~-]+$' });
export const CuaSetupInput = Type.Object({ token:CuaBridgeToken }, {additionalProperties:false});
export const CuaScope = QqConversationScope;
export const CUA_DEVICE_ID_PATTERN = '^(?:android:[a-z0-9][a-z0-9-]{0,47}|relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\\[[0-9a-fA-F:]+\\]):[0-9]{1,5})$';
export const CuaDeviceId = Type.String({maxLength:256, pattern:CUA_DEVICE_ID_PATTERN});
export const CuaGrantInput = Type.Object({
  scope:CuaScope, spaces:Type.Array(CuaDeviceId, {uniqueItems:true, maxItems:64}), expectedRevision:Type.String({minLength:1,maxLength:64}),
}, {additionalProperties:false});
export type CuaGrantInput = Static<typeof CuaGrantInput>;
export const CuaDeviceGrantInput = Type.Object({
  space:CuaDeviceId, scopes:Type.Array(CuaScope, {uniqueItems:true, maxItems:256}), expectedRevision:Type.String({minLength:1,maxLength:64}),
}, {additionalProperties:false});
export type CuaDeviceGrantInput = Static<typeof CuaDeviceGrantInput>;
const displayName = Type.String({maxLength:64,pattern:'^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069]*$'});
export const CuaNameInput = Type.Object({
  space:CuaDeviceId, name:displayName, expectedName:displayName, expectedRevision:Type.String({minLength:1,maxLength:64}),
}, {additionalProperties:false});
export type CuaNameInput = Static<typeof CuaNameInput>;
export const CuaNameResult = Type.Object({name:displayName});
export const AndroidCap=Type.Union([Type.Literal('screen'),Type.Literal('interaction'),Type.Literal('sensitive')]);
export const Caps=Type.Array(AndroidCap,{uniqueItems:true,maxItems:3});
export const CuaCapsInput=Type.Object({scope:CuaScope,space:Type.String({pattern:'^android:[a-z0-9][a-z0-9-]{0,47}$'}),caps:Caps,expectedRevision:Type.String({minLength:1,maxLength:64})},{additionalProperties:false});
export type CuaCapsInput=Static<typeof CuaCapsInput>;
const Grant = Type.Object({scope:CuaScope, spaces:Type.Array(CuaDeviceId), capabilities:Type.Optional(Type.Record(CuaDeviceId,Caps))});
export const CuaGrantList = Type.Object({revision:Type.String(), grants:Type.Array(Grant)});
export type CuaGrantList = Static<typeof CuaGrantList>;
export const Card = Type.Object({id:Type.String(), name:Type.String(), os:Type.String(), status:Type.String()});
export type CuaCard = Static<typeof Card>;
export function deviceAlias(names: Record<string,string>, id: string): string | undefined {
  if (Object.hasOwn(names,id)) return names[id];
}
export const ArcDeviceSummary = Type.Object({
  url:Type.String(),
  auth:Type.Union([Type.Literal('token'),Type.Literal('oauth')]),
  scope:Type.Optional(Type.String()),
  enabled:Type.Boolean(),
  revision:Type.String(),
  credentialSet:Type.Boolean(),
  ready:Type.Boolean(),
  oauthStatus:Type.Optional(Type.Union([Type.Literal('ok'),Type.Literal('needed'),Type.Literal('error'),Type.Literal('unconfigured')])),
});
export const CuaDirectory = Type.Object({
  setup:Type.Optional(Type.Union([Type.Literal('new'),Type.Literal('pending'),Type.Literal('managed')])),
  bridgeUrl:Type.Optional(Type.String()),
  configured:Type.Boolean(), online:Type.Boolean(), enabled:Type.Boolean(), available:Type.Boolean(),
  error:Type.Optional(Type.Literal('directory_unavailable')),
  tools:Type.Optional(Type.Array(Type.String())),
  revision:Type.String(), devices:Type.Array(Type.Object({...Card.properties, defaultName:Type.Optional(Type.String()), alias:Type.Optional(displayName), scopes:Type.Array(CuaScope), arc:Type.Optional(ArcDeviceSummary)})),
  grants:Type.Array(Grant), threads:Type.Array(Type.Object({key:CuaScope, name:Type.Optional(Type.String())})),
});
export type CuaDirectory = Static<typeof CuaDirectory>;

const RawCard = Type.Object({
  id:Type.String({minLength:1,maxLength:256}), name:Type.String(), display_name:Type.Optional(Type.String()),
  os:Type.Optional(Type.String()), phase:Type.Optional(Type.String()), power_state:Type.Optional(Type.String()), status:Type.Optional(Type.String()),
});

/** Cua 0.31 通过单个文本块返回 JSON 数组。拒绝含歧义 ID 的目录；仅投递用于选机的字段。 */
export function cuaCards(result: CallToolResult, allowed?: readonly string[]): CuaCard[] {
  const block = result.content[0];
  if (result.isError || result.content.length !== 1 || block?.type !== 'text') throw new Error('cua_directory_invalid');
  const rows: unknown = JSON.parse(block.text);
  if (!Check(Type.Array(RawCard), rows)) throw new Error('cua_directory_invalid');
  const seen = new Set<string>();
  const cards: CuaCard[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) throw new Error('cua_directory_ambiguous');
    seen.add(row.id);
    if (!allowed || allowed.includes(row.id)) cards.push({id:row.id, name:row.name || row.display_name || row.id,
      os:row.os ?? '', status:row.status || row.power_state || row.phase || ''});
  }
  return cards;
}
