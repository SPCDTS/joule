import { $, bjTime, input, el, fail, loadHealth, pill, show, time } from "./app";
import { accessCell, accessEmpty, accessRun } from "./access-common";
import { initPermissions, loadAccessGrants } from "./permissions";
import { readApi } from "./api";
import {
  PersonaSchema, PersonaSavedSchema, OpsSchema, OpsSavedSchema,
  AlertsSchema, AlertActionResultSchema, DiagLogsSchema, DeliveriesSchema, ReconciledSchema,
  type Persona, type OpsSnapshot, type MaintenanceOverride,
} from "./integration-contracts";
import { listPager, paginateChildren, renderListPager } from "./pagination";
import { cs } from "./console";
import { openExecutions } from "./executions";

type PageState = { cursor: string | undefined; history: Array<string | undefined>; version: number };
type DiagPageState = { before: number | undefined; history: Array<number | undefined>; version: number; expanded: Set<string> };
export const accessState: {
  persona: Persona | null;
  ops: OpsSnapshot | null;
  overrides: Record<string, MaintenanceOverride>;
  alerts: PageState;
  deliveries: PageState;
  diag: DiagPageState;
} = {
  persona: null,
  ops: null,
  overrides: {},
  alerts: { cursor: undefined, history: [], version: 0 },
  deliveries: { cursor: undefined, history: [], version: 0 },
  diag: { before: undefined, history: [], version: 0, expanded: new Set() },
};
export const accessLimitNames: Array<keyof OpsSnapshot["value"]["sendLimits"]>=["perChatMinute","perChatHour","chatBreakerMinutes","globalMinute","globalBreakerMinutes"];
export const accessRetentionNames: Array<Exclude<keyof MaintenanceOverride,"consolidate">>=["rawDays","rawHardMaxDays","summaryDays","eventsDays"];
export const accessRetentionLabels={rawDays:"原文",rawHardMaxDays:"原文上限",summaryDays:"摘要",eventsDays:"事件"};
export const accessStates: Record<string,string>={queued:"等待发送",sending:"等待回执",sent:"已确认",unknown:"结果不明",failed:"失败",rejected:"已拒绝",panel:"仅面板",pending:"待通知",acked:"已确认",resolved:"已恢复",notice_pending:"恢复通知",notice_queued:"恢复通知",notice_sending:"恢复通知"};
export const accessErrors: Record<string,string>={delivery_evidence_expired:"查证资料已到期",delivery_source_revoked:"原始输入或权限已失效",session_generation_revoked:"会话已切换",owner_alert_disabled:"owner 告警已关闭",delivery_operation_expired:"操作已过期"};
export async function loadAccessPersona(){
  const value=await readApi(PersonaSchema,"GET","/admin/persona");accessState.persona=value;
  $("access-persona").value=value.text;$("access-persona-revision").textContent="修订 "+value.revision.slice(0,8);$("access-persona-save").disabled=false;
}
export function renderAccessOverrides(){
  const body=$("access-overrides");body.replaceChildren();
  for(const [thread,value] of Object.entries(accessState.overrides)){
    const parts=accessRetentionNames.filter(name=>value[name]!==undefined).map(name=>accessRetentionLabels[name]+" "+value[name]+" 天");
    if(value.consolidate!==undefined)parts.push("整理"+(value.consolidate?"开启":"关闭"));
    const remove=el("button",{type:"button",className:"btn compact",text:"移除"});remove.addEventListener("click",()=>{delete accessState.overrides[thread];renderAccessOverrides();});
    body.append(el("tr",{},[accessCell(thread),accessCell(parts.join("，")||"沿用全局"),el("td",{},[remove])]));
  }
  if(!Object.keys(accessState.overrides).length)accessEmpty("access-overrides",3,"全部会话沿用全局默认");
  paginateChildren($("access-overrides"));
}
export async function loadAccessOps(){
  const snapshot=await readApi(OpsSchema,"GET","/admin/ops-settings"),value=snapshot.value;accessState.ops=snapshot;accessState.overrides=structuredClone(value.threads);
  for(const name of accessLimitNames)input("access-limit-"+name).value=String(value.sendLimits[name]);
  for(const name of accessRetentionNames)input("access-default-"+name).value=String(value.defaults[name]);
  $("access-default-consolidate").checked=value.defaults.consolidate;$("access-alert-owner").checked=value.alertOwner;
  $("access-alert-throttle").value=String(value.alertThrottleMinutes);$("access-owner-throttle").value=String(value.ownerAlertThrottleMinutes);
  $("access-ops-revision").textContent="修订 "+snapshot.revision.slice(0,8);$("access-ops-save").disabled=false;renderAccessOverrides();
}
export async function accessPage<T extends {next?:string}>(kind: "alerts"|"deliveries",load: (path:string)=>Promise<T>,render: (data:T)=>void,reset=false){
  const state=accessState[kind],version=++state.version,epoch=cs.epoch;
  for(const button of listPager($(`access-${kind}`)).querySelectorAll("button"))button.disabled=true;
  if(reset){state.cursor=undefined;state.history=[];}
  const data=await load("/admin/"+kind+(state.cursor?"?cursor="+encodeURIComponent(state.cursor):""));
  if(version!==state.version||epoch!==cs.epoch)return;
  render(data);
  renderListPager($(`access-${kind}`),state.history.length+1,!!data.next,
    ()=>{state.cursor=state.history.pop();accessPage(kind,load,render).catch(fail);},
    ()=>{state.history.push(state.cursor);state.cursor=data.next;accessPage(kind,load,render).catch(fail);});
}
export async function loadAccessAlerts(reset=false){
  return accessPage("alerts",path=>readApi(AlertsSchema,"GET",path),data=>{
  const body=$("access-alerts");body.replaceChildren();
  for(const alert of data.alerts){
    const at = alert.lastSeenAt ?? alert.updatedAt;
    const isRecovery = alert.status.startsWith("notice_") || alert.message.startsWith("[恢复通知]");
    const occ = alert.occurrences ?? 1;
    const timeCell = el("td", { className: "mono" }, [
      el("span", { text: bjTime(at) + " / " + alert.scope }),
      ...(occ > 1 ? [el("span", { className: "pill neutral", text: `×${occ}` })] : []),
    ]);
    const statusLabel = isRecovery
      ? "恢复通知"
      : (accessStates[alert.status] || alert.status) + (alert.closedAt && alert.status !== "resolved" ? " · 已恢复" : "");
    const statusTone = isRecovery || alert.closedAt ? "ok" : alert.ackedAt ? "warn" : "bad";
    const statusCell = el("td", {}, [
      pill(statusLabel, statusTone),
      ...(alert.ackedAt && !alert.closedAt ? [el("div", { className: "muted small mono", text: "确认于 " + bjTime(alert.ackedAt) })] : []),
    ]);
    const actions = el("td");
    if (!alert.closedAt && alert.id) {
      const alertId = alert.id;
      const row = el("div", { className: "row" });
      if (!alert.ackedAt) {
        const ackBtn = el("button", { type: "button", className: "btn compact", text: "确认" });
        ackBtn.addEventListener("click", () => accessRun(ackBtn, async () => {
          await readApi(AlertActionResultSchema, "POST", `/admin/alerts/${encodeURIComponent(alertId)}/ack`);
          await loadAccessAlerts();
          void loadHealth().catch(() => {});
          show("告警已确认", "info");
        }));
        row.append(ackBtn);
      }
      const resolveBtn = el("button", { type: "button", className: "btn compact", text: "关闭" });
      resolveBtn.addEventListener("click", () => accessRun(resolveBtn, async () => {
        await readApi(AlertActionResultSchema, "POST", `/admin/alerts/${encodeURIComponent(alertId)}/resolve`);
        await loadAccessAlerts();
        void loadHealth().catch(() => {});
        show("告警已关闭", "info");
      }));
      row.append(resolveBtn);
      actions.append(row);
    } else {
      actions.textContent = "-";
    }
    body.append(el("tr", {}, [timeCell, accessCell(alert.origin === "web" ? "网页（仅面板）" : "QQ"), accessCell(alert.message), statusCell, actions]));
  }
  if(!data.alerts.length)accessEmpty("access-alerts",5);
  },reset);
}

export async function loadDiagLogs(reset = false) {
  const diag = accessState.diag, version = ++diag.version, epoch = cs.epoch;
  if (reset) {
    diag.before = undefined;
    diag.history = [];
    diag.expanded.clear();
  }
  const p = new URLSearchParams({ limit: "50" });
  const level = input("diag-level").value;
  const subsystem = input("diag-subsystem").value;
  const thread = input("diag-thread").value.trim();
  const code = input("diag-code").value.trim();
  const event = input("diag-event").value.trim();
  const fp = input("diag-fingerprint").value.trim();
  if (level) p.set("level", level);
  if (subsystem) p.set("subsystem", subsystem);
  if (thread) p.set("thread", thread);
  if (code) p.set("code", code);
  if (event) p.set("event", event);
  if (fp) p.set("fingerprint", fp);
  if (diag.before !== undefined) p.set("before", String(diag.before));

  const body = $("diag-logs");
  body.replaceChildren(el("tr", {}, [el("td", { colspan: 5, className: "muted", text: "正在载入…" })]));
  const page = await readApi(DiagLogsSchema, "GET", "/admin/logs?" + p);
  if (version !== diag.version || epoch !== cs.epoch) return;

  body.replaceChildren();
  const renderRows = () => {
    body.replaceChildren();
    if (!page.logs.length) {
      accessEmpty("diag-logs", 5, "当前筛选条件下没有诊断日志");
      return;
    }
    for (const log of page.logs) {
      const key = String(log.seq ?? `${log.at}:${log.event}:${log.fingerprint ?? ""}`);
      const expanded = diag.expanded.has(key);
      const fpBtn = log.fingerprint
        ? el("button", {
            type: "button",
            className: "diag-fp-chip",
            title: "按此指纹筛选",
            text: log.fingerprint,
            onclick: () => {
              input("diag-fingerprint").value = log.fingerprint!;
              void loadDiagLogs(true).catch(fail);
            },
          })
        : null;
      const metaLine = el("div", { className: "diag-site-line" }, [
        log.code ? el("span", { className: "mono", text: "code=" + log.code }) : null,
        log.site ? el("span", { className: "mono", text: log.site }) : null,
        fpBtn,
      ]);
      const ctxParts = [log.thread, log.actor && log.actor !== "thread" ? log.actor : ""].filter(Boolean).join(" / ");
      const traceLink = log.thread && log.turnId
        ? el("button", {
            type: "button",
            className: "request-link small",
            text: "查看链路 →",
            onclick: () => openExecutions({ thread: log.thread, turn: log.turnId }),
          })
        : null;
      const detailToggle = el("button", {
        type: "button",
        className: "link-btn small",
        text: expanded ? "收起" : "详情",
        onclick: () => {
          if (expanded) diag.expanded.delete(key);
          else diag.expanded.add(key);
          renderRows();
        },
      });
      body.append(el("tr", {}, [
        el("td", { className: "mono", text: bjTime(log.at) }),
        el("td", {}, [
          el("div", { className: "row" }, [
            pill(log.level, log.level === "error" ? "bad" : "warn"),
            log.subsystem ? el("span", { className: "pill neutral", text: log.subsystem }) : null,
          ]),
        ]),
        el("td", {}, [
          el("div", { className: "mono", text: log.event }),
          metaLine,
        ]),
        el("td", {}, [
          ctxParts ? el("span", { className: "mono small", text: ctxParts }) : el("span", { className: "muted small", text: "-" }),
          ...(traceLink ? [el("div", {}, [traceLink])] : []),
        ]),
        el("td", {}, [detailToggle]),
      ]));
      if (expanded) {
        body.append(el("tr", { className: "ops-detail-row" }, [
          el("td", { colspan: 5 }, [
            el("div", { className: "ops-detail-box" }, [
              el("pre", { className: "ops-json", text: JSON.stringify(log, null, 2) }),
            ]),
          ]),
        ]));
      }
    }
  };
  renderRows();

  const prevBtn = $("diag-prev") as HTMLButtonElement;
  const nextBtn = $("diag-next") as HTMLButtonElement;
  prevBtn.disabled = diag.history.length === 0;
  nextBtn.disabled = page.next === undefined;
  prevBtn.onclick = () => {
    diag.before = diag.history.pop();
    void loadDiagLogs(false).catch(fail);
  };
  nextBtn.onclick = () => {
    if (page.next === undefined) return;
    diag.history.push(diag.before);
    diag.before = page.next;
    void loadDiagLogs(false).catch(fail);
  };
  $("diag-meta").textContent = `第 ${diag.history.length + 1} 页 · 本页 ${page.logs.length} 条`;
}
export async function loadAccessDeliveries(reset=false){
  return accessPage("deliveries",path=>readApi(DeliveriesSchema,"GET",path),data=>{
  const body=$("access-deliveries");body.replaceChildren();
  for(const delivery of data.deliveries){
    const actions=el("td");
    if(delivery.state==="unknown"&&delivery.error!=="delivery_evidence_expired"){
      const reconcile=el("button",{type:"button",className:"btn compact",text:"读取历史查证"});
      reconcile.addEventListener("click",()=>accessRun(reconcile,async()=>{
        const result=await readApi(ReconciledSchema,"POST","/admin/deliveries/"+encodeURIComponent(delivery.id)+"/reconcile");await loadAccessDeliveries();
        show(result.state==="sent"?"已通过历史记录确认发送":"尚无可靠证据，继续保留结果不明状态","info");
      }));actions.append(reconcile);
    }
    body.append(el("tr",{},[accessCell(time(delivery.createdAt)+" / "+delivery.id),accessCell(accessStates[delivery.state]||delivery.state),accessCell(delivery.messageId||(delivery.error?(accessErrors[delivery.error]||delivery.error):"")||"-"),actions]));
  }
  if(!data.deliveries.length)accessEmpty("access-deliveries",4);
  },reset);
}
export async function loadAccess(){
  await Promise.all([loadAccessGrants(),loadAccessOps(),loadAccessAlerts(true),loadAccessDeliveries(true)]);
  $("access-loaded").textContent="已刷新 "+time(Date.now());
}

export function initAccess() {
  if($("access-panel")){
    $("access-refresh").addEventListener("click",()=>accessRun($("access-refresh"),loadAccess));
    $("access-alerts-refresh").addEventListener("click",()=>accessRun($("access-alerts-refresh"),()=>loadAccessAlerts(true)));
    $("access-deliveries-refresh").addEventListener("click",()=>accessRun($("access-deliveries-refresh"),()=>loadAccessDeliveries(true)));
    $("diag-refresh").addEventListener("click",()=>accessRun($("diag-refresh"),()=>loadDiagLogs(true)));
    $("diag-filters").addEventListener("submit",event=>{event.preventDefault();accessRun($("diag-query"),()=>loadDiagLogs(true));});
    $("access-persona-form").addEventListener("submit",event=>{event.preventDefault();const persona=accessState.persona;if(!persona)return;accessRun($("access-persona-save"),async()=>{
      const result=await readApi(PersonaSavedSchema,"PUT","/admin/persona",{text:$("access-persona").value,expected:persona.revision});
      accessState.persona=result.value;$("access-persona-revision").textContent="修订 "+result.value.revision.slice(0,8);show("人格已保存，下一回合生效","info");
    });});
    initPermissions();
    $("access-override-add").addEventListener("click",()=>{
      const thread=$("access-override-thread").value.trim();if(!/^(owner|(group|private):[1-9][0-9]{4,15})$/.test(thread)){show("会话必须是 owner、group:群号或 private:QQ号","error");return;}
      const value: MaintenanceOverride={};for(const name of accessRetentionNames){const field=input("access-override-"+name);if(field.value.trim()){if(!field.checkValidity()){field.reportValidity();return;}value[name]=Number(field.value);}}
      const consolidate=$("access-override-consolidate").value;if(consolidate)value.consolidate=consolidate==="true";
      accessState.overrides[thread]=value;renderAccessOverrides();
    });
    $("access-ops-form").addEventListener("submit",event=>{event.preventDefault();const ops=accessState.ops;if(!ops)return;accessRun($("access-ops-save"),async()=>{
      const value=structuredClone(ops.value);for(const name of accessLimitNames)value.sendLimits[name]=Number(input("access-limit-"+name).value);
      for(const name of accessRetentionNames)value.defaults[name]=Number(input("access-default-"+name).value);
      value.defaults.consolidate=$("access-default-consolidate").checked;value.alertOwner=$("access-alert-owner").checked;value.alertThrottleMinutes=Number($("access-alert-throttle").value);value.ownerAlertThrottleMinutes=Number($("access-owner-throttle").value);value.threads=structuredClone(accessState.overrides);
      const result=await readApi(OpsSavedSchema,"PUT","/admin/ops-settings",{value,expected:ops.revision});accessState.ops=result.current;$("access-ops-revision").textContent="修订 "+result.current.revision.slice(0,8);show("运维设置已保存","info");
    });});
  }
}
