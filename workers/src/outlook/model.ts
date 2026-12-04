import { Type, type Static } from "typebox";
import { MailAddress, SendDraft } from "../mail/model";

export const MessageId = Type.String({ minLength: 1, maxLength: 1024, pattern: "^[A-Za-z0-9_/+=-]+$" });
const strict = { additionalProperties: false };
export const NewMail = Type.Object({
  to: MailAddress, subject: SendDraft.properties.subject, text: SendDraft.properties.text,
  idempotencyKey: SendDraft.properties.idempotencyKey,
}, strict);
export const Reply = Type.Object({
  replyToId: MessageId, text: SendDraft.properties.text, idempotencyKey: SendDraft.properties.idempotencyKey,
}, strict);
export type Outgoing = Static<typeof NewMail> | Static<typeof Reply>;
export const LoginCallback = Type.Object({
  state: Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }), code: Type.String({ minLength: 1, maxLength: 8192 }),
}, strict);
