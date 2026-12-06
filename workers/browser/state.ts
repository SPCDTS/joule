import type { Static } from "typebox";
import type * as C from "./app-contracts";
import type * as ReqC from "./request-contracts";

export type SourceFields = Record<
  "intervalS" | "mergeWindowS" | "budgetPerHour" | "requireLabels" | "excludeLabels" | "excludeSenders" | "quietStart" | "quietEnd",
  HTMLInputElement
>;

export interface AppState {
  overview: C.Overview | null;
  health: C.HealthReport | null;
  settings: C.Settings | null;
  model: C.ModelView | null;
  eventKind: string;
  eventResult: string;
  eventThread: string;
  before: number | undefined;
  history: (number | undefined)[];
  next: number | undefined;
  eventsVersion: number;
  expandedEvents: Set<string>;
  memoryNs: string;
  memoryQuery: string;
  profile: C.Profile | null;
  skills: C.Skills;
  armedSkill: string | null;
  healthTimer: number | undefined;
  noticeTimer: number | undefined;
  subagents: Record<string, { list: C.Subagents | null }>;
  schedules: C.Schedule[];
  armedSchedule: string | null;
  scheduleFilter: string;
  scheduleQuery: string;
  expandedSchedules: Set<string>;
  editingScheduleId: string | null;
  sources: C.Sources | null;
  editingSource: string | null;
  sourceForms: Record<string, HTMLDetailsElement>;
}

export const state: AppState = {
  overview: null,
  health: null,
  settings: null,
  model: null,
  eventKind: "",
  eventResult: "",
  eventThread: "owner",
  before: undefined,
  history: [],
  next: undefined,
  eventsVersion: 0,
  expandedEvents: new Set(),
  memoryNs: "owner",
  memoryQuery: "",
  profile: null,
  skills: [],
  armedSkill: null,
  healthTimer: undefined,
  noticeTimer: undefined,
  subagents: {},
  schedules: [],
  armedSchedule: null,
  scheduleFilter: "active",
  scheduleQuery: "",
  expandedSchedules: new Set(),
  editingScheduleId: null,
  sources: null,
  editingSource: null,
  sourceForms: {},
};

export interface ConsoleState {
  view: string;
  until: number;
  requestVersion: number;
  detailVersion: number;
  chat: ReqC.ChatTarget;
  chatVersion: number;
  fingerprint: string;
  timer: number | undefined;
  resizeTimer?: number;
  sending: boolean;
  epoch: number;
  pending: Static<typeof ReqC.PendingChat> | null;
  chatActive: boolean;
  requestActive: boolean;
  chatLoading: boolean;
  chatPendingReload: boolean;
  messages: Map<string, ReqC.ChatMessage>;
  progress: Map<string, ReqC.TurnProgress>;
  chatAfter: number | null;
  chatRevision?: number;
  chart?: { u: ReqC.Usage; since: number; until: number };
  awaitingInput?: string | null;
  locateTurn?: string | null;
}

export const cs: ConsoleState = {
  view: "usage",
  until: Date.now(),
  requestVersion: 0,
  detailVersion: 0,
  chat: { kind: "thread", thread: "owner" },
  chatVersion: 0,
  fingerprint: "",
  timer: undefined,
  sending: false,
  epoch: 0,
  pending: null,
  chatActive: false,
  requestActive: false,
  chatLoading: false,
  chatPendingReload: false,
  messages: new Map(),
  progress: new Map(),
  chatAfter: null,
};
