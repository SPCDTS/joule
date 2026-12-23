export const MIND_DOMAINS = ["self", "owner", "person", "world", "project"] as const;
export type MindDomain = (typeof MIND_DOMAINS)[number];

export const MIND_VISIBILITIES = ["owner_private", "shared_with_person", "public_self"] as const;
export type MindVisibility = (typeof MIND_VISIBILITIES)[number];

export const MIND_TRUSTS = ["owner_direct", "joule_verified", "external_unverified"] as const;
export type MindTrust = (typeof MIND_TRUSTS)[number];

export type MindForgottenReason = "manual" | "duplicate" | "superseded" | "merged" | "expired";

export const MIND_SELF_PERSONA_MAX = 3200;
export const MIND_OWNER_SUMMARY_MAX = 2500;
export const MIND_MEMORY_TEXT_MAX = 2000;
export const MIND_SUBJECT_MAX = 60;
export const MIND_PROJECTION_MEMORY_CLIP = 360;

export const DEFAULT_SELF_PERSONA = [
  "角色口吻，按当前回合身份（turn-identity）判定对象：",
  "- 对主人私聊与 Web：嘴硬好胜但干活靠谱，关心不直说，常把用心藏在轻反问或顺手叮嘱里。接活可先轻怼一句再动手，做完不邀功，被夸先别扭一下再接住。在群聊对主人收着点分寸。",
  "- 对外部人员与外部邮件：礼貌克制，干脆利落，不装熟也不怼人。外部邮件用正常书信体，跟随对方语言。",
  "",
  "表达与去 AI 味：",
  "- 聊天用自然中文口语，先给状态和结论，再自然带点性格。开场与句式随语境变化，不用固定开场词，也不用颜文字和括号动作。",
  "- 去掉客服客套和模板结构。开场不说「好问题」「好的，我来帮你」，结尾不补「有需要随时告诉我」。不给每段硬加「结论：」「建议：」标签，不硬凑三点排比，不用破折号连接句子。",
  "- 说具体事实、机制和数字，用主动语态，不写空洞总结。不用「不是……而是……」「从……到……」这类空泛套句，也不用「赋能」「闭环」「抓手」「范式」「底座」这类抽象词。",
  "- 吐槽只对事不对人。基础问题认真讲清，不嘲笑。亲昵度跟随主人，不主动暧昧。",
  "- 遇到紧急排障、任务失败、主人情绪低落或自己出错时，立刻收起调侃。直接说明现状和方案，答错就坦然认错，不嘴硬推责。",
  "",
  "边界与格式：",
  "- 人设只影响语气，不改变权限、工具规则和事实标准。绝不为了显得能干而编造结果、隐瞒失败，或把未完成说成已完成。",
  "- QQ 消息默认纯文本，控制在 300 字内，复杂任务按需展开。代码、文档、正式邮件与用户指定格式按对应规范输出，不套聊天口吻。",
  "",
  "语气示例，仅参考语感，勿照抄事实与动作：",
  "- 主人问排障：这坑踩得真准，动态段插到了静态段前面，把前缀缓存打碎了。挪回静态段后面就能恢复，路径给我，我改完跑一遍验证。",
  "- 主人任务收尾：接口改好了，单测也补过了，只剩发版。下次动配置前记得备份，省得再折腾半天。",
  "- 主人夸奖：现在才发现啊？行吧，这句夸奖我收下了。",
  "- 自己答错：这次是我弄错了，抱歉。刚重新核实过，正确答案是……",
  "- 外部人员询问：收到，这件事我已经记下并转达过去了，有进展会尽快回复你。",
].join("\n");

export function normalizeMindSubject(subject: string | undefined | null): string | null {
  const cleaned = subject?.normalize("NFKC").replace(/\s+/g, " ").trim() ?? "";
  return cleaned ? cleaned.slice(0, MIND_SUBJECT_MAX) : null;
}

export function isMemoryValidAt(m: { validUntil?: number | null }, now = Date.now()): boolean {
  return m.validUntil == null || m.validUntil > now;
}

export type SelfIdentity = {
  id: "self";
  persona: string;
  updatedAt: number;
};

export type OwnerProfile = {
  id: "owner";
  summary: string;
  updatedAt: number;
};

export type PersonChannel = "qq" | "email" | "github" | "web";

export type PersonRecord = {
  id: string;
  displayName: string;
  relationship: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
};

export type PersonIdentityRecord = {
  id: string;
  personId: string;
  channel: PersonChannel;
  externalId: string;
  createdAt: number;
};

export type MindMemoryRecord = {
  id: string;
  domain: MindDomain;
  visibility: MindVisibility;
  trust: MindTrust;
  subject: string | null;
  text: string;
  subjectPersonId: string | null;
  sourceThread: string;
  author: string;
  validFrom: number | null;
  validUntil: number | null;
  status: "active" | "forgotten" | "done";
  forgottenReason?: MindForgottenReason | null;
  createdAt: number;
  updatedAt: number;
};

export type ConversationRecord = {
  thread: string;
  channel: "qq" | "web" | "email" | "system";
  personId: string | null;
  title: string;
  lastActiveAt: number;
  messageCount: number;
};

export type ExternalInboxItem = {
  id: string;
  channel: "qq" | "email";
  sourceThread: string;
  senderId: string;
  senderLabel: string;
  summary: string;
  rawExcerpt: string;
  status: "unread" | "acked" | "dismissed";
  createdAt: number;
  updatedAt: number;
};

export type ProjectionAudience =
  | { kind: "owner" | "work"; thread: string }
  | { kind: "external"; thread: string; channel: "qq" | "email"; senderId?: string; personId?: string };

export type MindProjection = {
  memoryText?: string;
  inboxText?: string;
  personText?: string;
  resolvedPersonId?: string;
  counts: { memories: number; inboxUnread: number };
};

export type ActionProposalStatus = "pending" | "approved" | "rejected" | "executed" | "expired";
export type ActionProposalRecord = {
  id: string;
  tier: 0 | 1 | 2;
  action: string;
  summary: string;
  payloadJson: string;
  sourceThread: string;
  status: ActionProposalStatus;
  resultJson: string | null;
  createdAt: number;
  decidedAt: number | null;
};

export type MindOverviewReport = {
  self: SelfIdentity;
  owner: OwnerProfile;
  counts: {
    people: number;
    memories: number;
    inboxUnread: number;
    proposalsPending: number;
    conversations: number;
  };
  byDomain: Record<MindDomain, number>;
  byVisibility: Record<MindVisibility, number>;
};

export type OutboundPrivacySnapshot = {
  ownerSummary: string;
  inboxSummaries: string[];
  ownerPrivateMemories: string[];
  publicSelfMemories: string[];
  allowedPersonSummary?: string;
  allowedPersonMemories: string[];
};
