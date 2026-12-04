import { Type, type Static } from "typebox";

export const AdminLiveTopicSchema = Type.Union([
  Type.Literal("chat"),
  Type.Literal("topology"),
  Type.Literal("usage"),
  Type.Literal("health"),
  Type.Literal("alert"),
]);
export type AdminLiveTopic = Static<typeof AdminLiveTopicSchema>;

export const AdminLiveNoticeSchema = Type.Object({
  type: Type.Literal("invalidate"),
  topics: Type.Array(AdminLiveTopicSchema, { minItems: 1 }),
  thread: Type.Optional(Type.String()),
  actor: Type.Optional(Type.String()),
  at: Type.Number(),
});
export type AdminLiveNotice = Static<typeof AdminLiveNoticeSchema>;

export const AdminLiveTicketSchema = Type.Object({
  ticket: Type.String(),
  expiresAt: Type.Number(),
});
export type AdminLiveTicket = Static<typeof AdminLiveTicketSchema>;
