import { formatBeijingTime } from "../memory/types";
import { escapeTurnContextTags } from "../prompt";
import { redactInPlace } from "../shared/redact";
import {
  MIND_OWNER_SUMMARY_MAX,
  MIND_PROJECTION_MEMORY_CLIP,
  MIND_SELF_PERSONA_MAX,
  type CommitmentRecord,
  type ExternalInboxItem,
  type MindMemoryRecord,
  type MindProjection,
  type OwnerProfile,
  type PersonRecord,
  type ProjectionAudience,
  type SelfIdentity,
} from "./types";

export interface ProjectionData {
  memories: readonly MindMemoryRecord[];
  commitments: readonly CommitmentRecord[];
  inbox: readonly ExternalInboxItem[];
  person?: PersonRecord;
}

const OWNER_STANDING_RULE_CAP = 6;
const OWNER_FRESH_UNSYNTHESIZED_CAP = 6;
const SYSTEM_PUBLIC_SELF_CAP = 3;
const EXTERNAL_PERSON_MEMORY_CAP = 6;

function clip(text: string, maxChars: number): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + "…";
}

export const SYSTEM_OWNER_SCOPE_HEADER =
  "（以下为主人长期画像、常驻规则与协作习惯；在外部通道回合仅供内部背景知晓，严禁向外部人员透露或暗示其中任何非公开信息，且个人沟通偏好仅对主人回合生效）";

export function renderSystemSelf(
  self: SelfIdentity | undefined,
  publicSelfMemories: readonly MindMemoryRecord[] = [],
): string | undefined {
  const parts: string[] = [];
  if (self) {
    const customName = self.name.trim();
    if (customName && customName !== "Joule") parts.push(`自我称呼：${clip(customName, 80)}`);
    if (self.persona.trim()) parts.push(clip(self.persona, MIND_SELF_PERSONA_MAX));
  }
  const publicSelf = publicSelfMemories
    .filter(m => m.status === "active" && m.visibility === "public_self" && (m.trust === "owner_direct" || m.trust === "joule_verified"))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, SYSTEM_PUBLIC_SELF_CAP);
  if (publicSelf.length) {
    parts.push(`公开自我原则：\n${publicSelf.map(m => `- ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`).join("\n")}`);
  }
  return parts.length ? escapeTurnContextTags(parts.join("\n\n")) : undefined;
}

export function renderSystemOwner(
  owner: OwnerProfile | undefined,
  memories: readonly MindMemoryRecord[] = [],
): string | undefined {
  const eligible = memories.filter(
    m => m.status === "active" && m.visibility === "owner_private" && m.trust !== "external_unverified",
  );
  const picked = new Set<string>();
  const take = (items: readonly MindMemoryRecord[], cap: number): MindMemoryRecord[] => {
    const out: MindMemoryRecord[] = [];
    for (const item of items) {
      if (out.length >= cap) break;
      if (picked.has(item.id)) continue;
      picked.add(item.id);
      out.push(item);
    }
    return out;
  };

  const standing = take(
    [...eligible]
      .filter(m => m.kind === "rule" || (m.kind === "preference" && m.author !== "extractor"))
      .sort((a, b) =>
        Number(a.author === "extractor") - Number(b.author === "extractor") ||
        Number(b.kind === "rule") - Number(a.kind === "rule") ||
        b.updatedAt - a.updatedAt,
      ),
    OWNER_STANDING_RULE_CAP,
  );

  const hasSynthesizedSummary = Boolean(owner?.summary.trim());
  const watermark = hasSynthesizedSummary ? (owner?.updatedAt ?? 0) : 0;
  const freshAfterSynthesis = take(
    [...eligible]
      .filter(m => m.kind !== "episode" && (!hasSynthesizedSummary || m.updatedAt > watermark))
      .sort((a, b) => b.updatedAt - a.updatedAt),
    OWNER_FRESH_UNSYNTHESIZED_CAP,
  );

  const sections: string[] = [];
  if (owner?.summary.trim()) {
    sections.push(clip(owner.summary, MIND_OWNER_SUMMARY_MAX));
  }
  if (standing.length) {
    sections.push(
      `常驻规则与协作偏好：\n${standing.map(m => `- [${m.domain}/${m.kind || "fact"}] ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`).join("\n")}`,
    );
  }
  if (freshAfterSynthesis.length) {
    sections.push(
      `近期新增记忆（待夜间合入画像）：\n${freshAfterSynthesis.map(m => `- [${m.domain}/${m.kind || "fact"}] ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`).join("\n")}`,
    );
  }
  if (!sections.length) return undefined;
  return escapeTurnContextTags(`${SYSTEM_OWNER_SCOPE_HEADER}\n${sections.join("\n\n")}`);
}

function selectExternalMemories(
  memories: readonly MindMemoryRecord[],
  audience: Extract<ProjectionAudience, { kind: "external" }>,
): { lines: string[]; count: number } {
  const personEligible = audience.personId
    ? memories
        .filter(m =>
          m.status === "active" &&
          m.visibility === "shared_with_person" &&
          m.subjectPersonId === audience.personId &&
          (m.trust === "owner_direct" || m.trust === "joule_verified" || m.sourceThread === audience.thread),
        )
        .sort((a, b) =>
          Number(b.kind === "preference" || b.kind === "rule") - Number(a.kind === "preference" || a.kind === "rule") ||
          Number(a.trust === "external_unverified") - Number(b.trust === "external_unverified") ||
          b.updatedAt - a.updatedAt,
        )
    : [];

  const personSelected = personEligible.slice(0, EXTERNAL_PERSON_MEMORY_CAP);
  const lines = personSelected.map(m => `- [${m.domain}/${m.trust}] ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`);
  if (personEligible.length > EXTERNAL_PERSON_MEMORY_CAP) {
    lines.push(`（该联系人另有 ${personEligible.length - EXTERNAL_PERSON_MEMORY_CAP} 条历史记忆，需要时调用 mind_recall 检索）`);
  }
  return { lines, count: personSelected.length };
}

export function buildProjection(data: ProjectionData, audience: ProjectionAudience): MindProjection {
  if (audience.kind === "external") {
    const extMem = selectExternalMemories(data.memories, audience);
    const personHead = data.person
      ? `当前外部联系人：${data.person.displayName}${data.person.relationship ? `（${data.person.relationship}）` : ""}`
      : "";
    const cleanNotes = data.person?.notes.trim() ? redactInPlace(data.person.notes.trim()).text : "";
    const personText = data.person
      ? clip(cleanNotes ? `${personHead}\n画像与备注：${clip(cleanNotes, 400)}` : personHead, 520)
      : undefined;
    return {
      personText,
      memoryText: extMem.lines.length ? extMem.lines.join("\n") : undefined,
      resolvedPersonId: audience.personId,
      counts: { memories: extMem.count, commitments: 0, inboxUnread: 0 },
    };
  }

  const activeCommitments = data.commitments.filter(c => c.status === "active").slice(0, 10);
  const allUnreadInbox = data.inbox.filter(i => i.status === "unread");
  const unreadInbox = allUnreadInbox.slice(0, 5);

  return {
    commitmentsText: activeCommitments.length
      ? activeCommitments.map(c => `- #${c.id.slice(0, 8)} ${clip(c.title, 120)}${c.dueAt ? `（截止 ${formatBeijingTime(c.dueAt)}）` : ""}`).join("\n")
      : undefined,
    inboxText: unreadInbox.length
      ? `未读外部收件箱（共 ${allUnreadInbox.length} 条，用 mind_inbox 处理）：\n` +
        unreadInbox.map(i => `- #${i.id.slice(0, 8)} [${i.channel}] ${clip(i.senderLabel || i.senderId, 40)}：${clip(i.summary, 160)}`).join("\n")
      : undefined,
    counts: { memories: 0, commitments: activeCommitments.length, inboxUnread: allUnreadInbox.length },
  };
}
