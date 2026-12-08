import { ownerIds, type Target, type TurnKind } from "./policy";

export const OWNER_ACTOR = "owner";
export type ChannelKind = "web" | "qq" | "mail" | "system";
export type OwnerPrincipal = { kind: "owner"; actor: string; channel: "web" | "qq"; qqId?: string };

export function ownerQqId(env: { QQ_OWNER?: string }): string | undefined {
  return ownerIds(env)[0];
}

export function ownerQqTarget(env: { QQ_OWNER?: string }): Target | undefined {
  const id = ownerQqId(env);
  return id ? { kind: "private", userId: id } : undefined;
}

export function ownerDeliveryTarget(env: { QQ_OWNER?: string }): Target {
  return { kind: "private", userId: ownerQqId(env) ?? OWNER_ACTOR };
}

export function isOwnerActor(env: { QQ_OWNER?: string }, actor: string, replyChannel?: "qq" | "web"): boolean {
  if (!actor) return false;
  if (actor === OWNER_ACTOR || actor === "admin") return true;
  if (actor === "admin:web") return replyChannel === undefined || replyChannel === "web";
  const id = actor.startsWith("qq:") ? actor.slice(3) : actor;
  return ownerIds(env).includes(id);
}

export function resolveChannelKind(row: { reply_channel: "qq" | "web"; kind: TurnKind }): ChannelKind {
  if (row.kind === "event" || row.kind === "schedule") return "system";
  return row.reply_channel === "web" ? "web" : "qq";
}
