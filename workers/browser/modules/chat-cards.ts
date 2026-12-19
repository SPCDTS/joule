import type { ArchivedHistoryEntry, ChatMessageItem } from "../d7-state";
import { escapeHtml } from "./shared";

export interface GitHubRefMeta {
  repo: string;
  kind: "pull" | "issues" | "runs" | "commit" | "releases" | "repo";
  numberOrSha: string;
  commentKind?: string;
  label: string;
  url: string;
}

export interface ParsedEventItem {
  ref: string;
  shortRef: string;
  actor: string;
  title: string;
  time: string;
  summary: string;
  actionTag?: string;
  gh?: GitHubRefMeta;
}

export interface ParsedEventBatch {
  source: string;
  isMail: boolean;
  heading: string;
  count: number;
  time: string;
  items: ParsedEventItem[];
  extra: number;
  tail: string;
}

export interface ParsedSubagentReport {
  statusLabel: string;
  rawTag: string;
  tone: "ok" | "warn" | "err";
  subagentId: string;
  shortId: string;
  task: string;
  calloutKind?: "结果" | "进度";
  calloutText?: string;
  body: string;
}

export interface ParsedScheduleCard {
  name: string;
  planTime: string;
  lunarHint?: string;
  ordinal?: string;
  creator?: string;
  targetHint?: string;
  prompt: string;
  recentRuns?: string;
}

export interface ParsedCommitmentCard {
  shortId: string;
  title: string;
  body: string;
  detail?: string;
}

export interface ParsedProposalCard {
  proposalId: string;
  shortId: string;
  action: string;
  summary: string;
  payload: string;
  note: string;
}

export type ParsedChatCard =
  | { kind: "event_batch"; batch: ParsedEventBatch }
  | { kind: "inbound_mail"; sender: string; subject?: string; body: string }
  | { kind: "subagent_report"; report: ParsedSubagentReport }
  | { kind: "schedule"; schedule: ParsedScheduleCard }
  | { kind: "commitment"; commitment: ParsedCommitmentCard }
  | { kind: "proposal"; proposal: ParsedProposalCard }
  | { kind: "agent_comm"; direction: "in" | "out"; peer: string; receiptLabel: string; receiptTone: "ok" | "warn" | "err" | ""; body: string }
  | { kind: "standard"; isSystem: boolean; alertTag?: "运行告警" | "恢复通知"; body: string };

const GH_REF_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})(?:\/(pull\/(\d+)|issues\/(\d+)|actions\/runs\/(\d+)|commit\/([0-9a-fA-F]{7,64})|releases(?:\/tag\/([A-Za-z0-9_.-]+))?))?\/?(?:(#issuecomment-[A-Za-z0-9_-]+|#pullrequestreview-[A-Za-z0-9_-]+|#discussion_r[A-Za-z0-9_-]+))?$/;

const BATCH_HEAD_RE =
  /^\[外部事件\]\s+([\w:-]+)\s*·\s*(新邮件|事件)\s+(\d+)\s*件\s*·\s*(\d\d-\d\d \d\d:\d\d)\s*[（(]北京时间[）)]\s*$/;

const BATCH_ITEM_RE =
  /^(\d+)\.\s+ref=(.*?)\s+·\s+主题[:：]\s*(.*?)\s+·\s+(\d\d-\d\d \d\d:\d\d)\s*$/;

const BATCH_EXTRA_RE = /^\[另有\s*(\d+)\s*件未展开\]$/;

const SUBAGENT_REPORT_RE =
  /^\[子 agent (完成|失败|超时|进度巡检|疑似停滞|状态同步)\]\s+id=(\S+)\s+任务[:：]\s*([^\n]*)\n?([\s\S]*)$/;

const SUBAGENT_CALLOUT_RE = /^【(结果|进度)】\s*([^\n]+)\n?([\s\S]*)$/;

const COMMITMENT_RE =
  /^\[到期承诺提醒\]\s*承诺\s*#([^\s「]+)「([^」]+)」([^\n]*)(?:\n详情[:：]\s*([\s\S]*))?$/;

const PROPOSAL_RE =
  /^\[提案已批准\]\s*主人已批准提案\s*ID=([^\s（(]+)[（(]动作[:：]\s*([^，,]+)[，,]\s*摘要[:：]\s*([\s\S]*?)[，,]\s*已审参数[:：]\s*([\s\S]*?)[）)](?=[。.\s]|$)[。.]?\s*([\s\S]*)$/;

const SCHEDULE_RE =
  /^\[定时任务\]\s*(.+?)\s*·\s*计划时间\s*(\d\d-\d\d \d\d:\d\d)\s*[（(]北京时间[）)]\s*(?:·\s*([^·\n]+?)\s*)?·?\s*第\s*(\d+)\s*次\s*·\s*创建者\s*([^\n·]+)(?:·\s*([^\n]+))?\n([\s\S]*)$/;

const SCHEDULE_FALLBACK_RE =
  /^\[定时任务\]\s*(.+?)(?:\s*·\s*计划时间\s*(\d\d-\d\d \d\d:\d\d)(?:\s*[（(]北京时间[）)])?)?[^\n]*\n([\s\S]*)$/;

const DELIVER_MAIL_RE =
  /^收到来自\s+(.+?)\s+寄给\s+\S+\s+的邮件[（(]主题[:：]\s*([^）)\n]*)[）)][:：]\s*\n+([\s\S]*)$/;

const SUBJECT_HEADER_RE = /^(?:主题[:：]|Subject:)\s*([^\n]+)\n+([\s\S]*)$/i;

const QQ_MEDIA_LABELS: Record<string, string> = {
  image: "图片",
  file: "文件",
  record: "语音",
  audio: "音频",
  video: "视频",
  face: "表情",
  forward: "合并转发",
  reply: "引用",
};

function stripExplainBlock(raw: string): string {
  const idx = raw.indexOf("\n[说明]");
  if (idx >= 0) return raw.slice(0, idx);
  if (raw.startsWith("[说明]")) return "";
  return raw;
}

function formatShortRef(ref: string): string {
  const clean = ref.trim();
  return clean.length > 18 ? `${clean.slice(0, 8)}…${clean.slice(-6)}` : clean;
}

function isMailEventSource(source: string, heading?: string): boolean {
  const s = source.trim().toLowerCase();
  return s === "outlook" || s === "gmail" || s === "mailbox" || s === "mail" || heading === "新邮件";
}

export function parseGitHubRef(ref: string): GitHubRefMeta | undefined {
  const trimmed = String(ref || "").trim();
  if (!trimmed) return undefined;
  const m = GH_REF_RE.exec(trimmed);
  if (!m) return undefined;
  const owner = m[1]!;
  const repoName = m[2]!;
  const pathPart = m[3];
  const prNum = m[4];
  const issueNum = m[5];
  const runNum = m[6];
  const commitSha = m[7];
  const releaseTag = m[8];
  const hash = m[9] ?? "";
  if (
    owner === "." ||
    owner === ".." ||
    repoName === "." ||
    repoName === ".." ||
    releaseTag === "." ||
    releaseTag === ".."
  ) {
    return undefined;
  }
  const repo = `${owner}/${repoName}`;
  let kind: GitHubRefMeta["kind"] = "repo";
  let numberOrSha = "";
  let baseLabel = repo;

  if (prNum) {
    kind = "pull";
    numberOrSha = prNum;
    baseLabel = `${repo} · PR #${prNum}`;
  } else if (issueNum) {
    kind = "issues";
    numberOrSha = issueNum;
    baseLabel = `${repo} · Issue #${issueNum}`;
  } else if (runNum) {
    kind = "runs";
    numberOrSha = runNum;
    baseLabel = `${repo} · Run #${runNum}`;
  } else if (commitSha) {
    kind = "commit";
    numberOrSha = commitSha.slice(0, 7).toLowerCase();
    baseLabel = `${repo} · Commit ${numberOrSha}`;
  } else if (pathPart?.startsWith("releases")) {
    kind = "releases";
    numberOrSha = releaseTag ?? "";
    baseLabel = releaseTag ? `${repo} · Release ${releaseTag}` : `${repo} · Releases`;
  }

  let commentKind: string | undefined;
  if (hash.startsWith("#issuecomment-")) commentKind = "讨论评论";
  else if (hash.startsWith("#pullrequestreview-")) commentKind = "评审";
  else if (hash.startsWith("#discussion_r")) commentKind = "行内评论";

  const label = commentKind ? `${baseLabel} · ${commentKind}` : baseLabel;
  const url = `https://github.com/${repo}${pathPart ? `/${pathPart}` : ""}${hash}`;
  return {
    repo,
    kind,
    numberOrSha,
    ...(commentKind ? { commentKind } : {}),
    label,
    url,
  };
}

function extractGitHubAction(rawSummary: string): { actionTag?: string; summary: string } {
  const s = rawSummary.trim();
  if (!s) return { summary: "" };

  const reqChanges = /^(?:submitted\s+)?changes_requested(?:\s*:\s*([\s\S]*))?$/i.exec(s)
    ?? /^request[_\s-]+changes(?:\s*:\s*([\s\S]*))?$/i.exec(s);
  if (reqChanges) {
    return { actionTag: "Request Changes", summary: (reqChanges[1] ?? "").trim() || s };
  }

  const approved = /^(?:submitted\s+)?approved(?:\s*:\s*([\s\S]*))?$/i.exec(s);
  if (approved) {
    return { actionTag: "Approved", summary: (approved[1] ?? "").trim() || s };
  }

  const reviewed = /^submitted\s+commented(?:\s*:\s*([\s\S]*))?$/i.exec(s);
  if (reviewed) {
    return { actionTag: "Commented", summary: (reviewed[1] ?? "").trim() || s };
  }

  const commented = /^(created|edited|deleted)\s*:\s*([\s\S]+)$/i.exec(s);
  if (commented) {
    return { actionTag: commented[1]!.toLowerCase(), summary: commented[2]!.trim() };
  }

  if (/^closed\s*\(merged\)/i.test(s)) {
    return { actionTag: "merged", summary: s };
  }
  if (/^closed\s*\(not merged\)/i.test(s)) {
    return { actionTag: "closed", summary: s };
  }

  const pushAct = /^(Repository push|Deleted ref)\b/i.exec(s);
  if (pushAct) {
    const tag = pushAct[1]!.toLowerCase() === "repository push" ? "Repository push" : "Deleted ref";
    return { actionTag: tag, summary: s };
  }

  const stateAct = /^(opened|reopened|closed|ready_for_review|synchronize|locked|unlocked|assigned|labeled)\b(?:\s*:\s*([\s\S]+))?$/i.exec(s);
  if (stateAct) {
    return {
      actionTag: stateAct[1]!.toLowerCase(),
      summary: stateAct[2]?.trim() || s,
    };
  }

  const workflowAct = /^completed\s+(success|failure|cancelled|skipped|timed_out|action_required|neutral)\b/i.exec(s);
  if (workflowAct) {
    return { actionTag: workflowAct[1]!.toLowerCase(), summary: s };
  }

  const releaseAct = /^(published|released)\s+\S+/i.exec(s);
  if (releaseAct) {
    return { actionTag: releaseAct[1]!.toLowerCase(), summary: s };
  }

  return { summary: s };
}

function buildParsedEventItem(
  batchSource: string,
  raw: { ref: string; actor: string; title: string; time: string; summary: string },
): ParsedEventItem {
  const ref = raw.ref.trim();
  const gh = parseGitHubRef(ref);
  const isGh = batchSource.trim().toLowerCase() === "github" || Boolean(gh);
  const extracted = isGh ? extractGitHubAction(raw.summary) : { summary: raw.summary.trim() };
  return {
    ref,
    shortRef: formatShortRef(ref),
    actor: raw.actor.trim(),
    title: raw.title.trim(),
    time: raw.time.trim(),
    summary: extracted.summary,
    ...(extracted.actionTag ? { actionTag: extracted.actionTag } : {}),
    ...(gh ? { gh } : {}),
  };
}

export function parseExternalEventBatch(
  source: string,
  text: string,
  preBatch?: ChatMessageItem["batch"],
): ParsedEventBatch | undefined {
  if (preBatch) {
    const batchSource = (preBatch.source || source || "event").trim();
    const isMail = isMailEventSource(batchSource, preBatch.heading);
    const heading = preBatch.heading || (isMail ? "新邮件" : "事件");
    const items = (preBatch.items ?? []).map((it) =>
      buildParsedEventItem(batchSource, {
        ref: it.ref,
        actor: it.actor,
        title: it.title,
        time: it.time,
        summary: it.summary,
      }),
    );
    return {
      source: batchSource,
      isMail,
      heading,
      count: typeof preBatch.count === "number" ? preBatch.count : items.length,
      time: preBatch.time ?? "",
      items,
      extra: preBatch.extra ?? 0,
      tail: preBatch.tail ?? "",
    };
  }

  const normalized = stripExplainBlock(String(text || "").replace(/\r\n/g, "\n")).trimEnd();
  if (!normalized) return undefined;
  const lines = normalized.split("\n");
  const headMatch = BATCH_HEAD_RE.exec(lines[0] ?? "");
  if (!headMatch) return undefined;

  const batchSource = headMatch[1]!.trim();
  const heading = headMatch[2]!;
  const count = Number(headMatch[3]) || 0;
  const time = headMatch[4]!;
  const isMail = isMailEventSource(batchSource || source, heading);

  const items: ParsedEventItem[] = [];
  let current: { ref: string; actor: string; title: string; time: string; summaryLines: string[] } | null = null;
  let extra = 0;
  let afterExtra = false;
  const tailLines: string[] = [];

  const flushCurrent = () => {
    if (!current) return;
    items.push(
      buildParsedEventItem(batchSource, {
        ref: current.ref,
        actor: current.actor,
        title: current.title,
        time: current.time,
        summary: current.summaryLines.join("\n").trim(),
      }),
    );
    current = null;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmedLine = line.trim();
    const extraMatch = BATCH_EXTRA_RE.exec(trimmedLine);
    if (extraMatch) {
      flushCurrent();
      extra = Number(extraMatch[1]) || 0;
      afterExtra = true;
      continue;
    }
    const itemMatch = BATCH_ITEM_RE.exec(line);
    if (itemMatch && !afterExtra) {
      flushCurrent();
      const refAndActor = itemMatch[2]!;
      const sep = refAndActor.indexOf(" · ");
      const ref = sep >= 0 ? refAndActor.slice(0, sep).trim() : refAndActor.trim();
      const actor = sep >= 0 ? refAndActor.slice(sep + 3).trim() : "";
      current = {
        ref,
        actor,
        title: itemMatch[3]!.trim(),
        time: itemMatch[4]!.trim(),
        summaryLines: [],
      };
      continue;
    }
    if (current) {
      const unindented = line.replace(/^ {1,3}/, "").trimEnd();
      if (unindented.trim()) current.summaryLines.push(unindented.trim());
    } else if (trimmedLine) {
      tailLines.push(trimmedLine);
    }
  }
  flushCurrent();

  return {
    source: batchSource,
    isMail,
    heading,
    count: count || items.length,
    time,
    items,
    extra,
    tail: tailLines.join("\n"),
  };
}

function parseScheduleBody(rawBody: string): { prompt: string; recentRuns?: string } {
  const withoutExplain = stripExplainBlock(rawBody).trimEnd();
  const runMatch = /(?:^|\n)\[最近运行\]\s*([^\n]*)\s*$/.exec(withoutExplain);
  if (!runMatch) {
    return { prompt: withoutExplain.trim() };
  }
  const prompt = withoutExplain.slice(0, runMatch.index).trim();
  const recentRaw = runMatch[1]!.trim();
  return {
    prompt,
    ...(recentRaw ? { recentRuns: recentRaw } : {}),
  };
}

function parseSubagentCard(tagKind: string, id: string, task: string, restBody: string): ParsedSubagentReport {
  const rawTag = `[子 agent ${tagKind}]`;
  const statusMap: Record<string, { label: string; tone: "ok" | "warn" | "err" }> = {
    完成: { label: "任务完成", tone: "ok" },
    失败: { label: "任务失败", tone: "err" },
    超时: { label: "任务超时", tone: "err" },
    进度巡检: { label: "进度巡检", tone: "warn" },
    疑似停滞: { label: "疑似停滞", tone: "err" },
    状态同步: { label: "状态同步", tone: "warn" },
  };
  const meta = statusMap[tagKind] ?? { label: tagKind, tone: "warn" };
  const cleanId = id.trim();
  const trimmedRest = stripExplainBlock(restBody).trim();
  const calloutMatch = SUBAGENT_CALLOUT_RE.exec(trimmedRest);
  if (calloutMatch) {
    const calloutKind = calloutMatch[1] === "结果" ? "结果" : "进度";
    const calloutText = calloutMatch[2]!.trim();
    const body = calloutMatch[3]!.trim();
    return {
      statusLabel: meta.label,
      rawTag,
      tone: meta.tone,
      subagentId: cleanId,
      shortId: cleanId.slice(0, 8),
      task: task.trim(),
      calloutKind,
      calloutText,
      body,
    };
  }
  return {
    statusLabel: meta.label,
    rawTag,
    tone: meta.tone,
    subagentId: cleanId,
    shortId: cleanId.slice(0, 8),
    task: task.trim(),
    body: trimmedRest,
  };
}

export function parseChatCard(msg: ChatMessageItem): ParsedChatCard {
  const source = String(msg.source || "").trim().toLowerCase();
  const rawText = String(msg.text || "").replace(/\r\n/g, "\n");

  if (
    msg.batch ||
    source === "github" ||
    source === "outlook" ||
    source === "gmail" ||
    source === "mailbox" ||
    source === "event" ||
    rawText.startsWith("[外部事件]")
  ) {
    const batch = parseExternalEventBatch(source, rawText, msg.batch);
    if (batch) return { kind: "event_batch", batch };
  }

  if (source === "mail" || source === "outlook" || source === "gmail" || source === "mailbox") {
    const cleaned = stripExplainBlock(rawText).trim();
    const deliverMatch = DELIVER_MAIL_RE.exec(cleaned);
    if (deliverMatch) {
      const explicitName = (msg.name || "").trim();
      const sender = explicitName && explicitName !== "Mail" ? explicitName : deliverMatch[1]!.trim() || "外部来信";
      const subject = deliverMatch[2]!.trim();
      return {
        kind: "inbound_mail",
        sender,
        ...(subject ? { subject } : {}),
        body: deliverMatch[3]!.trim(),
      };
    }
    const subjMatch = SUBJECT_HEADER_RE.exec(cleaned);
    if (subjMatch) {
      const subject = subjMatch[1]!.trim();
      return {
        kind: "inbound_mail",
        sender: (msg.name || "").trim() || "外部来信",
        ...(subject ? { subject } : {}),
        body: subjMatch[2]!.trim(),
      };
    }
    return {
      kind: "inbound_mail",
      sender: (msg.name || "").trim() || "外部来信",
      body: cleaned,
    };
  }

  const subMatch = SUBAGENT_REPORT_RE.exec(rawText);
  if (subMatch) {
    return {
      kind: "subagent_report",
      report: parseSubagentCard(subMatch[1]!, subMatch[2]!, subMatch[3]!, subMatch[4] ?? ""),
    };
  }
  if (source === "subagent") {
    const isErr = msg.status === "failed" || msg.status === "error";
    return {
      kind: "subagent_report",
      report: {
        statusLabel: isErr ? "任务失败" : "状态同步",
        rawTag: isErr ? "[子 agent 失败]" : "[子 agent 状态同步]",
        tone: isErr ? "err" : "warn",
        subagentId: "",
        shortId: "subagent",
        task: (msg.name || "").trim() || "子任务汇报",
        body: stripExplainBlock(rawText).trim(),
      },
    };
  }

  const strippedScheduleText = stripExplainBlock(rawText).trim();
  const commitMatch = COMMITMENT_RE.exec(strippedScheduleText);
  if (commitMatch) {
    const detail = commitMatch[4]?.trim();
    return {
      kind: "commitment",
      commitment: {
        shortId: commitMatch[1]!.trim().slice(0, 8),
        title: commitMatch[2]!.trim(),
        body: commitMatch[3]!.trim(),
        ...(detail ? { detail } : {}),
      },
    };
  }

  const propMatch = PROPOSAL_RE.exec(strippedScheduleText);
  if (propMatch) {
    const proposalId = propMatch[1]!.trim();
    return {
      kind: "proposal",
      proposal: {
        proposalId,
        shortId: proposalId.slice(0, 8),
        action: propMatch[2]!.trim(),
        summary: propMatch[3]!.trim(),
        payload: propMatch[4]!.trim(),
        note: (propMatch[5] ?? "").trim(),
      },
    };
  }

  const schedMatch = SCHEDULE_RE.exec(rawText);
  if (schedMatch) {
    const lunarHint = schedMatch[3]?.trim();
    const ordinal = schedMatch[4]?.trim();
    const creator = schedMatch[5]?.trim();
    const targetHint = schedMatch[6]?.trim();
    const { prompt, recentRuns } = parseScheduleBody(schedMatch[7] ?? "");
    return {
      kind: "schedule",
      schedule: {
        name: schedMatch[1]!.trim(),
        planTime: schedMatch[2]!.trim(),
        ...(lunarHint ? { lunarHint } : {}),
        ...(ordinal ? { ordinal } : {}),
        ...(creator ? { creator } : {}),
        ...(targetHint ? { targetHint } : {}),
        prompt,
        ...(recentRuns ? { recentRuns } : {}),
      },
    };
  }

  if (rawText.startsWith("[定时任务]")) {
    const fb = SCHEDULE_FALLBACK_RE.exec(rawText);
    if (fb) {
      const { prompt, recentRuns } = parseScheduleBody(fb[3] ?? "");
      return {
        kind: "schedule",
        schedule: {
          name: fb[1]!.trim(),
          planTime: (fb[2] ?? "").trim(),
          prompt,
          ...(recentRuns ? { recentRuns } : {}),
        },
      };
    }
  }

  if (source === "agent-in" || source === "agent-out") {
    const direction = source === "agent-in" ? "in" : "out";
    const peer = (msg.name || "").trim() || "Agent";
    const st = String(msg.status || "").trim().toLowerCase();
    let receiptLabel = direction === "in" ? "已接收" : "已投递";
    let receiptTone: "ok" | "warn" | "err" | "" = "";
    if (st === "accepted") {
      receiptLabel = "已入箱";
      receiptTone = "ok";
    } else if (st === "duplicate") {
      receiptLabel = "重复投递";
      receiptTone = "warn";
    } else if (st === "unconfirmed") {
      receiptLabel = "未确认";
      receiptTone = "warn";
    } else if (st === "failed" || st === "error") {
      receiptLabel = "投递失败";
      receiptTone = "err";
    } else if (st === "waiting" || st === "queued") {
      receiptLabel = "排队中";
      receiptTone = "warn";
    } else if (st === "done" || st === "sent") {
      receiptTone = "ok";
    } else if (st) {
      receiptLabel = st;
    }
    return {
      kind: "agent_comm",
      direction,
      peer,
      receiptLabel,
      receiptTone,
      body: rawText,
    };
  }

  const isSystem = !["web", "qq", "model", ""].includes(source);
  const alertMatch = /^\[(运行告警|恢复通知)\]\s*([\s\S]*)$/.exec(rawText);
  if (alertMatch) {
    const alertTag = alertMatch[1] === "恢复通知" ? "恢复通知" : "运行告警";
    return {
      kind: "standard",
      isSystem,
      alertTag,
      body: alertMatch[2]!,
    };
  }

  return {
    kind: "standard",
    isSystem,
    body: rawText,
  };
}

function splitBareUrlTrailing(rawUrl: string): { cleanUrl: string; trailing: string } {
  let end = rawUrl.length;
  while (end > 8) {
    const ch = rawUrl[end - 1]!;
    if (".,;:!?】）".includes(ch)) {
      end--;
      continue;
    }
    if (ch === ")") {
      const candidate = rawUrl.slice(0, end);
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < candidate.length; i++) {
        if (candidate[i] === "(") opens++;
        else if (candidate[i] === ")") closes++;
      }
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return { cleanUrl: rawUrl.slice(0, end), trailing: rawUrl.slice(end) };
}

function formatInlineTokens(raw: string, opts: { qqMedia?: boolean } | undefined, allowBold: boolean): string {
  if (!raw) return "";
  const pattern = allowBold
    ? /`([^`\n]+)`|\*\*([^\n*]+?(?:\*[^\n*]+?)*)\*\*|\[([^\]\n]+)\]\((https:\/\/[^\s<>"'()]+(?:\([^\s<>"'()]*\)[^\s<>"'()]*)*)\)|(https:\/\/[^\s<>"'，。、；：！？【】（「」『』《》\u4e00-\u9fff]+)|\[(image|file|record|audio|video|face|forward|reply)\]/gi
    : /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s<>"'()]+(?:\([^\s<>"'()]*\)[^\s<>"'()]*)*)\)|(https:\/\/[^\s<>"'，。、；：！？【】（「」『』《》\u4e00-\u9fff]+)|\[(image|file|record|audio|video|face|forward|reply)\]/gi;

  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(raw.slice(lastIndex, match.index));
    }
    if (allowBold) {
      const inlineCode = match[1];
      const boldBody = match[2];
      const linkLabel = match[3];
      const linkUrl = match[4];
      const bareUrl = match[5];
      const mediaKey = match[6];

      if (inlineCode !== undefined) {
        out += `<code class="chat-inline-code">${escapeHtml(inlineCode)}</code>`;
      } else if (boldBody !== undefined) {
        out += `<strong>${formatInlineTokens(boldBody, opts, false)}</strong>`;
      } else if (linkLabel !== undefined && linkUrl !== undefined) {
        out += `<a class="chat-ext-link" href="${escapeHtml(linkUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkLabel)}</a>`;
      } else if (bareUrl !== undefined) {
        const { cleanUrl, trailing } = splitBareUrlTrailing(bareUrl);
        out += `<a class="chat-ext-link" href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(cleanUrl)}</a>${escapeHtml(trailing)}`;
      } else if (mediaKey !== undefined) {
        const lowerKey = mediaKey.toLowerCase();
        const label = opts?.qqMedia ? QQ_MEDIA_LABELS[lowerKey] : undefined;
        if (label) {
          out += `<span class="chat-media-chip" title="[${escapeHtml(lowerKey)}]">${escapeHtml(label)}</span>`;
        } else {
          out += escapeHtml(match[0]);
        }
      } else {
        out += escapeHtml(match[0]);
      }
    } else {
      const inlineCode = match[1];
      const linkLabel = match[2];
      const linkUrl = match[3];
      const bareUrl = match[4];
      const mediaKey = match[5];

      if (inlineCode !== undefined) {
        out += `<code class="chat-inline-code">${escapeHtml(inlineCode)}</code>`;
      } else if (linkLabel !== undefined && linkUrl !== undefined) {
        out += `<a class="chat-ext-link" href="${escapeHtml(linkUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkLabel)}</a>`;
      } else if (bareUrl !== undefined) {
        const { cleanUrl, trailing } = splitBareUrlTrailing(bareUrl);
        out += `<a class="chat-ext-link" href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(cleanUrl)}</a>${escapeHtml(trailing)}`;
      } else if (mediaKey !== undefined) {
        const lowerKey = mediaKey.toLowerCase();
        const label = opts?.qqMedia ? QQ_MEDIA_LABELS[lowerKey] : undefined;
        if (label) {
          out += `<span class="chat-media-chip" title="[${escapeHtml(lowerKey)}]">${escapeHtml(label)}</span>`;
        } else {
          out += escapeHtml(match[0]);
        }
      } else {
        out += escapeHtml(match[0]);
      }
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < raw.length) {
    out += escapeHtml(raw.slice(lastIndex));
  }
  return out;
}

export function formatChatProse(text: string, opts?: { qqMedia?: boolean }): string {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) return "";

  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let paraLines: string[] = [];
  let quoteLines: string[] = [];
  let listKind: "ul" | "ol" | null = null;
  let listItems: string[] = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    blocks.push(`<p class="chat-prose-p">${paraLines.map((l) => formatInlineTokens(l, opts, true)).join("<br>")}</p>`);
    paraLines = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    blocks.push(
      `<blockquote class="chat-prose-quote">${quoteLines.map((l) => formatInlineTokens(l, opts, true)).join("<br>")}</blockquote>`,
    );
    quoteLines = [];
  };

  const flushList = () => {
    if (!listKind || !listItems.length) return;
    const tag = listKind;
    blocks.push(
      `<${tag} class="chat-prose-list">${listItems.map((item) => `<li>${formatInlineTokens(item, opts, true)}</li>`).join("")}</${tag}>`,
    );
    listKind = null;
    listItems = [];
  };

  const flushAll = () => {
    flushPara();
    flushQuote();
    flushList();
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fenceOpen = /^\s*```([^\n`]*)$/.exec(line);
    if (fenceOpen) {
      flushAll();
      const lang = fenceOpen[1]!.trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const codeBody = escapeHtml(codeLines.join("\n"));
      if (lang) {
        blocks.push(
          `<div class="chat-code-wrap"><div class="chat-code-head"><span>${escapeHtml(lang)}</span></div><pre class="chat-code"><code>${codeBody}</code></pre></div>`,
        );
      } else {
        blocks.push(`<pre class="chat-code"><code>${codeBody}</code></pre>`);
      }
      continue;
    }

    if (!line.trim()) {
      flushAll();
      i++;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      flushAll();
      blocks.push(`<h4 class="chat-prose-h">${formatInlineTokens(headingMatch[2]!.trim(), opts, true)}</h4>`);
      i++;
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]!);
      i++;
      continue;
    }

    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      flushPara();
      flushQuote();
      if (listKind && listKind !== "ul") flushList();
      listKind = "ul";
      listItems.push(ulMatch[1]!);
      i++;
      continue;
    }

    const olMatch = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (olMatch) {
      flushPara();
      flushQuote();
      if (listKind && listKind !== "ol") flushList();
      listKind = "ol";
      listItems.push(olMatch[1]!);
      i++;
      continue;
    }

    flushQuote();
    flushList();
    paraLines.push(line);
    i++;
  }

  flushAll();
  return blocks.join("");
}

function cleanArchiveMessageText(raw: string): string {
  return String(raw || "")
    .replace(/<turn-context>[\s\S]*?<\/turn-context>/gi, " ")
    .replace(/<turn-context>[\s\S]*$/gi, " ")
    .replace(/\[Turn Context\][\s\S]*$/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clampPreview(text: string, maxLen = 72): string {
  if (text.length <= maxLen) return text;
  let cut = maxLen - 1;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return `${text.slice(0, cut).trimEnd()}…`;
}

export function summarizeArchiveEntry(entry: ArchivedHistoryEntry): {
  kindLabel: string;
  toneClass: string;
  roleSummary: string;
  preview: string;
} {
  let kindLabel = entry.kind || "记录";
  let toneClass = "is-system";
  if (entry.kind === "pi.user") {
    kindLabel = "用户输入";
    toneClass = "is-user";
  } else if (entry.kind === "pi.assistant") {
    kindLabel = "Joule 回复";
    toneClass = "is-assistant";
  } else if (entry.kind === "pi.tool-result") {
    kindLabel = "工具结果";
    toneClass = "is-tool";
  } else if (entry.kind === "pi.system") {
    kindLabel = "系统记录";
    toneClass = "is-system";
  }

  const roleSummary =
    entry.messages
      .map((m) => m.toolName || m.role)
      .filter(Boolean)
      .join(" / ") ||
    entry.archiveLabel ||
    "";

  const snippets: string[] = [];
  for (const m of entry.messages) {
    const cleaned = cleanArchiveMessageText(m.text);
    if (cleaned) snippets.push(cleaned);
  }
  const combined = snippets.join(" · ") || entry.archiveLabel || "(无文本内容)";
  return {
    kindLabel,
    toneClass,
    roleSummary,
    preview: clampPreview(combined, 72),
  };
}
