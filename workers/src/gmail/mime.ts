import { Type, type Static } from "typebox";
import { htmlText } from "../shared/html";
import { buildMime as buildRawMime, MimeInputError, singleLine, type MailDraft, type ReplyHeaders } from "../shared/mime";
import { GmailError } from "./http";

const Header = Type.Object({ name: Type.String(), value: Type.String() });
const Part = Type.Cyclic({
  Part: Type.Object({
    mimeType: Type.Optional(Type.String()), filename: Type.Optional(Type.String()), headers: Type.Optional(Type.Array(Header)),
    body: Type.Optional(Type.Object({ data: Type.Optional(Type.String()), size: Type.Optional(Type.Number()), attachmentId: Type.Optional(Type.String()) })),
    parts: Type.Optional(Type.Array(Type.Ref("Part"))),
  }),
}, "Part");
export const MessageSchema = Type.Object({
  id: Type.String({ minLength: 1 }), threadId: Type.String({ minLength: 1 }), snippet: Type.Optional(Type.String()),
  internalDate: Type.Optional(Type.String()), labelIds: Type.Optional(Type.Array(Type.String())), payload: Type.Optional(Part),
});
export type GmailMessage = Static<typeof MessageSchema>;
type MessagePart = NonNullable<GmailMessage["payload"]>;

export function header(message: GmailMessage, name: string): string {
  return message.payload?.headers?.find(item => item.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}
export { singleLine, type MailDraft };
export function buildMime(draft: MailDraft, reply?: ReplyHeaders): string {
  try { return buildRawMime(draft, reply); }
  catch (error) {
    if (error instanceof MimeInputError) throw new GmailError("input");
    throw error;
  }
}

const BODY_CHARS = 8000;
export function renderMessage(message: GmailMessage): string {
  const plain: string[] = [], html: string[] = [], attachments: string[] = [];
  function visit(part: MessagePart): void {
    const attachment = !!part.filename || !!part.headers?.some(item => item.name.toLowerCase() === "content-disposition" && /^attachment\b/iu.test(item.value));
    if (attachment || part.body?.attachmentId) {
      attachments.push(`${singleLine(part.filename || "（无文件名）")} | ${part.body?.size ?? 0} bytes`);
      return;
    }
    if (part.body?.data) {
      const text = Buffer.from(part.body.data, "base64url").toString("utf8");
      if (part.mimeType === "text/plain") plain.push(text);
      else if (part.mimeType === "text/html") html.push(htmlText(text));
    }
    for (const child of part.parts ?? []) visit(child);
  }
  if (message.payload) visit(message.payload);
  const chars = [...(plain.length ? plain : html).join("\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")];
  const body = chars.length > BODY_CHARS ? `${chars.slice(0, BODY_CHARS).join("")}\n[正文已截断，原文 ${chars.length} 字]` : chars.join("");
  return [
    `id: ${singleLine(message.id)}`, `threadId: ${singleLine(message.threadId)}`,
    ...["From", "To", "Cc", "Date", "Subject"].map(name => `${name}: ${singleLine(header(message, name))}`),
    "", body || "（无可读取正文）", "", "附件（不下载）：", ...attachments.length ? attachments : ["（无）"],
  ].join("\n");
}
