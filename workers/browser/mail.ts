import { Type } from "typebox";
import { $, el } from "./dom";
import { adminFetch, ApiError, readApi, readToken, writeToken } from "./api";
import { bjTime, showLogin } from "./app";
import { MailDetail, MailPage, MailSettings, MailSummary } from "../src/mail/model";

const states: Record<string, string> = { received: "收件", sent: "已提交发送", preparing: "正在归档", unknown: "发送结果待核实", rejected: "发送被拒绝" };
const errors: Record<string, string> = {
  mail_address_taken: "该地址已有邮件路由，请换一个名称。",
  mail_route_permission: "Cloudflare 拒绝创建路由，请检查该域的路由令牌权限。",
  mail_route_unavailable: "未能确认 Cloudflare 邮件路由，请检查域名接入后重试。",
  mail_unconfigured: "请先配置收发信域名和路由令牌。",
  mail_archive_unavailable: "邮件归档暂时不可用，请稍后重试。",
  mail_key_conflict: "发送标识已用于另一封邮件，请核对已发送记录。",
  mail_address_too_long: "完整邮箱地址最多 90 个字符，请缩短名称。",
  mail_invalid_reply: "这封来信无法按原邮件回复，请另写一封邮件。",
  mail_invalid: "请检查发件地址、收件地址和邮件主题。",
};
let session = 0, listVersion = 0, detailVersion = 0, settingsVersion = 0;
let next: number | null = null;
let reply: { id: string; to: string } | undefined;
let pending: { key: string; signature: string } | undefined;
const state = (text: string) => { $("mail-state").textContent = text; };
function failure(error: unknown) {
  if (readToken()) state((error instanceof ApiError && errors[error.body?.error ?? ""]) || "请求未完成，请刷新邮箱查看最新状态。");
}
function resetDraft() {
  reply = undefined;
  pending = undefined;
  $("mail-send").reset();
  $("mail-compose").open = false;
}
async function download(id: string) {
  const token = readToken(), epoch = session;
  if (!token) return;
  const response = await adminFetch("/admin/mail/messages/" + id + "/raw");
  if (response.status === 401) { writeToken(null); showLogin("口令无效或已失效，请重新输入"); return; }
  if (!response.ok) throw new Error("download_failed");
  const url = URL.createObjectURL(await response.blob());
  if (epoch === session) el("a", { href: url, download: id + ".eml" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function detail(id: string) {
  const version = ++detailVersion;
  try {
    const {message, text, attachments} = await readApi(MailDetail, "GET", "/admin/mail/messages/" + id, undefined, () => version === detailVersion);
    const actions = [el("button", { type: "button", className: "btn", text: "下载邮件原件（.eml）", onclick: () => void download(id).catch(failure) })];
    if (message.status === "received" && message.replyTo) actions.push(el("button", { type: "button", className: "btn", text: "回复来信", onclick: () => {
      reply = { id, to: message.replyTo };
      $("mail-to").value = message.replyTo;
      $("mail-subject").value = "Re: " + message.subject;
      $("mail-compose").open = true;
      $("mail-text").focus();
    } }));
    const contents = [el("h3", { text: message.subject || "（无主题）" }), el("p", { text: message.sender + " → " + message.recipient }),
      el("pre", { className: "profile-text", text })];
    if (attachments.length) contents.push(el("p", { className: "muted small", text: "原件包含附件 · " + attachments.join("、") }));
    contents.push(el("div", { className: "row" }, actions));
    $("mail-detail").replaceChildren(...contents);
  } catch (error) { if (version === detailVersion) failure(error); }
}
async function list(older = false) {
  const address = $("mail-address").value, version = ++listVersion;
  if (!older) {
    ++detailVersion;
    $("mail-list").replaceChildren();
    $("mail-detail").replaceChildren();
    $("mail-more").hidden = true;
    next = null;
  }
  if (!address) return;
  const query = new URLSearchParams({ mailbox: address });
  if (older && next) query.set("before", String(next));
  try {
    const page = await readApi(MailPage, "GET", "/admin/mail/messages?" + query, undefined, () => version === listVersion);
    if (!older && !page.messages.length) $("mail-list").textContent = "暂无邮件";
    for (const m of page.messages) $("mail-list").append(el("button", { type: "button", className: "btn", onclick: () => void detail(m.id),
      text: [bjTime(m.at), states[m.status] || m.status, m.status === "received" ? m.sender : m.recipient, m.subject || "（无主题）"].join(" · ") }));
    next = page.next;
    $("mail-more").hidden = !next;
  } catch (error) { if (version === listVersion) failure(error); }
}
export async function loadMail(select?: string) {
  const version = ++settingsVersion;
  try {
    const data = await readApi(MailSettings, "GET", "/admin/mailboxes", undefined, () => version === settingsVersion);
    $("mail-domain").textContent = data.domain ? "@" + data.domain : "";
    $("mail-create-button").disabled = !data.configured;
    state(data.configured ? "" : "创建前请按部署指南配置邮件域名、Zone ID、路由令牌和发信绑定。");
    const old = $("mail-address").value;
    $("mail-address").replaceChildren(...data.addresses.map(address => el("option", {value: address, text: address})));
    if (data.addresses.includes(select ?? old)) $("mail-address").value = select ?? old;
    if ($("mail-address").value !== old) resetDraft();
    $("mail-inbox").hidden = !data.addresses.length;
    $("mail-create-disclosure").open = !data.addresses.length;
    await list();
  } catch (error) { if (version === settingsVersion) failure(error); }
}
export function initMail() {
  $("mail-create").onsubmit = async event => {
    event.preventDefault();
    const epoch = session, button = $("mail-create-button"); button.disabled = true;
    try {
      const { address } = await readApi(Type.Object({ address: Type.String() }), "POST", "/admin/mailboxes", { local: $("mail-local").value.trim().toLowerCase() }, () => epoch === session);
      await loadMail(address);
      if (epoch === session) state("邮箱已就绪 · " + address);
    } catch (error) { if (epoch === session) failure(error); }
    finally { if (epoch === session) button.disabled = false; }
  };
  $("mail-send").onsubmit = async event => {
    event.preventDefault();
    const epoch = session, button = $("mail-send-button"); button.disabled = true;
    const draft = { from: $("mail-address").value, to: $("mail-to").value.trim(), subject: $("mail-subject").value,
      text: $("mail-text").value, replyToId: reply?.to.toLowerCase() === $("mail-to").value.trim().toLowerCase() ? reply.id : undefined };
    const signature = JSON.stringify(draft);
    if (pending?.signature !== signature) pending = { key: crypto.randomUUID(), signature };
    try {
      const sent = await readApi(MailSummary, "POST", "/admin/mail/send", { ...draft, idempotencyKey: pending.key }, () => epoch === session);
      if (sent.status === "sent") resetDraft();
      if (sent.status === "rejected") pending = undefined;
      await list();
      if (epoch === session) state(states[sent.status] || sent.status);
    } catch (error) { if (epoch === session) failure(error); }
    finally { if (epoch === session) button.disabled = false; }
  };
  $("mail-address").onchange = () => { resetDraft(); void list(); };
  $("mail-refresh").onclick = () => void loadMail();
  $("mail-more").onclick = () => void list(true);
  document.addEventListener("joule-logout", () => {
    ++session; ++settingsVersion; ++listVersion; ++detailVersion;
    resetDraft(); state(""); $("mail-address").replaceChildren(); $("mail-detail").replaceChildren(); $("mail-list").replaceChildren();
    $("mail-inbox").hidden = true; $("mail-send-button").disabled = false;
  });
}
