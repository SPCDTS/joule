import { formatBeijingTime } from "../memory/types";
import { redactInPlace } from "../shared/redact";
import type {
  CommitmentRecord,
  ExternalInboxItem,
  MindMemoryRecord,
  MindProjection,
  OwnerProfile,
  PersonRecord,
  ProjectionAudience,
  SelfIdentity,
} from "./types";

export interface ProjectionData {
  self?: SelfIdentity;
  owner?: OwnerProfile;
  memories: readonly MindMemoryRecord[];
  commitments: readonly CommitmentRecord[];
  inbox: readonly ExternalInboxItem[];
  person?: PersonRecord;
}

function clip(text: string, maxChars: number): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + "…";
}

function renderSelf(self: SelfIdentity | undefined, audience: ProjectionAudience["kind"]): string | undefined {
  if (!self) return undefined;
  const parts: string[] = [];
  if (self.persona.trim() && audience !== "external") parts.push(clip(self.persona, 1200));
  if (self.boundaries.trim()) parts.push(`边界：${clip(self.boundaries, 400)}`);
  if (self.style.trim()) parts.push(`风格：${clip(self.style, 400)}`);
  if (!parts.length && audience === "external") return `你是 ${self.name}，独立的个人智能助手。严格遵守信息墙边界，不向外部会话透露主人的私人信息、待办或内部收件箱。`;
  return parts.length ? parts.join("\n") : undefined;
}

/**
 * 构建带信息墙隔离的 Mind 上下文投影：
 * - owner / work 视图包含 self、ownerProfile、owner_private/joule_verified 记忆、活跃承诺与外部收件箱摘要；
 * - external 视图严格屏蔽 ownerProfile、owner_private、承诺与收件箱，仅投影 public_self 与当前联系人的 shared_with_person。
 */
export function buildProjection(data: ProjectionData, audience: ProjectionAudience): MindProjection {
  if (audience.kind === "external") {
    const visibleMemories = data.memories.filter(m => {
      if (m.status !== "active") return false;
      if (m.visibility === "public_self") return m.trust === "owner_direct" || m.trust === "joule_verified";
      if (m.visibility !== "shared_with_person") return false;
      if (!audience.personId || m.subjectPersonId !== audience.personId) return false;
      return m.trust === "owner_direct" || m.trust === "joule_verified" || m.sourceThread === audience.thread;
    }).slice(0, 12);
    const personHead = data.person
      ? `当前外部联系人：${data.person.displayName}${data.person.relationship ? `（${data.person.relationship}）` : ""}`
      : "";
    const cleanNotes = data.person?.notes.trim() ? redactInPlace(data.person.notes.trim()).text : "";
    const personText = data.person
      ? clip(cleanNotes ? `${personHead}\n画像与备注：${clip(cleanNotes, 400)}` : personHead, 520)
      : undefined;
    const memoryText = visibleMemories.length
      ? visibleMemories.map(m => `- [${m.domain}/${m.trust}] ${clip(m.text, 240)}`).join("\n")
      : undefined;
    return {
      selfText: renderSelf(data.self, "external"),
      personText,
      memoryText,
      resolvedPersonId: audience.personId,
      counts: { memories: visibleMemories.length, commitments: 0, inboxUnread: 0 },
    };
  }

  const activeMemories = data.memories.filter(m => m.status === "active" && m.trust !== "external_unverified").slice(0, 20);
  const ownerParts = [data.owner?.summary.trim(), data.owner?.preferences.trim() ? `偏好：${data.owner.preferences.trim()}` : ""].filter(Boolean);
  const ownerText = ownerParts.length ? clip(ownerParts.join("\n"), 1200) : undefined;
  const activeCommitments = data.commitments.filter(c => c.status === "active").slice(0, 10);
  const unreadInbox = data.inbox.filter(i => i.status === "unread").slice(0, 5);

  return {
    selfText: renderSelf(data.self, audience.kind),
    ownerText,
    memoryText: activeMemories.length ? activeMemories.map(m => `- [${m.domain}/${m.visibility}] ${clip(m.text, 240)}`).join("\n") : undefined,
    commitmentsText: activeCommitments.length
      ? activeCommitments.map(c => `- #${c.id.slice(0, 8)} ${clip(c.title, 120)}${c.dueAt ? `（截止 ${formatBeijingTime(c.dueAt)}）` : ""}`).join("\n")
      : undefined,
    inboxText: unreadInbox.length
      ? `未读外部收件箱（共 ${data.inbox.filter(i => i.status === "unread").length} 条，用 mind_inbox 处理）：\n` +
        unreadInbox.map(i => `- [${i.channel}] ${clip(i.senderLabel || i.senderId, 40)}：${clip(i.summary, 160)}`).join("\n")
      : undefined,
    counts: { memories: activeMemories.length, commitments: activeCommitments.length, inboxUnread: data.inbox.filter(i => i.status === "unread").length },
  };
}
