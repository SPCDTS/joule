import { adminDownload, api, ApiError, readApi, readToken } from "./api";
import { expandChatThread, refreshChatChildren, resetChatNavigation, subagentCreatedAt } from "./chat-navigation";
import { $, area, btn, dlg, el, frm } from "./dom";
import { isLiveConnected } from "./live";
import { cs, runtimeHooks } from "./state";
import { G, type Asset, type ChatMessage, type ChatTarget, type StepItem, type SubagentConversation } from "./types";
import { bjTime, bytes, fail, notice, pill, statuses, threadLabel, time } from "./utils";

function inlineProse(text: string): (Node | string)[] {
  const parts: (Node | string)[] = []; let offset = 0;
  for (const m of text.matchAll(/(`([^`\n]+)`|\*\*([^*\n]+)\*\*)/g)) { parts.push(text.slice(offset, m.index), m[2] !== undefined ? el("code", { text: m[2] }) : el("strong", { text: m[3] })); offset = m.index + m[0].length; }
  parts.push(text.slice(offset)); return parts;
}
export function chatProse(text: string): HTMLElement {
  const prose = el("div", { className: "chat-prose" }), lines = text.split(/\r?\n/); let para: string[] = [], list: HTMLOListElement | HTMLUListElement | undefined;
  const endPara = () => { if (para.length) prose.append(el("p", {}, inlineProse(para.join("\n")))); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, item = /^ {0,3}(?:([-*+])|(\d{1,6})[.)])\s+(.+)$/.exec(line);
    if (item) { endPara(); const tag = item[1] ? "ul" : "ol"; if (list?.localName !== tag) { list = el(tag, { start: tag === "ol" ? item[2] : undefined }); prose.append(list); } list.append(el("li", {}, inlineProse(item[3]!))); continue; }
    list = undefined; const fence = /^ {0,3}(`{3,})([\w+.#-]*)\s*$/.exec(line), heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (fence) { endPara(); const begin = ++i; while (i < lines.length && !((/^ {0,3}(`{3,})\s*$/.exec(lines[i]!)?.[1]!.length ?? 0) >= fence[1]!.length)) i++; const code = el("pre", {}, [el("code", { text: lines.slice(begin, i).join("\n") })]); prose.append(fence[2] ? el("figure", {}, [el("figcaption", { text: fence[2] }), code]) : code); }
    else if (heading) { endPara(); prose.append(el("h4", {}, inlineProse(heading[1]!))); }
    else if (line.startsWith("> ")) { endPara(); const q = [line.slice(2)]; while (lines[i + 1]?.startsWith("> ")) q.push(lines[++i]!.slice(2)); prose.append(el("blockquote", {}, inlineProse(q.join("\n")))); }
    else if (line.trim()) para.push(line); else endPara();
  }
  endPara(); return prose;
}

type EventBatch = { source: string; count: number; time: string; items: { ref: string; actor: string; title: string; time: string; summary: string }[]; extra: number; tail: string };
function readBatch(source: string, text: string): EventBatch | undefined {
  const lines = text.split("\n"), header = /^\[外部事件\] ([\w:-]+) · (?:新邮件|事件) (\d+) 件 · (\d\d-\d\d \d\d:\d\d)（北京时间）$/.exec(lines[0] ?? "");
  if (!header || (source !== "event" && source !== header[1])) return;
  const batch: EventBatch = { source: header[1]!, count: Number(header[2]), time: header[3]!, items: [], extra: 0, tail: "" };
  for (let i = 1; i < lines.length; i += 2) {
    const line = lines[i]!; if (i === 1 && batch.count === 0 && line === "") { i--; continue; }
    const ov = /^\[另有 (\d+) 件未展开\]$/.exec(line); if (ov && i === lines.length - 1) { batch.extra = Number(ov[1]); break; }
    const row = /^(\d+)\. ref=(.*?) · 主题：(.*) · (\d\d-\d\d \d\d:\d\d)$/.exec(line), snip = lines[i + 1];
    if (!row || row[3]!.includes(" · 主题：") || Number(row[1]) !== batch.items.length + 1 || !snip?.startsWith("   ")) { batch.tail = lines.slice(i).join("\n"); break; }
    const [ref = "", ...sender] = row[2]!.split(" · "); batch.items.push({ ref, actor: sender.join(" · "), title: row[3]!, time: row[4]!, summary: snip.slice(3) });
  }
  return batch;
}
function githubRef(ref: string) {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[\w.-]+)(?:\/(pull|issues|actions\/runs|commit|releases)(?:\/([a-zA-Z0-9]+))?)?(?:#([\w-]+))?$/.exec(ref);
  if (!m || m[1]!.split("/").some(p => p === "." || p === "..")) return;
  const [, repo, type, id, anchor] = m, labels: Record<string, string> = { pull: "PR #", issues: "Issue #", "actions/runs": "Run #", commit: "Commit ", releases: "Releases" };
  const label = type ? labels[type] + (type === "commit" ? id?.slice(0, 7) ?? "" : id ?? "") : "", cmt = /^(issuecomment-|pullrequestreview-|discussion_r)\d+$/.exec(anchor ?? "")?.[1];
  const cmtLbl: Record<string, string> = { "issuecomment-": "讨论评论", "pullrequestreview-": "评审", discussion_r: "行内评论" };
  return { repo: repo!, link: el("a", { href: ref, target: "_blank", rel: "noopener noreferrer", text: [repo, label, cmt && cmtLbl[cmt]].filter(Boolean).join(" · ") }) };
}
function eventItem(source: string, item: EventBatch["items"][number]) {
  const t = el("time", { title: "事件时间（北京时间）", text: item.time });
  if (source === "outlook" || source === "gmail" || source === "mailbox") return el("li", { className: "event-item mail-item" }, [el("h4", { text: item.title || "（无主题）" }), el("div", { className: "event-byline" }, [el("span", { text: item.actor }), t]), item.summary ? el("p", { text: item.summary }) : null, item.ref ? el("small", { text: "邮件 ID " + item.ref }) : null]);
  const target = source === "github" ? githubRef(item.ref) : undefined, title = target && item.title.startsWith(target.repo + ": ") ? item.title.slice(target.repo.length + 2) : item.title;
  return el("li", { className: "event-item" }, [el("div", { className: "event-byline" }, [el("span", {}, [target?.link ?? item.ref]), t]), el("h4", { text: title || "（无标题）" }), item.summary ? el("p", { text: item.summary }) : null, item.actor ? el("div", { className: "event-activity" }, [el("small", { text: item.actor })]) : null]);
}
function eventContent(source: string, batch: EventBatch, key: string, open: boolean): HTMLElement {
  const unit = source === "outlook" || source === "gmail" || source === "mailbox" ? "封邮件" : "条事件", partial = batch.items.length < batch.count, meta: string[] = [];
  if (source === "event") meta.push(batch.source); if (batch.count !== 1 || partial) meta.push((partial ? `已展示 ${batch.items.length} / ` : "") + batch.count + " " + unit);
  return el("div", { className: "event-batch" }, [
    meta.length ? el("div", { className: "event-count", text: meta.join(" · ") }) : null,
    batch.items.length ? el("ul", { className: "event-items" }, batch.items.slice(0, 2).map(it => eventItem(source, it))) : null,
    batch.items.length > 2 ? el("details", { className: "event-more", "data-entry": key, open }, [el("summary", { text: `其余 ${batch.items.length - 2} ${unit}` }), el("ul", { className: "event-items" }, batch.items.slice(2).map(it => eventItem(source, it)))]) : null,
    batch.tail ? el("pre", { className: "event-remainder", text: batch.tail }) : null,
    batch.extra ? el("small", { className: "event-count", text: `另有 ${batch.extra} 件未展开` }) : null,
  ]);
}

const SOURCES: Record<string, string> = { outlook: "Outlook 邮件", gmail: "Gmail 邮件", github: "GitHub 事件", mail: "Joule 来信", event: "外部事件", schedule: "定时 / 承诺工作流", qq: "QQ", web: "网页", model: "模型回答（非投递回执）", "agent-in": "Agent 收件", "agent-out": "Agent 发件", subagent: "子任务报告" };
const PATHS = { event: "M4 5h16v14H4z M7 10h3l2-3 2 7 2-4h2", chat: "M4 4h16v13H9l-5 4z M8 9h8 M8 12h5", agent: "M3 7h15m-4-4 4 4-4 4 M21 17H6m4-4-4 4 4 4", subagent: "M4 4h6v5H4z M14 15h6v5h-6z M7 9v8h7", file: "M5 3h9l5 5v13H5z M14 3v6h5 M8 14h8 M8 17h5", download: "M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4" };
function chatIcon(key: keyof typeof PATHS | "gmail" | "github" | "qq") {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
  if (key === "gmail" || key === "github" || key === "qq") { svg.setAttribute("class", "source-logo"); const use = document.createElementNS(ns, "use"); use.setAttribute("href", "#chat-logo-" + key); svg.append(use); return svg; }
  const path = document.createElementNS(ns, "path"); path.setAttribute("d", PATHS[key]); svg.append(path); return svg;
}
function chatCard(m: ChatMessage, status: string, download: (asset: Asset) => void, batchOpen: boolean) {
  const source = Object.hasOwn(SOURCES, m.source) ? m.source : undefined, external = source === "outlook" || source === "gmail" || source === "github" || source === "mail" || source === "event", system = external || source === "agent-in" || source === "agent-out" || source === "subagent" || source === "schedule";
  const label = source ? SOURCES[source]! : "未知来源", author = m.role === "assistant" ? "助手" : m.name || "用户", mark = source === "mail" ? "event" : external || source === "qq" || source === "subagent" ? source : source === "schedule" ? "event" : system ? "agent" : "chat";
  const tone = m.status === "failed" || m.status === "error" ? " bad" : m.status === "waiting" || m.status === "queued" || m.status === "unconfirmed" ? " warn" : "", name = !system ? author : source === "agent-in" || source === "agent-out" ? m.name : "";
  const batch = external && source ? readBatch(source, m.text) : undefined;
  let content: HTMLElement | undefined;
  if (external && batch && source) content = eventContent(source, batch, m.id, batchOpen);
  else if (source === "subagent") { const hdr = /^\[子 agent (完成|失败|超时)\] id=(\S+) 任务：([^\n]*)\n/.exec(m.text); if (hdr) content = el("div", { className: "chat-report" }, [el("small", { className: hdr[1] === "完成" ? "report-done" : "report-error", text: "任务" + hdr[1] }), el("small", { className: "muted", text: "任务 ID " + hdr[2] }), el("h4", { text: hdr[3] }), chatProse(m.text.slice(hdr[0].length))]); }
  else if (source === "qq") { const labels: Record<string, string> = { image: "图片", file: "文件", record: "语音", audio: "音频", video: "视频", face: "表情", forward: "合并转发", reply: "引用" }, body = el("div", { className: "chat-literal" }); let offset = 0; for (const match of m.text.matchAll(/\[(image|file|record|audio|video|face|forward|reply)\]/g)) { body.append(m.text.slice(offset, match.index), el("span", { className: "chat-media-label", text: labels[match[1]!], title: match[0] })); offset = match.index + match[0].length; } if (offset) { body.append(m.text.slice(offset)); content = body; } }
  if (!content && m.text) content = !external && (m.role === "assistant" || system) ? chatProse(m.text) : el("div", { className: "chat-literal", text: m.text });
  return el("article", { className: "chat-message " + (system ? "system" : m.role === "assistant" ? "assistant" : "user"), "data-source": source ?? "unknown", "data-fx": "m:" + m.id }, [
    el("header", { className: "message-meta" }, [el("span", { className: "message-source" }, [chatIcon((mark === "outlook" ? "event" : mark) as keyof typeof PATHS), system ? label : name]), (system ? name : label) ? el("span", { className: "message-channel", text: system ? name : label }) : null, el("time", { title: "北京时间", text: bjTime(m.at) }), status ? el("span", { className: "message-status" + tone, text: status }) : null]),
    el("div", { className: "chat-body" }, [content, m.assets.length ? el("div", { className: "chat-files" }, m.assets.map(ref => el("button", { type: "button", className: "chat-file", onclick: () => download(ref), "aria-label": "下载 " + ref.name }, [chatIcon("file"), el("span", {}, [el("strong", { text: ref.name }), el("small", { text: bytes(ref.bytes) })]), chatIcon("download")]))) : null]),
  ]);
}

const chatStatus: Record<string, string> = { ...statuses, accepted: "对端已入箱（非已读）", duplicate: "对端已入箱（重复投递）", unconfirmed: "未确认入箱", waiting: "等待进入模型" };
const subEntries = new Map<number, SubagentConversation["entries"][number]>(), subLifecycle: Record<string, string> = { running: "执行中", done: "已完成", failed: "失败", cancelled: "已取消" };
let subNext: string | undefined, lastChatSyncedAt: number | undefined, lastSubState: { status: string; syncedAt?: number } | null = null;
export const resetSubagentChat = () => { subEntries.clear(); subNext = undefined; lastSubState = null; };
export function syncChatStateBanner() {
  if (cs.chat.kind === "subagent") {
    if (!lastSubState) return;
    $("chat-state").textContent = (subLifecycle[lastSubState.status] || lastSubState.status) + (isLiveConnected() ? " · 实时推送已连接" : cs.chatActive ? "，正在自动更新…" : "") + (lastSubState.syncedAt ? " · 同步于 " + time(lastSubState.syncedAt) : "");
    return;
  }
  $("chat-state").textContent = (cs.pending ? "上次发送结果未确认，重试沿用原编号。" : cs.chatActive ? (isLiveConnected() ? "本轮执行中 · 实时推送已连接" : "本轮执行中，正在增量更新…") : (isLiveConnected() ? "回复仅显示网页 · 实时推送已连接" : "回复仅显示网页。空闲时停止自动刷新，点击刷新查看新消息。")) + (lastChatSyncedAt ? " · 同步于 " + time(lastChatSyncedAt) : "");
}

export async function loadSubagentChat(older = false) {
  const target = cs.chat; if (target.kind !== "subagent" || cs.chatLoading || (older && !subNext)) return;
  cs.chatLoading = true; btn("chat-older").disabled = true;
  const version = ++cs.chatVersion, epoch = cs.epoch, newest = Math.max(0, ...subEntries.keys()), valid = () => cs.chat === target && version === cs.chatVersion && epoch === cs.epoch;
  const get = (cursor?: string) => { const q = new URLSearchParams({ thread: target.thread }); if (cursor) q.set("cursor", cursor); return readApi(G.subagentConv, "GET", "/admin/subagents/" + encodeURIComponent(target.id) + "/history?" + q); };
  try {
    const first = await get(older ? subNext : undefined); if (!valid()) return;
    const loaded = [...first.entries]; let page = first;
    while (!older && newest && page.next && page.entries.length && page.entries.every(e => e.id > newest)) { page = await get(page.next); if (!valid()) return; loaded.push(...page.entries); }
    if (older || !newest) subNext = first.next; for (const entry of loaded) subEntries.set(entry.id, entry);
    target.summary = first.summary; cs.chatActive = first.status === "running"; lastSubState = { status: first.status, syncedAt: first.syncedAt }; renderChatHeader(); refreshChatChildren();
    syncChatStateBanner();
    btn("chat-older").disabled = !subNext;
    const sorted = [...subEntries.values()].sort((a, b) => a.id - b.id), fp = JSON.stringify(sorted);
    if (fp !== cs.fingerprint) {
      cs.fingerprint = fp; const host = $("chat-messages"), height = host.scrollHeight, top = host.scrollTop, atBottom = height - top - host.clientHeight < 100;
      const open = new Set([...host.querySelectorAll<HTMLDetailsElement>("details[data-entry][open]")].map(n => n.dataset.entry)), rows: HTMLElement[] = [];
      const detail = (key: string, title: string, text: string, err = false) => rows.push(el("details", { className: "message-block trace-tool", "data-entry": key, open: open.has(key) }, [el("summary", {}, [el("strong", { text: title }), err ? pill("失败", "bad") : null]), el("pre", { className: "context-text", text: text || "(无文本内容)" })]));
      for (const entry of sorted) {
        if (entry.reset) { rows.push(el("div", { className: "trace-unknown", text: "已归档 · " + (entry.archive?.label || "上下文重置") })); continue; }
        entry.messages.forEach((m, idx) => {
          const key = entry.id + ":" + idx; if (m.role === "toolResult" || m.role === "system") { detail(key, m.toolName || "会话上下文", m.text, m.isError); return; }
          if (m.text) rows.push(el("article", { className: "chat-message " + (m.role === "user" ? "user" : "assistant") }, [el("header", { className: "message-meta" }, [el("strong", { text: m.role === "user" ? "任务 / 跟进" : "子 agent" }), m.at ? el("time", { text: bjTime(m.at) }) : null]), el("div", { className: "chat-body" }, [m.role === "user" ? el("div", { className: "chat-literal", text: m.text }) : chatProse(m.text)])]));
          for (const tool of m.toolCalls ?? []) detail(key + ":" + tool.id, tool.name + " · 调用参数", tool.arguments);
        });
      }
      if (!rows.length) rows.push(el("div", { className: "empty-state", text: "这个子 agent 还没有会话记录" }));
      host.replaceChildren(...rows); if (older) host.scrollTop = top + host.scrollHeight - height; else if (atBottom || !height) host.scrollTop = host.scrollHeight;
    }
  } catch (error) { if (!valid()) return; cs.chatActive = false; $("chat-state").textContent = "子会话读取失败，请点击刷新重试。"; btn("chat-older").disabled = !subNext; fail(error); }
  finally { if (valid()) { cs.chatLoading = false; if (cs.chatPendingReload) { cs.chatPendingReload = false; void loadSubagentChat().catch(fail); } else scheduleChatPoll(); } }
}
export function scheduleChatPoll() { clearTimeout(cs.timer); cs.timer = undefined; if (!document.hidden && readToken() && cs.view === "chat" && cs.chatActive) cs.timer = setTimeout(() => void loadChat().catch(fail), isLiveConnected() ? 15_000 : 2_500); }
export function requestChatReload() {
  if (cs.view !== "chat" || !readToken() || document.hidden) return;
  if (cs.chatLoading) { cs.chatPendingReload = true; return; }
  clearTimeout(cs.timer); cs.timer = undefined;
  void loadChat().catch(fail);
}

const hasOpenSteps = (steps: readonly StepItem[]) => steps.some(s => s.status === "pending" || s.status === "in_progress");
function renderTurnSteps(steps: readonly StepItem[], active: boolean, superseded = false, turnId?: string, expanded = false): HTMLElement | null {
  if (!steps.length) return null;
  const done = steps.filter(s => s.status === "done" || s.status === "skipped").length;
  const list = el("ul", { className: "trace-steps-list" }, steps.map(s => { const p = s.status === "in_progress" && !active, cls = p ? "paused" : s.status, ic = s.status === "done" ? "✓" : s.status === "failed" ? "✕" : s.status === "skipped" ? "–" : p ? "‖" : s.status === "in_progress" ? "●" : ""; return el("li", { className: "trace-step is-" + cls }, [el("span", { className: "trace-step-icon", "aria-hidden": "true", text: ic }), el("span", { className: "trace-step-title", text: s.title })]); }));
  if (superseded && !active && hasOpenSteps(steps)) {
    return el("details", { className: "trace-steps is-superseded", ...(turnId ? { "data-entry": "steps:" + turnId } : {}), ...(expanded ? { open: true } : {}) }, [
      el("summary", { className: "trace-steps-head" }, [el("span", { className: "trace-steps-count", text: `${done}/${steps.length} steps` }), el("span", { className: "trace-steps-state", text: "已在后续回合更新" })]),
      list,
    ]);
  }
  const stTxt = steps.some(s => s.status === "failed") ? "存在失败步骤" : done === steps.length ? "已完成" : active ? "执行中" : "等待继续";
  return el("div", { className: "trace-steps", role: "group", "aria-label": `步骤进度 ${done}/${steps.length}` }, [
    el("div", { className: "trace-steps-head" }, [el("span", { className: "trace-steps-count", text: `${done}/${steps.length} steps` }), el("span", { className: "trace-steps-state", text: stTxt })]),
    list,
  ]);
}
function renderChatMessages(messages: ChatMessage[], deferLocate = false) {
  const list = $("chat-messages"), nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 100, first = !list.querySelector(".chat-message");
  const prevKeys = new Set([...list.querySelectorAll<HTMLElement>("[data-fx]")].map(n => n.dataset.fx!));
  const firstPaint = prevKeys.size === 0;
  const expanded = new Set([...list.querySelectorAll<HTMLDetailsElement>("details[data-entry][open]")].map(n => n.dataset.entry)), focused = document.activeElement?.matches("#chat-messages details[data-entry] > summary") ? document.activeElement.parentElement?.dataset.entry : undefined;
  const turns = new Map<string, ChatMessage[]>(), blocks: ({ kind: "turn"; turnId: string } | { kind: "message"; msg: ChatMessage })[] = [];
  for (const m of messages) { if (!m.turnId) { blocks.push({ kind: "message", msg: m }); continue; } let b = turns.get(m.turnId); if (!b) { b = []; turns.set(m.turnId, b); blocks.push({ kind: "turn", turnId: m.turnId }); } b.push(m); }
  let latestStepsTurnId: string | null = null;
  for (let i = blocks.length - 1; i >= 0; i--) { const b = blocks[i]!; if (b.kind === "turn" && cs.progress.get(b.turnId)?.steps.length) { latestStepsTurnId = b.turnId; break; } }
  const dl = (a: Asset) => void adminDownload(`/media/assets/${encodeURIComponent(a.scope)}/${encodeURIComponent(a.id)}`, a.name).catch(fail);
  const content = blocks.map(b => {
    if (b.kind === "message") return chatCard(b.msg, b.msg.status ? chatStatus[b.msg.status] || b.msg.status : "", dl, expanded.has(b.msg.id));
    const items = turns.get(b.turnId)!, prog = cs.progress.get(b.turnId), stepsEl = prog ? renderTurnSteps(prog.steps, prog.active, b.turnId !== latestStepsTurnId, b.turnId, expanded.has("steps:" + b.turnId)) : null, body = el("div", { className: "chat-turn-body" }); let inserted = false;
    for (const m of items) { if (stepsEl && !inserted && m.role === "assistant") { body.append(stepsEl); inserted = true; } body.append(chatCard(m, m.status ? chatStatus[m.status] || m.status : "", dl, expanded.has(m.id))); }
    if (stepsEl && !inserted) body.append(stepsEl);
    return el("section", { className: "chat-turn" + (prog?.active ? " is-active" : ""), "data-turn": b.turnId, "data-fx": "t:" + b.turnId }, [el("header", { className: "chat-turn-head" }, [
      el("span", { className: "chat-turn-meta" }, [el("span", { className: "chat-turn-badge mono", text: "Turn #" + b.turnId.replace(/^turn:/, "").slice(0, 10) }), el("span", { className: "chat-turn-count", text: items.length + " 条消息" + (prog?.active ? " · 执行中" : "") })]),
      el("button", { className: "request-link chat-turn-link", type: "button", text: "查看执行轨迹 →", onclick: () => runtimeHooks.openTurnTrace?.(cs.chat.thread, b.turnId) }),
    ]), body]);
  });
  const tailStart = Math.max(0, content.length - 8);
  content.forEach((node, idx) => {
    const fxKey = node.dataset.fx;
    if (fxKey && !prevKeys.has(fxKey)) {
      node.classList.add("fx-enter");
      if (firstPaint && idx >= tailStart) node.style.setProperty("--fx-i", String(idx - tailStart));
    } else {
      for (const child of node.querySelectorAll<HTMLElement>(".chat-turn-body > [data-fx]")) {
        if (child.dataset.fx && !prevKeys.has(child.dataset.fx)) child.classList.add("fx-enter");
      }
    }
  });
  list.replaceChildren(...content);
  if (focused) list.querySelector<HTMLElement>("details[data-entry=" + CSS.escape(focused) + "] > summary")?.focus({ preventScroll: true });
  if (!messages.length) list.append(el("div", { className: "empty-state" }, [el("strong", { text: "从这里继续对话" }), "网页发言会进入当前会话，QQ 里的上下文仍然保留。"]));
  if (cs.locateTurn) { const target = [...list.querySelectorAll<HTMLElement>("section[data-turn]")].find(n => n.dataset.turn === cs.locateTurn); if (target) target.scrollIntoView({ block: "nearest" }); else if (nearBottom || first) list.scrollTop = list.scrollHeight; if (!deferLocate) cs.locateTurn = null; }
  else if (nearBottom || first) list.scrollTop = list.scrollHeight;
}
export async function loadChat() {
  if (cs.chat.kind === "subagent") return loadSubagentChat();
  if (cs.chatLoading) return; cs.chatLoading = true;
  const thread = cs.chat.thread, version = ++cs.chatVersion, epoch = cs.epoch, p = new URLSearchParams();
  if (cs.chatAfter !== null) { p.set("after", String(cs.chatAfter)); if (cs.chatRevision !== undefined) p.set("revision", String(cs.chatRevision)); for (const m of cs.messages.values()) if (m.status === "queued" || m.status === "waiting") p.append("pending", m.id); }
  try {
    const d = await readApi(G.chatView, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/chat" + (p.size ? "?" + p : ""));
    if (cs.chat.kind !== "thread" || thread !== cs.chat.thread || version !== cs.chatVersion || epoch !== cs.epoch) return;
    cs.chatRevision = d.revision; if (!d.delta) cs.messages.clear(); d.messages.forEach(m => cs.messages.set(m.id, m));
    const messages = [...cs.messages.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(-100);
    cs.messages = new Map(messages.map(m => [m.id, m])); cs.chatAfter = messages.at(-1)?.at ?? null;
    const tp = new URLSearchParams(); for (const t of new Set(messages.map(m => m.turnId))) if (t) tp.append("turn", t);
    if (!cs.fingerprint) { $("chat-title").textContent = threadLabel(thread); renderChatMessages(messages, tp.size > 0); }
    const progress = tp.size ? await readApi(G.progress, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/progress?" + tp).catch(() => null) : [];
    if (cs.chat.kind !== "thread" || thread !== cs.chat.thread || version !== cs.chatVersion || epoch !== cs.epoch) return;
    cs.progress = new Map((progress ?? []).map(row => [row.turnId, row]));
    if (cs.awaitingInput && cs.messages.has(cs.awaitingInput) && cs.messages.get(cs.awaitingInput)?.status !== "queued") cs.awaitingInput = null;
    cs.chatActive = !!cs.awaitingInput || !!d.active || [...cs.progress.values()].some(r => r.active);
    lastChatSyncedAt = d.syncedAt;
    $("chat-title").textContent = threadLabel(thread); $("chat-stop").hidden = !cs.chatActive;
    syncChatStateBanner();
    const fp = JSON.stringify([messages, progress]);
    if (fp !== cs.fingerprint) { if (cs.fingerprint) refreshChatChildren(); cs.fingerprint = fp; renderChatMessages(messages); }
  } finally { if (version === cs.chatVersion) { cs.chatLoading = false; if (cs.chatPendingReload) { cs.chatPendingReload = false; void loadChat().catch(fail); } else scheduleChatPoll(); } }
}
export function resetChatTrace() { resetSubagentChat(); lastChatSyncedAt = undefined; cs.fingerprint = ""; cs.messages.clear(); cs.progress.clear(); cs.chatAfter = null; cs.chatRevision = undefined; cs.chatActive = false; cs.chatLoading = false; cs.chatPendingReload = false; cs.awaitingInput = null; cs.locateTurn = null; }

const sh = { thread: "owner", next: undefined as string | undefined, version: 0 };
export function openHistory(thread: string) { sh.thread = thread; sh.next = undefined; $("session-history-title").textContent = "会话历史与归档"; $("session-history-scope").textContent = thread; dlg("session-history").showModal(); void sessionHistory(false); }
async function sessionHistory(older: boolean) {
  const version = ++sh.version, epoch = cs.epoch, thread = sh.thread;
  if (!older) { sh.next = undefined; $("session-history-body").replaceChildren(el("div", { className: "empty-state", text: "正在载入会话…" })); }
  btn("session-history-older").disabled = true; const q = new URLSearchParams(); if (older && sh.next) q.set("cursor", sh.next);
  try {
    const view = await readApi(G.history, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/history?" + q); if (version !== sh.version || epoch !== cs.epoch) return;
    const rows = view.entries.map(e => e.reset ? el("section", { className: "context-item" }, [el("h3", { text: "已归档 · " + (e.archive?.label || "上下文重置") }), el("small", { text: e.archive ? time(e.archive.at) : "" })])
      : el("details", { className: "context-item" }, [el("summary", { text: `#${e.id} · ${e.kind} · ${e.messages.map(m => m.toolName || m.role).join(" / ")}` }), ...e.messages.map(m => el("pre", { className: "context-text", text: m.text || "(无文本内容)" }))]));
    if (!older && !rows.length) rows.push(el("div", { className: "empty-state", text: "这个会话还没有模型历史" }));
    if (!older) $("session-history-body").replaceChildren(); $("session-history-body").append(...rows); sh.next = view.next; btn("session-history-older").disabled = !sh.next;
  } catch (error) { if (version !== sh.version || epoch !== cs.epoch) return; if (!older) $("session-history-body").replaceChildren(el("div", { className: "empty-state", text: "会话载入失败，请点击刷新重试。" })); btn("session-history-older").disabled = !sh.next; fail(error); }
}
export async function compactChat(thread: string) { try { await api("POST", "/admin/threads/" + encodeURIComponent(thread) + "/compact", {}); notice("已开始压缩上下文，原始记录仍保留"); } catch (e) { fail(e); } }
export async function resetThread(thread: string, trigger?: HTMLButtonElement) {
  if (!confirm("归档并重置 " + thread + " 的模型上下文？聊天记录、长期记忆和工作区文件会保留，正在运行的子任务会取消。")) return;
  if (trigger) trigger.disabled = true;
  try { await api("POST", "/admin/threads/" + encodeURIComponent(thread) + "/reset", { requestId: crypto.randomUUID(), label: "手动归档 " + new Date().toLocaleString("zh-CN") }); notice("已归档，下一条消息使用新的模型上下文"); } catch (e) { fail(e); } finally { if (trigger) trigger.disabled = false; }
}

const chatDrafts = new Map<string, string>(), pendingKey = () => "joule:web-pending:" + cs.chat.thread;
export function restorePending() {
  try { const v = JSON.parse(sessionStorage.getItem(pendingKey()) || "null"); cs.pending = v && typeof v.requestId === "string" && typeof v.text === "string" ? v : null; } catch { cs.pending = null; }
  area("chat-input").value = cs.pending ? cs.pending.text : ""; area("chat-input").readOnly = !!cs.pending; btn("chat-send").textContent = cs.pending ? "重试发送" : "发送消息";
}
export function renderChatHeader() {
  const t = cs.chat, child = t.kind === "subagent", readonlyMail = !child && t.thread.startsWith("ext:mail:"), name = threadLabel(t.thread);
  $("chat-title").textContent = child ? (t.summary || "子 agent " + t.id.slice(0, 6)) : name;
  $("chat-subtitle").textContent = child ? `${name} / 子 agent ${t.id.slice(0, 6)} · 只读会话` : readonlyMail ? "外部邮件线索 · 只读观测" : "共享上下文 · 网页发言只回复网页";
  $("chat-form").hidden = child || readonlyMail; $("chat-stop").hidden = child || !cs.chatActive;
  const menu = $("chat-actions-content"), group = menu.querySelector("ui-menu-group");
  if (child) group?.remove(); else if (!group) menu.append(($("chat-thread-actions") as HTMLTemplateElement).content.cloneNode(true));
  const hasActions = !!menu.querySelector("ui-menu-item");
  if (!hasActions) ($("chat-actions") as HTMLElement & { api?: { close(): void } }).api?.close();
  $("chat-actions").hidden = !hasActions;
  $("chat-older").hidden = !child; $("chat-parent").hidden = !child;
}
function selectChat(target: ChatTarget, locateTurn?: string | null) {
  ($("chat-actions") as HTMLElement & { api?: { close(): void } }).api?.close();
  if (window.matchMedia("(max-width: 820px)").matches) { const nav = $("chat-navigation-disclosure") as HTMLElement & { api?: { close(): void; focus(): void } }, rf = nav.contains(document.activeElement); nav.api?.close(); if (rf) nav.api?.focus(); }
  if (cs.chat.kind === "thread" && !cs.pending) chatDrafts.set(cs.chat.thread, area("chat-input").value);
  clearTimeout(cs.timer); cs.chat = target; cs.chatVersion++; resetChatTrace(); cs.locateTurn = locateTurn ?? null; expandChatThread(target.thread);
  $("chat-messages").replaceChildren(el("div", { className: "empty-state", text: "正在载入对话…" })); $("chat-state").textContent = "正在载入…";
  area("chat-input").value = ""; cs.pending = null;
  if (target.kind === "thread") { restorePending(); if (!cs.pending) area("chat-input").value = chatDrafts.get(target.thread) || ""; }
  renderChatHeader(); runtimeHooks.renderConsoleThreads?.(); if (cs.view === "chat") void loadChat().catch(fail);
}
export const chooseChat = (key: string, locateTurn?: string | null) => selectChat({ kind: "thread", thread: key }, locateTurn);
export const chooseSubagent = (thread: string, id: string, summary: string) => { selectChat({ kind: "subagent", thread, id, summary }); if (cs.view !== "chat") runtimeHooks.consoleView?.("chat"); $("chat-title").scrollIntoView({ block: "nearest" }); };

let chatDisclosures: Array<() => void> = [];
export const syncChatDisclosures = () => { for (const sync of chatDisclosures) sync(); };
export function initChat() {
  const narrow = window.matchMedia("(max-width: 820px)"); chatDisclosures = [];
  for (const id of ["chat-navigation-disclosure", "chat-tools-disclosure"] as const) {
    const d = $(id) as HTMLElement & { api?: { setOpen(v: boolean): void } }; let mobileOpen = false;
    d.addEventListener("openchange", e => { if (narrow.matches) mobileOpen = (e as CustomEvent<{ value: boolean }>).detail.value; });
    const sync = () => { const open = !narrow.matches || mobileOpen; if (d.api) d.api.setOpen(open); else d.toggleAttribute("open", open); };
    chatDisclosures.push(sync); narrow.addEventListener("change", sync); sync();
  }
  const pendingActions = new Map<string, Promise<void>>(), menu = $("chat-actions") as HTMLElement & { api: { close(): void; focus(): void } };
  menu.addEventListener("action", event => {
    const detail = (event as CustomEvent<{ value: string; waitUntil(p: Promise<unknown>): void }>).detail, t = cs.chat;
    if (detail.value === "requests") {
      menu.api?.close();
      if (t.kind === "subagent") {
        let oldest = subagentCreatedAt(t.thread, t.id);
        if (!oldest) for (const entry of subEntries.values()) for (const m of entry.messages) if (m.at && (!oldest || m.at < oldest)) oldest = m.at;
        const ageMs = oldest ? Math.max(0, Date.now() - oldest) : 0;
        const range = ageMs > 7 * 86400_000 ? "720" : ageMs > 86400_000 ? "168" : "24";
        runtimeHooks.openUsage?.({ thread: t.thread, purpose: "subagent", actor: t.id, range, label: "子 agent " + t.id.slice(0, 6) });
      } else {
        runtimeHooks.openUsage?.({ thread: t.thread });
      }
      return;
    }
    if (t.kind !== "thread") return;
    if (detail.value === "history") { menu.api.close(); menu.api.focus(); openHistory(t.thread); return; }
    if (detail.value !== "compact" && detail.value !== "reset") return;
    const key = detail.value + "/" + t.thread; let p = pendingActions.get(key);
    if (!p) { p = (detail.value === "compact" ? compactChat(t.thread) : resetThread(t.thread)).finally(() => pendingActions.delete(key)); pendingActions.set(key, p); }
    detail.waitUntil(p);
  });
  $("chat-parent").addEventListener("click", () => chooseChat(cs.chat.thread));
  $("chat-older").addEventListener("click", () => void loadSubagentChat(true).catch(fail));
  $("chat-reload").addEventListener("click", () => { cs.chatAfter = null; void loadChat().catch(fail); });
  $("chat-stop").addEventListener("click", async () => { if (cs.chat.kind === "thread") try { await api("POST", "/admin/threads/" + encodeURIComponent(cs.chat.thread) + "/stop"); notice("已请求停止当前回合"); void loadChat().catch(fail); } catch (e) { fail(e); } });
  frm("chat-form").addEventListener("submit", async e => {
    e.preventDefault(); if (cs.sending || cs.chat.kind !== "thread" || cs.chat.thread.startsWith("ext:mail:")) return;
    const thread = cs.chat.thread, text = area("chat-input").value.trim(); if (!text) return;
    const current = () => cs.chat.kind === "thread" && cs.chat.thread === thread, pending = cs.pending || { requestId: crypto.randomUUID(), text }; cs.pending = pending;
    try { sessionStorage.setItem(pendingKey(), JSON.stringify(pending)); } catch {}
    cs.sending = true; btn("chat-send").disabled = true; area("chat-input").readOnly = true; $("chat-state").textContent = "正在提交…";
    try {
      await api("POST", "/admin/threads/" + encodeURIComponent(thread) + "/chat", pending);
      if (current()) { cs.awaitingInput = "web:" + pending.requestId; cs.chatActive = true; }
      chatDrafts.delete(thread); try { sessionStorage.removeItem(pendingKey()); } catch {}
      if (current()) { cs.pending = null; const inpEl = area("chat-input"); inpEl.value = ""; inpEl.readOnly = false; inpEl.style.height = ""; btn("chat-send").textContent = "发送消息"; await loadChat(); if (current()) inpEl.focus(); }
    } catch (error) {
      if (current()) { const rej = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 429; if (rej) { cs.pending = null; try { sessionStorage.removeItem(pendingKey()); } catch {} area("chat-input").readOnly = false; } $("chat-state").textContent = rej ? "消息未提交，请检查后重试。" : "发送结果未确认。重试会使用相同编号，避免重复提交。"; btn("chat-send").textContent = rej ? "发送消息" : "重试发送"; }
      fail(error);
    } finally { cs.sending = false; btn("chat-send").disabled = false; scheduleChatPoll(); }
  });
  const chatInput = area("chat-input");
  chatInput.addEventListener("input", () => { chatInput.style.height = "auto"; chatInput.style.height = Math.min(160, Math.max(48, chatInput.scrollHeight)) + "px"; });
  chatInput.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); frm("chat-form").requestSubmit(); } });
  $("session-history-close").addEventListener("click", () => dlg("session-history").close()); $("session-history").addEventListener("close", () => { sh.version++; });
  $("session-history-refresh").addEventListener("click", () => void sessionHistory(false)); $("session-history-older").addEventListener("click", () => void sessionHistory(true));
  document.addEventListener("joule-open-thread", e => { if (e instanceof CustomEvent && typeof e.detail === "string" && e.detail) { chooseChat(e.detail); runtimeHooks.consoleView?.("chat"); } });
}
export function resetChatAll() { resetChatNavigation(); chatDrafts.clear(); resetChatTrace(); dlg("session-history").close(); sh.version++; $("chat-messages").replaceChildren(); }
Object.assign(runtimeHooks, { loadChat, loadSubagentChat, requestChatReload, scheduleChatPoll, syncChatStateBanner, resetChatTrace, resetSubagentChat, renderChatHeader, chooseChat, chooseSubagent, openHistory, compactChat, resetThread, closeSessionHistory: () => { dlg("session-history").close(); sh.version++; } });
