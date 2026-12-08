export type MindDomain = "self" | "owner" | "person" | "world" | "project" | "commitment";
export type MindVisibility = "owner_private" | "shared_with_person" | "public_self";
export type MindTrust = "owner_direct" | "joule_verified" | "external_unverified";

export type SelfIdentity = {
  id: "self";
  name: string;
  persona: string;
  boundaries: string;
  style: string;
  updatedAt: number;
};

export type OwnerProfile = {
  id: "owner";
  summary: string;
  preferences: string;
  updatedAt: number;
};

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
  channel: "qq" | "email" | "github" | "web";
  externalId: string;
  createdAt: number;
};

export type MindMemoryRecord = {
  id: string;
  domain: MindDomain;
  visibility: MindVisibility;
  trust: MindTrust;
  kind: string;
  text: string;
  subjectPersonId: string | null;
  sourceThread: string;
  author: string;
  dueAt: number | null;
  doneAt: number | null;
  status: "active" | "forgotten" | "done";
  createdAt: number;
  updatedAt: number;
};

export type CommitmentRecord = {
  id: string;
  title: string;
  detail: string;
  status: "active" | "done" | "cancelled";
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
  | { kind: "owner" | "work"; thread: string; queryText?: string }
  | { kind: "external"; thread: string; channel: "qq" | "email"; senderId?: string; personId?: string; queryText?: string };

export type MindProjection = {
  selfText?: string;
  ownerText?: string;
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
