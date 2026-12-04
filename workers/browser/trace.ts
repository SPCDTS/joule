import { runtimeHooks } from "./console-hooks";
import { openExecutions } from "./executions";
import { chatCard } from "./chat-cards";
import { refreshContextMonitor } from "./context-monitor";
import { cs, downloadAsset, loadUsage, statuses } from "./console";
import { $, el, fail, readToken, state, time } from "./app";
import * as C from "./request-contracts";
import { ApiError, readApi } from "./api";
import { loadTopology, refreshTopologyAfterTurn } from "./topology";
import { loadSubagentChat, resetSubagentChat } from "./subagent-chat";
import { isLiveConnected } from "./live";
let viewPendingAttempt = 0;
export function resetChatTrace(){resetSubagentChat();cs.fingerprint="";cs.messages.clear();cs.progress.clear();cs.chatAfter=null;cs.chatRevision=undefined;cs.chatActive=false;cs.chatLoading=false;cs.chatPendingReload=false;cs.awaitingInput=null;cs.locateTurn=null;viewPendingAttempt=0;}
export function requestChatReload(){
  if(cs.chatLoading){cs.chatPendingReload=true;return;}
  loadChat().catch(fail);
}
export function scheduleConsolePoll(){
  clearTimeout(cs.timer);cs.timer=undefined;
  if(document.hidden||!readToken())return;
  if(cs.view==="chat"&&cs.chatActive)cs.timer=setTimeout(()=>loadChat().catch(fail),isLiveConnected()?15000:2500);
  if(cs.view==="usage"&&cs.requestActive)cs.timer=setTimeout(()=>{cs.until=Date.now();loadUsage().catch(fail);},isLiveConnected()?15000:5000);
}
async function fetchProgress(thread: string, messages: C.ChatMessage[]) {
  const params = new URLSearchParams();
  for (const turn of new Set(messages.map(m => m.turnId))) if (turn) params.append("turn", turn);
  return params.size ? readApi(C.ChatProgress, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/progress?" + params) : [];
}
export function renderTurnSteps(steps: readonly C.StepItem[], active: boolean): HTMLElement | null {
  if (!steps.length) return null;
  const completed = steps.filter(s => s.status === "done" || s.status === "skipped").length;
  const hasFailed = steps.some(s => s.status === "failed");
  const statusText = hasFailed ? "存在失败步骤" : completed === steps.length ? "已完成" : active ? "执行中" : "等待继续";
  return el("div", { className: "trace-steps", role: "group", "aria-label": "步骤进度 " + completed + "/" + steps.length }, [
    el("div", { className: "trace-steps-head" }, [
      el("span", { className: "trace-steps-count", text: completed + "/" + steps.length + " steps" }),
      el("span", { className: "trace-steps-state", text: statusText }),
    ]),
    el("ul", { className: "trace-steps-list" }, steps.map(step => {
      const paused = step.status === "in_progress" && !active;
      const stateClass = paused ? "paused" : step.status;
      const icon = step.status === "done" ? "✓"
        : step.status === "failed" ? "✕"
        : step.status === "skipped" ? "–"
        : paused ? "‖"
        : step.status === "in_progress" ? "●" : "";
      return el("li", { className: "trace-step is-" + stateClass }, [
        el("span", { className: "trace-step-icon", "aria-hidden": "true", text: icon }),
        el("span", { className: "trace-step-title", text: step.title }),
      ]);
    })),
  ]);
}
function renderTurnGroup(turnId: string, items: C.ChatMessage[], expanded: Set<string | undefined>) {
  const progress = cs.progress.get(turnId);
  const stepsEl = progress ? renderTurnSteps(progress.steps, progress.active) : null;
  const shortId = turnId.replace(/^turn:/, "").slice(0, 10);
  const stepSummary = progress?.steps.length
    ? " · " + progress.steps.filter(s => s.status === "done" || s.status === "skipped").length + "/" + progress.steps.length + " 步"
    : "";
  const body = el("div", { className: "chat-turn-body" });
  let stepsInserted = false;
  for (const m of items) {
    if (stepsEl && !stepsInserted && m.role === "assistant") {
      body.append(stepsEl);
      stepsInserted = true;
    }
    body.append(chatCard(m, m.status ? chatStatus[m.status] || m.status : "", downloadAsset, expanded.has(m.id)));
  }
  if (stepsEl && !stepsInserted) body.append(stepsEl);

  return el("section", { className: "chat-turn" + (progress?.active ? " is-active" : ""), "data-turn": turnId }, [
    el("header", { className: "chat-turn-head" }, [
      el("span", { className: "chat-turn-meta" }, [
        el("span", { className: "chat-turn-badge mono", text: "Turn #" + shortId }),
        el("span", { className: "chat-turn-count", text: items.length + " 条消息" + stepSummary + (progress?.active ? " · 执行中" : "") }),
      ]),
      el("button", {
        className: "request-link chat-turn-link",
        type: "button",
        text: "查看本轮执行链路 →",
        onclick: () => openExecutions({ thread: cs.chat.thread, turn: turnId }),
      }),
    ]),
    body,
  ]);
}
const chatStatus: Record<string,string> = {...statuses,accepted:"对端已入箱（非已读）",duplicate:"对端已入箱（重复投递）",unconfirmed:"未确认入箱",waiting:"等待进入模型"};
export function renderChatMessages(messages:C.ChatMessage[]){
  const list=$("chat-messages"),nearBottom=list.scrollHeight-list.scrollTop-list.clientHeight<100,first=!list.querySelector(".chat-message");
  const expanded = new Set([...list.querySelectorAll<HTMLDetailsElement>("details[data-entry][open]")].map(node => node.dataset.entry));
  const focused = document.activeElement?.matches("#chat-messages details[data-entry] > summary")
    ? document.activeElement.parentElement?.dataset.entry : undefined;
  const turns = new Map<string, C.ChatMessage[]>();
  const blocks: ({ kind: "turn"; turnId: string } | { kind: "message"; msg: C.ChatMessage })[] = [];
  for (const m of messages) {
    if (!m.turnId) { blocks.push({ kind: "message", msg: m }); continue; }
    let bucket = turns.get(m.turnId);
    if (!bucket) { bucket = []; turns.set(m.turnId, bucket); blocks.push({ kind: "turn", turnId: m.turnId }); }
    bucket.push(m);
  }
  const content: HTMLElement[] = blocks.map(block =>
    block.kind === "turn"
      ? renderTurnGroup(block.turnId, turns.get(block.turnId)!, expanded)
      : chatCard(block.msg, block.msg.status ? chatStatus[block.msg.status] || block.msg.status : "", downloadAsset, expanded.has(block.msg.id)),
  );
  list.replaceChildren(...content);
  if (focused) list.querySelector<HTMLElement>("details[data-entry=" + CSS.escape(focused) + "] > summary")?.focus({ preventScroll: true });
  if(!messages.length)list.append(el("div",{className:"empty-state"},[el("strong",{text:"从这里继续对话"}),"网页发言会进入当前会话，QQ 里的上下文仍然保留。"]));
  if(cs.locateTurn){const target=[...list.querySelectorAll<HTMLElement>("section[data-turn]")].find(n=>n.dataset.turn===cs.locateTurn);if(target)target.scrollIntoView({block:"nearest"});else if(nearBottom||first)list.scrollTop=list.scrollHeight;cs.locateTurn=null;}
  else if(nearBottom||first)list.scrollTop=list.scrollHeight;
}
let lastSyncedAt: number | undefined;
let lastProgressOk = true;
export function syncChatStateBanner() {
  if (cs.view !== "chat" || cs.chat.kind !== "thread") return;
  const text = cs.pending
    ? "上次发送结果未确认，重试沿用原编号。"
    : cs.chatActive
      ? (isLiveConnected() ? "本轮执行中，实时推送中…" : "本轮执行中，正在增量更新…")
      : (isLiveConnected() ? "实时推送已连接 · 回复仅显示网页。" : "回复仅显示网页。空闲时停止自动刷新，点击刷新查看新消息。");
  $("chat-state").textContent = text + (lastProgressOk ? "" : " · 步骤进度暂不可用") + (lastSyncedAt ? " · 数据同步于 " + time(lastSyncedAt) : "");
}
export async function loadChat(){
  if(cs.chat.kind==="subagent")return loadSubagentChat();
  if(cs.chatLoading)return;cs.chatLoading=true;
  loadTopology();
  const thread=cs.chat.thread,version=++cs.chatVersion,epoch=cs.epoch,p=new URLSearchParams();
  if(cs.chatAfter!==null){p.set("after",String(cs.chatAfter));if(cs.chatRevision!==undefined)p.set("revision",String(cs.chatRevision));for(const m of cs.messages.values())if(m.status==="queued"||m.status==="waiting")p.append("pending",m.id);}
  try{
    const d=await readApi(C.ChatView,"GET","/admin/threads/"+encodeURIComponent(thread)+"/chat"+(p.size?"?"+p:""));
    viewPendingAttempt=0;
    if((cs.chat.kind!=="thread"||thread!==cs.chat.thread)||version!==cs.chatVersion||epoch!==cs.epoch)return;
    cs.chatRevision=d.revision;
    if(!d.delta)cs.messages.clear();d.messages.forEach(m=>cs.messages.set(m.id,m));
    const messages=[...cs.messages.values()].sort((a,b)=>a.at-b.at||(a.id<b.id?-1:a.id>b.id?1:0)).slice(-100);cs.messages=new Map(messages.map(m=>[m.id,m]));
    cs.chatAfter=messages.at(-1)?.at??null;
    const progress = await fetchProgress(thread,messages).catch(()=>null);
    if((cs.chat.kind!=="thread"||thread!==cs.chat.thread)||version!==cs.chatVersion||epoch!==cs.epoch)return;
    cs.progress=new Map((progress ?? []).map(row=>[row.turnId,row]));
    if(cs.awaitingInput&&cs.messages.has(cs.awaitingInput)&&cs.messages.get(cs.awaitingInput)?.status!=="queued")cs.awaitingInput=null;
    cs.chatActive=!!cs.awaitingInput||!!d.active||[...cs.progress.values()].some(r=>r.active);
    lastProgressOk=progress!==null;
    lastSyncedAt=d.syncedAt;
    $("chat-title").textContent=(state.overview&&state.overview.threads.find(t=>t.key===thread)?.name)||thread;
    syncChatStateBanner();
    const fingerprint=JSON.stringify([messages,progress]);
    if(fingerprint!==cs.fingerprint){if(cs.fingerprint)refreshTopologyAfterTurn();cs.fingerprint=fingerprint;renderChatMessages(messages);}
    void refreshContextMonitor();
  }catch(error){
    if((cs.chat.kind!=="thread"||thread!==cs.chat.thread)||version!==cs.chatVersion||epoch!==cs.epoch)return;
    if(error instanceof ApiError && error.status===503 && error.body?.error==="view_pending" && viewPendingAttempt < 4){
      const delayMs = 1500 * (2 ** viewPendingAttempt);
      viewPendingAttempt++;
      $("chat-state").textContent = "视图数据正在同步，将在 " + (delayMs / 1000).toFixed(1) + "s 后自动重试…";
      clearTimeout(cs.timer);
      cs.timer = setTimeout(() => { if (cs.view === "chat" && cs.chat.kind === "thread" && cs.chat.thread === thread) loadChat().catch(fail); }, delayMs) as unknown as number;
      return;
    }
    throw error;
  }finally{
    if(version===cs.chatVersion){
      cs.chatLoading=false;
      if(cs.chatPendingReload){cs.chatPendingReload=false;void loadChat().catch(fail);}
      else if(!cs.timer) scheduleConsolePoll();
    }
  }
}

export function initTrace() {
  // visibilitychange 已收口至 live.ts 的统一调度入口。
}
Object.assign(runtimeHooks, { loadChat, requestChatReload, scheduleConsolePoll, syncChatStateBanner, resetChatTrace });
