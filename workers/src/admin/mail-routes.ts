import { Type } from "typebox";
import type { AdminRoute } from "./route-context";
import { adminJson, API_HEADERS, HttpError, readAdminBody } from "../shared/http";
import { LocalPart, SendDraft } from "../mail/model";
import { readRawMail, readMail } from "../mail/messages";

const statuses: Record<string, number> = { mail_invalid: 400, mail_invalid_reply: 400, mail_address_taken: 409,
  mail_key_conflict: 409, mail_route_unavailable: 502, mail_unconfigured: 503, mail_route_permission: 403,
  mail_archive_unavailable: 503, mail_address_too_long: 400 };
async function mailResponse(work: () => Promise<Response>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof Error && Object.hasOwn(statuses, error.message)) throw new HttpError(statuses[error.message], error.message);
    throw error;
  }
}
export const MAIL_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/mailboxes", handle: async ({env}) => adminJson(await env.EVENTS.getByName("main").mailSettings()) },
  { method: "POST", path: "/admin/mailboxes", handle: async ({env, request}) => {
    const {local} = await readAdminBody(request, Type.Object({local: LocalPart}, {additionalProperties: false}), {maxBytes: 512});
    return mailResponse(async () => adminJson({address: await env.EVENTS.getByName("main").createMailbox(local)}));
  } },
  { method: "GET", path: "/admin/mail/messages", handle: async ({env, url}) => {
    const box = url.searchParams.get("mailbox"), cursor = url.searchParams.get("before");
    const before = cursor === null ? undefined : Number(cursor);
    if (!box || box.length > 254 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw new HttpError(400, "mail_invalid");
    return adminJson(await env.EVENTS.getByName("main").mailList(box, before));
  } },
  { method: "GET", path: /^\/admin\/mail\/messages\/(?<id>[a-f0-9]{64})$/, handle: ({env, params}) => mailResponse(async () => {
    const detail = await readMail(env, params.id);
    if (!detail) throw new HttpError(404, "mail_missing");
    return adminJson(detail);
  }) },
  { method: "GET", path: /^\/admin\/mail\/messages\/(?<id>[a-f0-9]{64})\/raw$/, handle: ({env, params}) => mailResponse(async () => {
    if (!await env.EVENTS.getByName("main").mailMessage(params.id)) throw new HttpError(404, "mail_missing");
    const file = await readRawMail(env, params.id);
    return new Response(file.body, { headers: { ...API_HEADERS, "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="' + params.id + '.eml"', "Content-Security-Policy": "sandbox" } });
  }) },
  { method: "POST", path: "/admin/mail/send", handle: async ({env, request}) => {
    const draft = await readAdminBody(request, SendDraft, {maxBytes: 420_000});
    return mailResponse(async () => adminJson(await env.EVENTS.getByName("main").sendMail(draft)));
  } },
];
