export const MIND_DOMAINS = ["self", "owner", "person", "world", "project", "commitment"] as const;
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

export function normalizeMindSubject(subject: string | undefined | null): string | null {
  const cleaned = subject?.normalize("NFKC").replace(/\s+/g, " ").trim() ?? "";
  return cleaned ? cleaned.slice(0, MIND_SUBJECT_MAX) : null;
}

export function isMemoryValidAt(m: { validUntil?: number | null }, now = Date.now()): boolean {
  return m.validUntil == null || m.validUntil > now;
}

export type SelfIdentity = {
  id: "self";
  name: string;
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

export type CommitmentStatus = "active" | "done" | "cancelled";

export type CommitmentRecord = {
  id: string;
  title: string;
  detail: string;
  status: CommitmentStatus;
  dueAt: number | null;
  thread: string;
  personId: string | null;
  firedAt: number | null;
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
  commitmentsText?: string;
  inboxText?: string;
  personText?: string;
  resolvedPersonId?: string;
  counts: { memories: number; commitments: number; inboxUnread: number };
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
    commitmentsActive: number;
    inboxUnread: number;
    proposalsPending: number;
    conversations: number;
  };
  byDomain: Record<MindDomain, number>;
  byVisibility: Record<MindVisibility, number>;
};

export type OutboundPrivacySnapshot = {
  ownerSummary: string;
  commitmentTitles: string[];
  inboxSummaries: string[];
  ownerPrivateMemories: string[];
  publicSelfMemories: string[];
  allowedPersonSummary?: string;
  allowedPersonMemories: string[];
};
