import { ensureChat, ensureExecutions, ensureSessions, prefetchView, scheduleIdlePrefetch } from "./lazy";
import { runtimeHooks } from "./console-hooks";
import * as C from "./request-contracts";
import { adminDownload, readApi } from "./api";
import { input, svgEl } from "./dom";
import { $, ApiError, api, bjTime, duration, el, fail, pill, readToken, refresh, state, threadLabel, time } from "./app";
import { listPages } from "./pagination";
import { isLiveConnected, startLive, stopLive } from "./live";
import { currentManagementSubtab, loadManagement, managementPages, showManagement } from "./management";
import { isSpecialHash, parseNavHash, syncNavHash } from "./nav-state";
import type { Static } from "typebox";
export interface ConsoleState {
  view: string; until: number; requestVersion: number; detailVersion: number;
  chat: C.ChatTarget; chatVersion: number; fingerprint: string; timer: number | undefined; resizeTimer?: number; sending: boolean; epoch: number;
  pending: Static<typeof C.PendingChat> | null; chatActive: boolean; requestActive: boolean; chatLoading: boolean; chatPendingReload: boolean;
  messages: Map<string, C.ChatMessage>; progress: Map<string, C.TurnProgress>;
  chatAfter: number | null; chatRevision?:number;
  chart?: { u: C.Usage; since: number; until: number }; awaitingInput?: string | null; locateTurn?: string | null;
}
export const cs: ConsoleState = { view:"usage", until:Date.now(), requestVersion:0, detailVersion:0,
  chat:{kind:"thread",thread:"owner"}, chatVersion:0, fingerprint:"", timer:undefined, sending:false, epoch:0, pending:null,
  chatActive:false,requestActive:false,chatLoading:false,chatPendingReload:false,messages:new Map(),progress:new Map(),chatAfter:null };
export const nf = (n: unknown) => typeof n === "number" ? n.toLocaleString("zh-CN") : "—";
export const compact = (n: number) => n>=1e6?(n/1e6).toFixed(1)+"M":n>=1000?(n/1000).toFixed(1)+"k":nf(n);
export const statuses: Record<string, string>={running:"进行中",done:"完成",error:"错误",aborted:"已取消",interrupted:"采集未完成",queued:"排队 / 执行中",failed:"失败"};
export const purposes: Record<string, string>={conversation:"主会话",background:"记忆与维护",subagent:"子任务",compaction:"上下文压缩"};
export const requestPill=(s: string)=>pill(statuses[s]||s,s==="done"?"ok":s==="running"||s==="queued"?"warn":"bad");
export function choices(id: string, values: (string | {key: string; name?: string})[], first: string){
  const node=input(id),selected=node.value;
  node.replaceChildren(el("option",{value:"",text:first}),...values.map(v=>el("option",{value:typeof v === "string" ? v : v.key,text:typeof v === "string" ? v : v.name || v.key})));
  node.value=values.some(v=>(typeof v === "string" ? v : v.key)===selected)?selected:"";
}
const percent = (n: number | null | undefined) => typeof n === "number" ? (n * 100).toFixed(1) + "%" : "—";

export function scheduleUsagePoll() {
  clearTimeout(cs.timer); cs.timer = undefined;
  if (document.hidden || !readToken()) return;
  if (cs.view === "usage" && cs.requestActive) cs.timer = setTimeout(() => { cs.until = Date.now(); loadUsage().catch(fail); }, isLiveConnected() ? 15000 : 5000);
}

export function renderConsoleThreads(){
  const threads=state.overview&&state.overview.threads||[{key:"owner",name:"主人会话"}];
  choices("req-thread",threads.map(t=>({key:t.key,name:t.name||threadLabel(t.key)})),"全部会话");
  const list=$("known-threads-list");
  list.replaceChildren(...threads.map(t=>el("option",{value:t.key,text:t.name?`${t.name} (${t.key})`:t.key})));
  if (cs.view === "chat") runtimeHooks.renderChatNavigation?.(threads);
}
const chatDrafts=new Map<string,string>();
export function renderChatHeader(){
  const target=cs.chat,child=target.kind==="subagent",name=threadLabel(target.thread);
  $("chat-title").textContent=child?(target.summary||"子 agent "+target.id.slice(0,6)):name;
  $("chat-subtitle").textContent=child?name+" / 子 agent "+target.id.slice(0,6)+" · 只读会话":"共享上下文 · 网页发言只回复网页";
  $("chat-form").hidden = child;
  const menu = $("chat-actions-content");
  const threadActions = menu.querySelector("ui-menu-group");
  if (child) threadActions?.remove();
  else if (!threadActions) menu.append($("chat-thread-actions").content.cloneNode(true));
  $("chat-older").hidden=!child;$("chat-parent").hidden=!child;
}
let chatDisclosures: Array<() => void> = [];
function selectChat(target:C.ChatTarget){
  ($("chat-actions") as { api?: { close(): void } }).api?.close();
  if (window.matchMedia("(max-width: 820px)").matches) {
    const navigation = $("chat-navigation-disclosure") as HTMLElement & { api?: { close(): void; focus(): void } };
    const restoreFocus = navigation.contains(document.activeElement);
    navigation.api?.close();
    if (restoreFocus) navigation.api?.focus();
  }
  if(cs.chat.kind==="thread"&&!cs.pending)chatDrafts.set(cs.chat.thread,$("chat-input").value);
  clearTimeout(cs.timer);cs.chat=target;cs.chatVersion++;runtimeHooks.resetChatTrace?.();runtimeHooks.resetContextMonitor?.();runtimeHooks.expandChatThread?.(target.thread);
  $("chat-messages").replaceChildren(el("div",{className:"empty-state",text:"正在载入对话…"}));$("chat-state").textContent="正在载入…";
  $("chat-input").value="";cs.pending=null;
  if(target.kind==="thread"){restorePending();if(!cs.pending)$("chat-input").value=chatDrafts.get(target.thread)||"";}
  renderChatHeader();renderConsoleThreads();if(cs.view==="chat")void ensureChat().then(()=>runtimeHooks.loadChat?.()).catch(fail);
}
export function chooseChat(key:string){selectChat({kind:"thread",thread:key});}
export function chooseSubagent(thread:string,id:string,summary:string){
  selectChat({kind:"subagent",thread,id,summary});
  if(cs.view!=="chat")consoleView("chat");
  $("chat-title").scrollIntoView({block:"nearest"});
}
function renderInspector(open: boolean) {
  $("chat-inspector").hidden = !open;
  if (open) void ensureChat().then(() => runtimeHooks.setContextMonitorExpanded?.(true));
  else runtimeHooks.setContextMonitorExpanded?.(false);
}
export function consoleView(view: string, subtab?: string, options?: { fromHistory?: boolean }){
  const changedView = cs.view !== view;
  const resolvedSubtab = subtab ?? currentManagementSubtab(view);
  if (!options?.fromHistory && readToken()) syncNavHash(view, resolvedSubtab, changedView);
  if(changedView){
    clearTimeout(cs.timer);runtimeHooks.stopTopology?.();runtimeHooks.clearRequestDetail?.();cs.requestVersion++;
    if(cs.view==="chat"){
      ($("chat-actions") as { api?: { close(): void } }).api?.close();
      cs.chatVersion++;cs.chatLoading=false;
    }
  }
  if(cs.view!=="usage"&&view==="usage")cs.until=Date.now();
  cs.view=view;
  document.querySelectorAll<HTMLElement>("[data-view]").forEach(b=>{if(b.dataset.view===view)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");});
  $("view-requests").hidden=view!=="usage";$("usage-summary").hidden=view!=="usage";$("view-chat").hidden=view!=="chat";
  $("view-executions").hidden=view!=="executions";
  if(view==="executions") void ensureExecutions().then(() => cs.view === "executions" ? runtimeHooks.loadExecutions?.() : undefined).catch(fail);
  showManagement(view, subtab);
  if(view==="chat"){
    if(!$("chat-messages").childElementCount)$("chat-messages").replaceChildren(el("div",{className:"empty-state",text:"正在载入对话…"}));
    void ensureChat().then(() => {
      if (cs.view !== "chat") return;
      for (const sync of chatDisclosures) sync();
      if (cs.chat.kind === "thread") runtimeHooks.expandChatThread?.(cs.chat.thread);
      runtimeHooks.renderChatNavigation?.();
      void runtimeHooks.loadTopology?.(true);
      runtimeHooks.loadChat?.().catch(fail);
      if ($("chat-inspector-toggle").pressed) void runtimeHooks.refreshContextMonitor?.(true);
    }).catch(fail);
  }
  if(view==="usage")loadUsage().catch(fail);
  if(managementPages[view])loadManagement(view).catch(fail);
}
export function resetConsole(){
  stopLive(true);
  runtimeHooks.resetExecutions?.();
  runtimeHooks.resetMemory?.();
  ($("chat-actions") as { api?: { close(): void } }).api?.close();
  ($("chat-inspector-toggle") as { api?: { setPressed(v: boolean): void } }).api?.setPressed(false);
  runtimeHooks.resetContextMonitor?.(true);listPages.clear();runtimeHooks.resetTopology?.();runtimeHooks.resetChatNavigation?.();chatDrafts.clear();
  clearTimeout(cs.timer);cs.timer=undefined;runtimeHooks.clearRequestDetail?.();runtimeHooks.resetChatTrace?.();cs.epoch++;cs.requestVersion++;cs.chatVersion++;cs.detailVersion++;
  runtimeHooks.closeSessionHistory?.();
  $("request-detail").close();$("shortcuts-dialog").close();$("detail-body").replaceChildren();$("chat-messages").replaceChildren();
}
export function startConsole(){if(cs.chat.kind==="thread")restorePending();renderChatHeader();renderConsoleThreads();consoleView(cs.view);startLive();}
function usageParams(){
  const p=new URLSearchParams({since:String(cs.until-Number($("req-range").value)*3600000),until:String(cs.until)});
  for(const [key,id] of [["thread","req-thread"],["model","req-model"],["status","req-status"],["purpose","req-purpose"]])if(input(id).value)p.set(key,input(id).value);
  return p;
}
function formatUsd(cost: number) {
  return "$" + cost.toLocaleString("en-US", cost >= 1
    ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}
function syncUsageResetVisibility() {
  const hasFilters = Boolean(input("req-thread").value || input("req-model").value || input("req-purpose").value || input("req-status").value || $("req-range").value !== "24");
  $("req-reset").hidden = !hasFilters;
}
let modelsExpanded = false;
export async function loadUsage(){
  syncUsageResetVisibility();
  const version=++cs.requestVersion,epoch=cs.epoch,p=usageParams();
  $("request-state").textContent="正在载入…";
  const reqSection = $("view-requests");
  if ($("metric-requests").textContent === "—") reqSection.dataset.loading = "1";
  try{
    const u=await readApi(C.Usage,"GET","/admin/usage?"+p);
    if(version!==cs.requestVersion||epoch!==cs.epoch)return;
    const s=u.summary;cs.requestActive=s.running>0;
    $("metric-requests").textContent=nf(s.requests);$("metric-failures").textContent=s.failed+" 条异常 · "+s.running+" 条进行中";
    $("metric-input").textContent=s.measured?nf(s.inputTokens):"—";$("metric-output").textContent=s.measured?nf(s.outputTokens):"—";
    const reasoning=s.reasoningTokens ?? 0;
    const outputNoteText=reasoning>0?("其中推理 "+nf(reasoning)+" token"):"包含模型推理用量";
    $("metric-output-note").textContent=outputNoteText;$("metric-output-note").title=outputNoteText;
    $("metric-cache").textContent=s.cacheInputTokens?percent(s.cacheRead/s.cacheInputTokens):"—";
    const cacheNoteText=s.cacheMeasured+" / "+s.requests+" 条已上报缓存 · 按输入量加权";
    $("metric-cache-note").textContent=cacheNoteText;$("metric-cache-note").title=cacheNoteText;
    const cost=s.costUsd ?? 0;
    $("metric-cost").textContent=s.measured&&cost>0?formatUsd(cost):(s.measured?"$0.00":"—");
    $("metric-cost-note").textContent="已定价模型汇总";
    $("metric-duration").textContent=duration(s.avgDuration==null?null:Math.round(s.avgDuration));
    const doneCount=s.doneCount ?? s.measured;
    const p50=s.durationP50!=null?duration(Math.round(s.durationP50)):null;
    const p95=s.durationP95!=null?duration(Math.round(s.durationP95)):null;
    const firstEv=s.avgFirstEvent!=null?duration(Math.round(s.avgFirstEvent)):null;
    const ttft=s.avgTtft!=null?duration(Math.round(s.avgTtft)):null;
    const extras=[p50&&p95?`P50 ${p50} / P95 ${p95}`:"",firstEv?`首事件 ${firstEv}`:"",ttft&&ttft!==firstEv?`首字 ${ttft}`:""].filter(Boolean);
    const measuredText=doneCount+" / "+s.requests+" 条已完成"+(extras.length?" · "+extras.join(" · "):"");
    $("metric-measured").textContent=measuredText;$("metric-measured").title=measuredText;
    $("request-state").textContent="更新于 "+time(Date.now());
    choices("req-model",u.choices,"全部模型");drawTokens(u,Number(p.get("since")),Number(p.get("until")));
    const total=s.inputTokens+s.outputTokens;
    const renderModels=()=>{
      const visible=modelsExpanded?u.models:u.models.slice(0,5);
      const items: HTMLElement[]=visible.map(m=>el("div",{className:"model-item"},[
        el("div",{className:"model-name",text:m.model}),el("div",{className:"model-numbers"},[el("strong",{text:compact(m.inputTokens+m.outputTokens)}),el("small",{className:"muted",text:m.requests+" 次调用"+(m.costUsd!=null&&m.costUsd>0?" · "+formatUsd(m.costUsd):"")})]),
        el("div",{className:"meter"},[el("span",{style:"width:"+(total?(m.inputTokens+m.outputTokens)/total*100:0)+"%"})])
      ]));
      if(u.models.length>5){
        items.push(el("button",{
          type:"button",
          className:"btn compact model-more-btn",
          text:modelsExpanded?"收起模型列表":`+${u.models.length-5} 个模型（点击展开）`,
          onclick:()=>{modelsExpanded=!modelsExpanded;renderModels();},
        }));
      }
      if(!u.models.length)items.push(el("p",{className:"muted small",text:"有请求后，这里会显示各模型的用量占比。"}));
      $("model-breakdown").replaceChildren(...items);
    };
    renderModels();
    const maxBytes=u.retention?.maxDetailBytes ?? 128*1024*1024;
    const maxMib=Math.round(maxBytes/(1024*1024));
    $("request-retention").textContent=`元数据最多 ${u.retention?.metadataDays ?? 30} 天 / ${(u.retention?.maxRequests ?? 20000).toLocaleString("zh-CN")} 条，上下文详情最多 ${u.retention?.detailsDays ?? 7} 天 / 总计 ${maxMib} MiB。达到上限会提前清理。`+
      (u.retainedSince?"当前最早记录："+bjTime(u.retainedSince)+"。":"从新版本上线后开始采集。")+"未返回的用量不计入 token 合计。";
    scheduleIdlePrefetch();
  }catch(error){if(version===cs.requestVersion){cs.requestActive=false;$("request-state").textContent="数据载入失败，请刷新重试";}throw error;}finally{if(version===cs.requestVersion){delete reqSection.dataset.loading;scheduleUsagePoll();}}
}
export function refreshUsage(){cs.until=Date.now();loadUsage().catch(fail);}
export function drawTokens(u: C.Usage, since: number, until: number){
  const svg=$("token-chart");svg.replaceChildren();cs.chart={u,since,until};
  const map=new Map(u.series.map(x=>[x.at,x])),bins=[],step=u.bucket;
  for(let at=Math.floor((since+28800000)/step)*step-28800000;at<=until;at+=step)bins.push(map.get(at)||{at,inputTokens:0,outputTokens:0});
  const max=Math.max(3,...bins.map(x=>x.inputTokens+x.outputTokens)),left=48,top=12,width=Math.max(230,svg.clientWidth-64),height=160;
  svg.setAttribute("viewBox","0 0 "+(width+64)+" 210");
  for(let i=0;i<4;i++){const y=top+height-height*i/3;svg.append(svgEl("line",{x1:left,x2:left+width,y1:y,y2:y,stroke:"var(--border)"}),svgEl("text",{x:left-9,y:y+4,"text-anchor":"end"},compact(Math.round(max*i/3))));}
  const cell=width/bins.length,bw=Math.max(2,Math.min(23,cell*.65));
  bins.forEach((b,i)=>{
    const x=left+i*cell+(cell-bw)/2,ih=b.inputTokens/max*height,rawOh=b.outputTokens/max*height,oh=b.outputTokens>0?Math.max(3,rawOh):0,oy=Math.max(top,top+height-ih-oh),g=svgEl("g",{});
    g.append(svgEl("title",{},bjTime(b.at)+" 输入 "+nf(b.inputTokens)+" / 输出 "+nf(b.outputTokens)),svgEl("rect",{x,y:top+height-ih,width:bw,height:ih,fill:"var(--chart-input)",rx:2}),svgEl("rect",{x,y:oy,width:bw,height:oh,fill:"var(--chart-output)",rx:2}));svg.append(g);
    if(i%Math.max(1,Math.ceil(bins.length/(width<400?3:6)))===0)svg.append(svgEl("text",{x:x+bw/2,y:199,"text-anchor":"middle"},step===3600000?bjTime(b.at).slice(-5):bjTime(b.at).slice(0,5)));
  });
  if(!u.summary.measured)svg.append(svgEl("text",{x:left+width/2,y:85,"text-anchor":"middle"},"暂无已返回的 token 用量"));
  $("chart-note").textContent="北京时间 · "+(step===3600000?"每小时":"每天")+"汇总 · "+(u.summary.requests-u.summary.measured)+" 条请求未返回用量";
}
export const pendingKey=()=>"joule:web-pending:"+cs.chat.thread;
export function restorePending(){
  try{const value=JSON.parse(sessionStorage.getItem(pendingKey())||"null");cs.pending=value&&typeof value.requestId==="string"&&typeof value.text==="string"?value:null;}catch{cs.pending=null;}
  if(cs.pending&&typeof cs.pending.text==="string")$("chat-input").value=cs.pending.text;else cs.pending=null;
  $("chat-input").readOnly=!!cs.pending;$("chat-send").textContent=cs.pending?"重试发送":"发送消息";
}
export async function downloadAsset(ref: C.Asset){
  try{
    await adminDownload("/media/assets/"+encodeURIComponent(ref.scope)+"/"+encodeURIComponent(ref.id),ref.name);
  }catch(error){fail(error);}
}
export async function sendChat(event: Event){
  event.preventDefault();if(cs.sending||cs.chat.kind!=="thread")return;
  const thread=cs.chat.thread,text=$("chat-input").value.trim();if(!text)return;
  const current=()=>cs.chat.kind==="thread"&&cs.chat.thread===thread;
  const pending=cs.pending||{requestId:crypto.randomUUID(),text};cs.pending=pending;
  try{sessionStorage.setItem(pendingKey(),JSON.stringify(pending));}catch{}
  cs.sending=true;$("chat-send").disabled=true;$("chat-input").readOnly=true;$("chat-state").textContent="正在提交…";
  try{
    await api("POST","/admin/threads/"+encodeURIComponent(thread)+"/chat",pending);
    if(current()){cs.awaitingInput="web:"+pending.requestId;cs.chatActive=true;}
    chatDrafts.delete(thread);
    try{sessionStorage.removeItem("joule:web-pending:"+thread);}catch{}
    if(current()){cs.pending=null;const inp=$("chat-input");inp.value="";inp.readOnly=false;inp.style.height="";$("chat-send").textContent="发送消息";await ensureChat().then(()=>runtimeHooks.loadChat?.());if(current())inp.focus();}
  }catch(error){
    if(current()){
      const rejected=error instanceof ApiError && error.status>=400 && error.status<500 && error.status!==429;
      if(rejected){cs.pending=null;try{sessionStorage.removeItem(pendingKey());}catch{}$("chat-input").readOnly=false;}
      $("chat-state").textContent=rejected?"消息未提交，请检查后重试。":"发送结果未确认。重试会使用相同编号，避免重复提交。";$("chat-send").textContent=rejected?"发送消息":"重试发送";
    }
    fail(error);
  }finally{cs.sending=false;$("chat-send").disabled=false;runtimeHooks.scheduleConsolePoll?.();}
}

export function initConsole() {
  const narrow = window.matchMedia("(max-width: 820px)");
  chatDisclosures = [];
  for (const id of ["chat-navigation-disclosure", "chat-tools-disclosure"] as const) {
    const disclosure = $(id);
    let mobileOpen = false;
    disclosure.addEventListener("openchange", event => {
      if (narrow.matches) mobileOpen = event.detail.value;
    });
    const syncSize = () => {
      const open = !narrow.matches || mobileOpen;
      const api = (disclosure as { api?: { setOpen(v: boolean): void } }).api;
      if (api) api.setOpen(open);
      else disclosure.toggleAttribute("open", open);
    };
    chatDisclosures.push(syncSize);
    narrow.addEventListener("change", syncSize);
    syncSize();
  }
  window.addEventListener("resize",()=>{clearTimeout(cs.resizeTimer);cs.resizeTimer=setTimeout(()=>{if(cs.chart&&cs.view==="usage")drawTokens(cs.chart.u,cs.chart.since,cs.chart.until);},100);});
  for (const button of document.querySelectorAll<HTMLButtonElement>(".nav-btn[data-view]")) {
    const view = button.dataset.view!;
    button.closest("ui-button")!.addEventListener("action", () => consoleView(view));
    button.addEventListener("click", () => {
      if (typeof customElements === "undefined" || !customElements.get("ui-button")) consoleView(view);
    });
    button.addEventListener("pointerenter", () => prefetchView(view), { passive: true });
    button.addEventListener("focusin", () => prefetchView(view), { passive: true });
  }
  const VIEW_KEYS = ["usage", "executions", "chat", "models", "memory", "operations", "access", "workspace"] as const;
  const shortcutsDialog = $("shortcuts-dialog") as HTMLDialogElement;
  const toggleShortcuts = () => {
    if (shortcutsDialog.open) shortcutsDialog.close();
    else shortcutsDialog.showModal();
  };
  $("shortcuts-btn").addEventListener("click", toggleShortcuts);
  $("shortcuts-close").addEventListener("click", () => shortcutsDialog.close());
  const restoreFromHash = () => {
    if (!readToken() || $("app").hidden || isSpecialHash(location.hash)) return;
    const nav = parseNavHash(location.hash);
    if (nav) consoleView(nav.view, nav.subtab, { fromHistory: true });
    else if (!location.hash && cs.view !== "usage") consoleView("usage", undefined, { fromHistory: true });
  };
  window.addEventListener("popstate", restoreFromHash);
  window.addEventListener("hashchange", restoreFromHash);
  const reloadChatView = () => {
    cs.chatAfter = null;
    void ensureChat().then(() => {
      if (cs.view !== "chat") return;
      void runtimeHooks.loadTopology?.(true);
      void runtimeHooks.refreshContextMonitor?.(true);
      return runtimeHooks.loadChat?.();
    }).catch(fail);
  };
  const refreshCurrentView = () => {
    void refresh();
    if (cs.view === "usage") refreshUsage();
    else if (cs.view === "executions") {
      void ensureExecutions().then(() => cs.view === "executions" ? runtimeHooks.loadExecutions?.() : undefined).catch(fail);
    } else if (cs.view === "chat") reloadChatView();
  };
  document.addEventListener("keydown", e => {
    if (!readToken() || $("app").hidden || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || target.localName === "input" || target.localName === "textarea" || target.localName === "select")) return;
    const openModal = document.querySelector("dialog[open]");
    if (openModal && openModal !== shortcutsDialog) return;
    if (e.key === "?") { e.preventDefault(); toggleShortcuts(); return; }
    if (shortcutsDialog.open) return;
    if (e.key >= "1" && e.key <= "8") { e.preventDefault(); consoleView(VIEW_KEYS[Number(e.key) - 1]!); return; }
    if (e.key === "r") { e.preventDefault(); refreshCurrentView(); }
  });
  ["req-range","req-thread","req-model","req-purpose","req-status"].forEach(id=>$(id).addEventListener("change",refreshUsage));
  $("req-reset").addEventListener("click",()=>{
    $("req-range").value="24";
    for(const id of ["req-thread","req-model","req-purpose","req-status"])input(id).value="";
    refreshUsage();
  });
  $("req-refresh").addEventListener("click",refreshUsage);
  $("usage-executions").addEventListener("click",()=>{
    const criteria = {
      thread:input("req-thread").value,model:input("req-model").value,purpose:input("req-purpose").value,
      status:input("req-status").value,range:input("req-range").value,
    };
    void ensureExecutions().then(()=>runtimeHooks.openExecutions?.(criteria)).catch(fail);
  });
  // 切换父子会话时菜单项会重新挂载，同一会话的在途操作仍需去重。
  const pendingActions = new Map<string, Promise<void>>();
  const chatMenu = $("chat-actions");
  chatMenu.addEventListener("action", event => {
    const target = cs.chat;
    const action = event.detail.value;
    if (action === "executions") {
      const criteria = {thread: target.thread, ...(target.kind === "subagent" ? {actor: target.id} : {})};
      void ensureExecutions().then(()=>runtimeHooks.openExecutions?.(criteria)).catch(fail);
      return;
    }
    if (target.kind !== "thread") return;
    if (action === "history") {
      // 原生对话框关闭时会把焦点交还给 showModal 前聚焦的元素。
      chatMenu.api.close();
      chatMenu.api.focus();
      void ensureSessions().then(() => runtimeHooks.openHistory?.(target.thread)).catch(fail);
      return;
    }
    if (action !== "compact" && action !== "reset") return;
    const key = action + "/" + target.thread;
    let pending = pendingActions.get(key);
    if (!pending) {
      const runAction = () => action === "compact" ? runtimeHooks.compactChat?.(target.thread) : runtimeHooks.resetThread?.(target.thread);
      const ready = action === "compact" ? runtimeHooks.compactChat : runtimeHooks.resetThread;
      pending = (ready ? Promise.resolve(runAction()) : ensureSessions().then(runAction))
        .finally(() => pendingActions.delete(key));
      pendingActions.set(key, pending);
    }
    event.detail.waitUntil(pending);
  });
  $("detail-close").addEventListener("click",()=>{$("request-detail").close();cs.detailVersion++;});
  $("chat-parent").addEventListener("click",()=>chooseChat(cs.chat.thread));
  $("chat-older").addEventListener("click",()=>void ensureChat().then(()=>runtimeHooks.loadSubagentChat?.(true)).catch(fail));
  $("chat-form").addEventListener("submit",sendChat);
  const chatInput=$("chat-input");
  const syncComposerHeight=()=>{chatInput.style.height="auto";chatInput.style.height=Math.min(160,Math.max(48,chatInput.scrollHeight))+"px";};
  chatInput.addEventListener("input",syncComposerHeight);
  chatInput.addEventListener("keydown",e=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();$("chat-form").requestSubmit();}});
  $("chat-reload").addEventListener("click", reloadChatView);
  $("chat-inspector-toggle").addEventListener("pressedchange", event => renderInspector(event.detail.value));
  $("chat-inspector-close").addEventListener("click", () => {
    $("chat-inspector-toggle").api.setPressed(false);
    ($("chat-tools-disclosure").open ? $("chat-inspector-ctx") : $("chat-tools-toggle")).focus();
  });
  document.addEventListener("joule-open-thread", e => {
    if (e instanceof CustomEvent && typeof e.detail === "string" && e.detail) {
      chooseChat(e.detail);
      consoleView("chat");
    }
  });
}
