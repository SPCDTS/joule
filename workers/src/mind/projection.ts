import { formatBeijingTime } from "../memory/types";
import { redactInPlace } from "../shared/redact";
import {
  MIND_DOMAINS,
  MIND_OWNER_PREFS_MAX,
  MIND_OWNER_SUMMARY_MAX,
  MIND_PROJECTION_MEMORY_CLIP,
  MIND_SELF_BOUNDARIES_MAX,
  MIND_SELF_PERSONA_MAX,
  MIND_SELF_STYLE_MAX,
  type CommitmentRecord,
  type ExternalInboxItem,
  type MindDomain,
  type MindMemoryRecord,
  type MindProjection,
  type OwnerProfile,
  type PersonRecord,
  type ProjectionAudience,
  type SelfIdentity,
} from "./types";

export interface ProjectionData {
  self?: SelfIdentity;
  owner?: OwnerProfile;
  memories: readonly MindMemoryRecord[];
  commitments: readonly CommitmentRecord[];
  inbox: readonly ExternalInboxItem[];
  person?: PersonRecord;
  domainCounts?: Partial<Record<MindDomain, number>>;
}

const OWNER_STANDING_RULE_CAP = 6;
const OWNER_FRESH_UNSYNTHESIZED_CAP = 6;
const EXTERNAL_PUBLIC_SELF_CAP = 3;
const EXTERNAL_PERSON_MEMORY_CAP = 6;

function clip(text: string, maxChars: number): string {
  const clean = text.trim();
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + "…";
}

function renderSelf(self: SelfIdentity | undefined): string | undefined {
  if (!self) return undefined;
  const parts: string[] = [];
  if (self.persona.trim()) parts.push(clip(self.persona, MIND_SELF_PERSONA_MAX));
  if (self.boundaries.trim()) parts.push(`边界：${clip(self.boundaries, MIND_SELF_BOUNDARIES_MAX)}`);
  if (self.style.trim()) parts.push(`风格：${clip(self.style, MIND_SELF_STYLE_MAX)}`);
  return parts.length ? parts.join("\n") : undefined;
}

function renderOwner(owner: OwnerProfile | undefined): string | undefined {
  if (!owner) return undefined;
  const summary = owner.summary.trim() ? clip(owner.summary, MIND_OWNER_SUMMARY_MAX) : "";
  const prefs = owner.preferences.trim() ? `偏好：${clip(owner.preferences, MIND_OWNER_PREFS_MAX)}` : "";
  const joined = [summary, prefs].filter(Boolean).join("\n");
  return joined || undefined;
}

function selectOwnerMemories(
  memories: readonly MindMemoryRecord[],
  owner: OwnerProfile | undefined,
  domainCounts?: Partial<Record<MindDomain, number>>,
): { lines: string[]; count: number } {
  const eligible = memories.filter(m => m.status === "active" && m.trust !== "external_unverified");
  const selected: MindMemoryRecord[] = [];
  const picked = new Set<string>();
  const take = (items: readonly MindMemoryRecord[], cap: number) => {
    let added = 0;
    for (const item of items) {
      if (added >= cap) break;
      if (picked.has(item.id)) continue;
      picked.add(item.id);
      selected.push(item);
      added++;
    }
  };

  const standing = [...eligible]
    .filter(m => m.kind === "rule" || (m.kind === "preference" && m.author !== "extractor"))
    .sort((a, b) =>
      Number(a.author === "extractor") - Number(b.author === "extractor") ||
      Number(b.kind === "rule") - Number(a.kind === "rule") ||
      b.updatedAt - a.updatedAt,
    );
  take(standing, OWNER_STANDING_RULE_CAP);

  const hasSynthesizedSummary = Boolean(owner?.summary.trim());
  const watermark = hasSynthesizedSummary ? (owner?.updatedAt ?? 0) : 0;
  const freshAfterSynthesis = [...eligible]
    .filter(m => m.kind !== "episode" && (!hasSynthesizedSummary || m.updatedAt > watermark))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  take(freshAfterSynthesis, OWNER_FRESH_UNSYNTHESIZED_CAP);

  const lines = selected.map(m => `- [${m.domain}/${m.kind || "fact"}] ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`);

  const countsMap = new Map<MindDomain, number>();
  if (domainCounts) {
    for (const d of MIND_DOMAINS) {
      const n = Number(domainCounts[d] ?? 0);
      if (n > 0) countsMap.set(d, n);
    }
  } else {
    for (const m of eligible) {
      countsMap.set(m.domain, (countsMap.get(m.domain) ?? 0) + 1);
    }
  }
  const totalCatalog = [...countsMap.values()].reduce((a, b) => a + b, 0);
  if (totalCatalog > selected.length) {
    const parts = MIND_DOMAINS.filter(d => (countsMap.get(d) ?? 0) > 0).map(d => `${d} ${countsMap.get(d)}`);
    lines.push(`（记忆库索引：${parts.join(" / ")}，共 ${totalCatalog} 条；具体历史、项目与联系人细节请按需调用 mind_recall）`);
  }

  return { lines, count: selected.length };
}

function selectExternalMemories(
  memories: readonly MindMemoryRecord[],
  audience: Extract<ProjectionAudience, { kind: "external" }>,
): { lines: string[]; count: number } {
  const publicSelf = memories
    .filter(m => m.status === "active" && m.visibility === "public_self" && (m.trust === "owner_direct" || m.trust === "joule_verified"))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, EXTERNAL_PUBLIC_SELF_CAP);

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
  const combined = [...publicSelf, ...personSelected];
  const lines = combined.map(m => `- [${m.domain}/${m.trust}] ${clip(m.text, MIND_PROJECTION_MEMORY_CLIP)}`);
  if (personEligible.length > EXTERNAL_PERSON_MEMORY_CAP) {
    lines.push(`（该联系人另有 ${personEligible.length - EXTERNAL_PERSON_MEMORY_CAP} 条历史记忆，需要时调用 mind_recall 检索）`);
  }
  return { lines, count: combined.length };
}

export function buildProjection(data: ProjectionData, audience: ProjectionAudience): MindProjection {
  const selfText = renderSelf(data.self);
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
      selfText,
      personText,
      memoryText: extMem.lines.length ? extMem.lines.join("\n") : undefined,
      resolvedPersonId: audience.personId,
      counts: { memories: extMem.count, commitments: 0, inboxUnread: 0 },
    };
  }

  const ownerMem = selectOwnerMemories(data.memories, data.owner, data.domainCounts);
  const ownerText = renderOwner(data.owner);
  const activeCommitments = data.commitments.filter(c => c.status === "active").slice(0, 10);
  const allUnreadInbox = data.inbox.filter(i => i.status === "unread");
  const unreadInbox = allUnreadInbox.slice(0, 5);

  return {
    selfText,
    ownerText,
    memoryText: ownerMem.lines.length ? ownerMem.lines.join("\n") : undefined,
    commitmentsText: activeCommitments.length
      ? activeCommitments.map(c => `- #${c.id.slice(0, 8)} ${clip(c.title, 120)}${c.dueAt ? `（截止 ${formatBeijingTime(c.dueAt)}）` : ""}`).join("\n")
      : undefined,
    inboxText: unreadInbox.length
      ? `未读外部收件箱（共 ${allUnreadInbox.length} 条，用 mind_inbox 处理）：\n` +
        unreadInbox.map(i => `- #${i.id.slice(0, 8)} [${i.channel}] ${clip(i.senderLabel || i.senderId, 40)}：${clip(i.summary, 160)}`).join("\n")
      : undefined,
    counts: { memories: ownerMem.count, commitments: activeCommitments.length, inboxUnread: allUnreadInbox.length },
  };
}
