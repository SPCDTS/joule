import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
export const LocalPart = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9]+(?:[._+-][a-z0-9]+)*$" });
export const ADDRESS_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u;
export const MailAddress = Type.String({ maxLength: 254, pattern: ADDRESS_PATTERN.source });
export const MailId = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const SendDraft = Type.Object({
  from: MailAddress, to: MailAddress, subject: Type.String({ minLength: 1, maxLength: 500, pattern: "^[^\\x00-\\x1f\\x7f]+$" }),
  text: Type.String({ minLength: 1, maxLength: 100_000 }),
  replyToId: Type.Optional(MailId),
  idempotencyKey: Type.String({ minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" }),
}, strict);
export type SendDraft = Static<typeof SendDraft>;
export const MailSummary = Type.Object({
  seq: Type.Integer(), id: MailId, mailbox: Type.String(), sender: Type.String(), recipient: Type.String(),
  replyTo: Type.String(), subject: Type.String(), at: Type.Integer(), status: Type.String(),
});
export type MailSummary = Static<typeof MailSummary>;
export const MailPage = Type.Object({ messages: Type.Array(MailSummary), next: Type.Union([Type.Integer(), Type.Null()]) });
export const MailSettings = Type.Object({ domain: Type.String(), configured: Type.Boolean(), addresses: Type.Array(Type.String()) });
export const MailDetail = Type.Object({ message: MailSummary, text: Type.String(), attachments: Type.Array(Type.String()) });
