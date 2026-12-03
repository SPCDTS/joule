import { Type, type Static } from "typebox";

export const SessionHistorySchema = Type.Object({ entries: Type.Array(Type.Object({
  id: Type.Number(), kind: Type.String(), reset: Type.Boolean(),
  archive: Type.Optional(Type.Object({ label: Type.String(), at: Type.Number() })),
  messages: Type.Array(Type.Object({ role: Type.String(), text: Type.String(), toolName: Type.Optional(Type.String()) })),
})), next: Type.Optional(Type.String()) });

export const SubagentConversationSchema = Type.Object({
  ...SessionHistorySchema.properties,
  entries: Type.Array(Type.Object({
    ...SessionHistorySchema.properties.entries.items.properties,
    messages: Type.Array(Type.Object({
      role: Type.String(), text: Type.String(), at: Type.Optional(Type.Number()),
      toolName: Type.Optional(Type.String()), isError: Type.Optional(Type.Boolean()),
      toolCalls: Type.Optional(Type.Array(Type.Object({ id: Type.String(), name: Type.String(), arguments: Type.String() }))),
    })),
  })),
  status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("failed"), Type.Literal("cancelled")]),
  summary: Type.String(), syncedAt: Type.Number(),
});
export type SubagentConversation = Static<typeof SubagentConversationSchema>;
