import { $, el } from "./dom";
import { api, readApi, readToken } from "./api";
import { GrantsSchema, PermissionViewSchema, type PermissionView } from "./integration-contracts";
import { accessCell, accessEmpty, accessRun } from "./access-common";
import { paginateChildren } from "./pagination";
import { cs } from "./state";
import { fail, parseList, show, time } from "./ui-utils";

const accessCapLabels: Record<string, string> = { send: "主动发送", schedule: "定时任务", workspace: "本人私聊工作区" };
let refreshSelection: (() => Promise<void>) | undefined;
function refreshPermissionView() { return refreshSelection?.(); }

export async function loadAccessGrants(){
  const data=await readApi(GrantsSchema,"GET","/admin/grants"),body=$("access-grants");body.replaceChildren();
  for(const grant of data.grants){
    const revoke=el("button",{type:"button",className:"btn danger compact",text:"撤销"});
    revoke.addEventListener("click",()=>accessRun(revoke,async()=>{await api("POST","/admin/grants/revoke",{user:grant.user});await loadAccessGrants();show("授权已撤销","info");}));
    const targets=grant.targets.length?grant.targets.join("、"):"无主动发送目标",scopes=grant.scopes===undefined?"任意来源":grant.scopes.length?grant.scopes.join("、"):"无允许来源";
    body.append(el("tr",{},[accessCell(grant.user),accessCell(grant.caps.map(cap=>accessCapLabels[cap] ?? cap).join("、")),accessCell(targets+" / "+scopes),accessCell((grant.expired?"已过期 · ":"")+(grant.expires_at?time(grant.expires_at):"长期")),el("td",{},[revoke])]));
  }
  if(!data.grants.length)accessEmpty("access-grants",5);
  paginateChildren($("access-grants"));
  await refreshPermissionView();
}

function renderPermissions(view: PermissionView) {
  const result = $("permission-result");
  result.replaceChildren(el("strong", { text: view.user + " · " + view.scope }));
  if (view.isOwner) result.append(el("p", {text:"此账号属于 owner。下列为显式授权，主人私聊另有内置权限。"}));
  const row = (label: string, items: string[]) => result.append(el("div", {}, [
    el("strong", {text: label + "　"}), el("span", {text: items.join("、") || "无"}),
  ]));
  row("用户能力", view.caps.map(c => accessCapLabels[c] ?? c));
  if (view.caps.length && view.expiresAt) row("用户授权到期", [time(view.expiresAt)]);
  if (view.caps.includes("send")) row("发送目标", view.targets);
  row("设备", view.devices.map(d => d.id + (d.caps.length ? "（" + d.caps.join("、") + "）" : "")));
  row("可执行技能", view.skills);
  if (!view.mcp.length) row("MCP 服务", []);
  const states: Record<string,string> = { current: "有效", expired: "已到期", stale: "服务配置已变更", disabled: "已停用" };
  for (const g of view.mcp) {
    const details = [states[g.status] ?? g.status, ...g.tools];
    if (g.resources.length) details.push("资源前缀 " + g.resources.join("、"));
    if (g.environments.length) details.push("环境 " + g.environments.join("、"));
    if (g.toolApproval === "required") details.push("写工具需逐次审批");
    if (g.environmentApproval === "required") details.push("环境写操作需逐次审批");
    if (g.expiresAt !== null) details.push(time(g.expiresAt) + " 到期");
    row("MCP · " + g.server, details);
  }
}

let boundDoc: Document | undefined;
export function initPermissions() {
  if (boundDoc === document) return;
  boundDoc = document;
  const form = $("permission-query"), result = $("permission-result");
  let version = 0;
  const clear = () => { version++; refreshSelection = undefined; result.replaceChildren(); };
  form.addEventListener("input", clear);
  document.addEventListener("joule-logout", () => {
    clear();
    $("permission-user").value = "";
    $("permission-group").value = "";
  });
  async function inspect() {
    version++;
    result.replaceChildren();
    const query = new URLSearchParams({user: "qq:" + $("permission-user").value.trim()});
    const group = $("permission-group").value.trim();
    if (group) query.set("scope", "group:" + group);
    const requestVersion = version, epoch = cs.epoch, token = readToken();
    const current = () => version === requestVersion && cs.epoch === epoch && readToken() === token;
    try {
      const view = await readApi(PermissionViewSchema, "GET", "/admin/permissions?" + query, undefined, current);
      if (current()) renderPermissions(view);
    } catch (error) { if (current()) fail(error); }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    refreshSelection = inspect;
    void inspect();
  });
    $("access-grant-restrict").addEventListener("change",()=>{$("access-grant-scopes").disabled=!$("access-grant-restrict").checked;});
    $("access-grant-form").addEventListener("submit",event=>{event.preventDefault();const form=$("access-grant-form");accessRun(form.querySelector('button[type="submit"]'),async()=>{
      const user=$("access-grant-user").value.trim(),caps=[];if($("access-grant-send").checked)caps.push("send");if($("access-grant-schedule").checked)caps.push("schedule");
      if($("access-grant-workspace").checked)caps.push("workspace");
      if(!caps.length){show("至少选择一项授权能力","error");return;}
      const input: {user:string;caps:string[];targets:string[];scopes?:string[];expires_in_hours?:number}={user:user.startsWith("qq:")?user:"qq:"+user,caps,targets:parseList($("access-grant-targets").value)};
      if($("access-grant-restrict").checked)input.scopes=parseList($("access-grant-scopes").value);
      if($("access-grant-hours").value.trim())input.expires_in_hours=Number($("access-grant-hours").value);
      await api("POST","/admin/grants",input);await loadAccessGrants();show("授权已保存","info");
    });});
}
