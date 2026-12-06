import { Buffer } from "node:buffer";
import { ADDRESS_PATTERN } from "./email";

export class MimeInputError extends Error {
  constructor() { super("invalid_mime_input"); }
}

export const singleLine = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");

function headerValue(value: string): string {
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new MimeInputError();
  return value;
}

function encodedWords(value: string): string {
  headerValue(value);
  if (/^[\x20-\x7e]*$/u.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (Buffer.byteLength(chunk + char) > 42) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
  return words.join("\r\n ");
}

function addresses(value: string): string {
  headerValue(value);
  return value.split(",").map(item => {
    const trimmed = item.trim();
    const named = /^([^<>]+)\s*<([^<>]+)>$/u.exec(trimmed);
    const address = named?.[2] ?? trimmed;
    const name = named?.[1]?.trim();
    // 保守接受常见邮箱；不支持 quoted local-part、注释、地址组或含逗号的显示名。
    if (address.length > 254 || !ADDRESS_PATTERN.test(address) ||
        (name && (name.length > 200 || /["\\:;()]/u.test(name)))) throw new MimeInputError();
    if (!name) return address;
    return `${/^[\x20-\x7e]*$/u.test(name) ? `"${name}"` : encodedWords(name)} <${address}>`;
  }).join(",\r\n ");
}

export type MailDraft = { to: string; subject: string; text: string };
export type ReplyHeaders = { messageId: string; references: string; subject: string };

export function buildMime(draft: MailDraft, reply?: ReplyHeaders): string {
  const subject = draft.subject || (reply ? `Re: ${headerValue(reply.subject)}` : "");
  const headers = ["MIME-Version: 1.0", `To: ${addresses(draft.to)}`, `Subject: ${encodedWords(subject)}`];
  if (reply) {
    const messageId = headerValue(reply.messageId), references = headerValue(reply.references);
    if (!/^<[^<>\s]+>$/u.test(messageId) || (references && !/^(?:<[^<>\s]+>\s*)+$/u.test(references))) throw new MimeInputError();
    headers.push(`In-Reply-To: ${messageId}`, `References: ${[references, messageId].filter(Boolean).join(" ").replace(/> +</gu, ">\r\n <")}`);
  }
  headers.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
  const body = Buffer.from(draft.text, "utf8").toString("base64").match(/.{1,76}/gu)?.join("\r\n") ?? "";
  return `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
}
