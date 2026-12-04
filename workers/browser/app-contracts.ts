import { Type, type Static, type TSchema } from "typebox";
import { ModelSelectionSchema, SettingsSchema } from "../src/settings-schema";

export const Diagnostic = Type.Object({
  kind: Type.String(), status: Type.Optional(Type.Number()), oauthCode: Type.Optional(Type.String()),
  challenge: Type.Optional(Type.Boolean()), format: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()), cfRay: Type.Optional(Type.String()),
});
export type RefreshDiagnostic = Static<typeof Diagnostic>;

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const optionalText = Type.Optional(nullable(Type.String()));
const optionalNumber = Type.Optional(nullable(Type.Number()));
export const ModelSelection = ModelSelectionSchema;
export const ThreadStats = Type.Union([
  Type.Object({ error: Type.String() }),
  Type.Object({ inbound: Type.Object({ queued: Type.Number(), done: Type.Number(), failed: Type.Number() }), outbox: Type.Number(),
    memory: Type.Object({ active: Type.Number(), profileBytes: Type.Number() }),
    subagents: Type.Optional(Type.Object({ running: Type.Number() })), lastSentAt: optionalNumber }),
]);
export const Overview = Type.Object({
  commit: Type.String(), bridge: Type.Object({ connected: Type.Boolean(), selfId: optionalText, ignored: Type.Number() }),
  model: Type.Union([Type.Object({ ...ModelSelectionSchema.properties, subagentModel: Type.Optional(ModelSelection), backgroundModel: Type.Optional(ModelSelection), codexLoggedIn: Type.Optional(Type.Boolean()) }), Type.Object({ unavailable: Type.String() })]),
  threads: Type.Array(Type.Object({ key: Type.String(), name: Type.Optional(Type.String()), kind: Type.String(), stats: ThreadStats,
    sandbox: Type.Optional(Type.String()) })),
  sendRules: Type.Array(Type.Object({ scope: Type.String(), until: Type.Number() })),
  schedule: Type.Union([Type.Object({ error: Type.String() }), Type.Object({ active: Type.Number(), paused: Type.Number() })]),
  events: Type.Union([Type.Object({ error: Type.String() }), Type.Object({ held: Type.Number() })]),
  mcp: Type.Array(Type.Object({ server: Type.String(), login: Type.String(), credential: Type.String(), enabled: Type.Boolean(), tools: nullable(Type.Number()) })),
  configured: Type.Record(Type.String(), Type.Boolean()),
});
export type Overview = Static<typeof Overview>;
export const Subagents = Type.Array(Type.Object({ id: Type.String(), task: Type.String(), summary: Type.String(), status: Type.String(), createdAt: Type.Number(), lastActiveAt: Type.Number(),
  model: Type.Optional(ModelSelection), sandboxId: optionalText,
  deadline: optionalNumber, endedAt: optionalNumber, lastReportAt: optionalNumber, spawner: optionalText }));
export type Subagents = Static<typeof Subagents>;
export const EventDetail = Type.Object({ server: Type.Optional(Type.String()), action: Type.Optional(Type.String()), source: Type.Optional(Type.String()),
  platform: Type.Optional(Type.String()),
  tool: Type.Optional(Type.String()), ms: Type.Optional(Type.Number()), inputBytes: Type.Optional(Type.Number()), outputBytes: Type.Optional(Type.Number()),
  result: Type.Optional(Type.String()), tools: Type.Optional(Type.Number()), rejected: Type.Optional(Type.Number()), digest: Type.Optional(Type.String()),
  code: Type.Optional(Type.Union([Type.Number(), Type.String(), Type.Null()])), status: Type.Optional(Type.String()), results: Type.Optional(Type.Number()),
  provider: optionalText, calls: optionalNumber,
  commandLength: Type.Optional(Type.Number()), candidates: Type.Optional(Type.Number()), written: Type.Optional(Type.Number()), reason: Type.Optional(Type.String()),
  usage: Type.Optional(Type.Object({ totalTokens: Type.Optional(Type.Number()) })),
});
export type EventDetail = Static<typeof EventDetail>;
export const Events = Type.Object({ events: Type.Array(Type.Object({ id: Type.Optional(Type.Number()), at: Type.Number(), kind: Type.String(), detail: Type.Unknown() })), next: Type.Optional(Type.Number()) });
const Run = Type.Object({ fire_key: Type.Optional(Type.String()), status: Type.String(), ended_at: optionalNumber, started_at: optionalNumber, fire_at: Type.Number(), reason: optionalText, sent: optionalNumber, skipped_count: optionalNumber, note: optionalText });
export const Schedules = Type.Array(Type.Object({ id: Type.String(), revision: optionalNumber, name: Type.String(), prompt: Type.Optional(Type.String()), conversation: Type.String(), status: Type.String(),
  rule: Type.Union([Type.Object({ kind: Type.Literal("rrule"), rrule: Type.String(), dtstart: optionalNumber }), Type.Object({ kind: Type.Literal("at"), at: Type.Number() })]),
  runs: Type.Array(Run), pause_reason: optionalText, next_fire_at: optionalNumber, failures: Type.Number(),
  created_by: optionalText, created_at: optionalNumber, updated_at: optionalNumber,
}));
export type Schedule = Static<typeof Schedules>[number];
export const SourceSettings = Type.Object({ intervalS: Type.Number(), mergeWindowS: Type.Number(), budgetPerHour: Type.Number(),
  filters: Type.Object({ requireLabels: Type.Array(Type.String()), excludeLabels: Type.Array(Type.String()), excludeSenders: Type.Array(Type.String()) }),
  quietHours: Type.Optional(Type.Object({ start: Type.String(), end: Type.String() })),
});
import { RuleSchema, CommentFiltersSchema } from "../src/github/rules";
import { CapabilitiesSchema } from "../src/github/capability-model";
const GitHubUser = Type.Object({id:Type.Number(),login:Type.String()});
export const GitHubConnections = Type.Object({configured:Type.Boolean(),slug:Type.String(),identities:Type.Array(GitHubUser),
 installations:Type.Array(Type.Object({installationId:Type.Number(),user:GitHubUser,repositories:Type.Array(Type.Object({id:Type.Number(),name:Type.String()})),status:Type.Union([Type.Literal("active"),Type.Literal("revoked")]),until:Type.Number()}))});
export const GitHubView = Type.Object({
 connections:GitHubConnections,
 capabilities:Type.Optional(CapabilitiesSchema),
 diagnostics:Type.Optional(Type.Object({
  generic:Type.Optional(Type.Object({count:Type.Number(),capacity:Type.Number(),pendingCapacity:Type.Number()})),
  control:Type.Object({count:Type.Number(),capacity:Type.Number(),ttlMs:Type.Number()}),
  noise:Type.Object({count:Type.Number(),capacity:Type.Number(),ttlMs:Type.Number()}),legacyCount:Type.Number(),
 })),
 configured: Type.Boolean(), revision: Type.String(), count: Type.Number(), capacity: Type.Number(), pendingCapacity: Type.Number(),
 value: Type.Object({ repositoryIds:Type.Array(Type.Object({installationId:Type.Number(),repositoryId:Type.Number()})), selections: Type.Array(Type.String()), rules: Type.Optional(Type.Array(RuleSchema)), commentFilters:Type.Optional(CommentFiltersSchema), paused: Type.Boolean(), settings: SourceSettings }),
 receipts: Type.Array(Type.Object({ delivery_id: Type.String(), received_at: Type.Number(), repository: Type.String(), event: Type.String(),
 action: Type.String(), state: Type.String(), reason: Type.Union([Type.String(),Type.Null()]), outcome: Type.Union([Type.String(),Type.Null()]) })),
});
export type GitHubView = Static<typeof GitHubView>;

export const Sources = Type.Object({ sources: Type.Array(Type.Object({ id: Type.String(), paused: Type.Boolean(), degraded: Type.Boolean(),
  cursor: Type.Unknown(), lastPollAt: optionalNumber, held: Type.Number(), budget: Type.Object({ used: Type.Number(), perHour: Type.Number() }),
  pauseReason: optionalText, failures: Type.Number(), lastErrorCode: optionalText, configured: Type.Boolean(), settings: SourceSettings })),
  outlook: Type.Optional(Type.Object({ address: optionalText, reauth: Type.Boolean() })),
  github: GitHubView,
  watch: Type.Object({ topic: Type.Boolean(), expiration: optionalNumber }),
  runs: Type.Array(Type.Object({ source: Type.String(), status: Type.String(), deliveredAt: Type.Number(), events: Type.Number(), endedAt: optionalNumber })),
});
export type Sources = Static<typeof Sources>;
export const Settings = Type.Object({ value: SettingsSchema, defaults: SettingsSchema, overrides: nullable(SettingsSchema), revision: Type.String(), updatedAt: optionalNumber,
  applied: Type.Optional(Type.Boolean()) });
export type Settings = Static<typeof Settings>;
const Account = Type.Object({ id: Type.String(), label: Type.String(), status: Type.String(), catalogFailure: Type.Optional(Diagnostic) });
export const ModelView = Type.Object({ revision: Type.String(), current: ModelSelection, subagent: Type.Optional(ModelSelection), background: Type.Optional(ModelSelection),
  providers: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), available: Type.Boolean(), reason: Type.Optional(Type.String()),
    models: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })) })),
  codex: Type.Object({ status: Type.String(), loggedIn: Type.Boolean(), needsReauth: Type.Optional(Type.Boolean()), email: optionalText,
    imageGeneration: Type.Optional(Type.Boolean()), hasCredential: Type.Boolean(), flow: optionalText, expiresAt: optionalNumber,
    refreshFailure: Type.Optional(Type.Intersect([Diagnostic, Type.Object({ at: Type.Number() })])), catalogFailure: Type.Optional(Diagnostic),
    accounts: Type.Array(Account), activeId: optionalText }),
});
export type ModelView = Static<typeof ModelView>;
export const Profile = Type.Object({ text: Type.String(), revision: Type.String() });
export type Profile = Static<typeof Profile>;
export const MemoryRow = Type.Object({ id: Type.Number(), text: Type.String(), kind: Type.String(), status: Type.String(), subject: optionalText,
  since: optionalNumber, until: optionalNumber, due_at: optionalNumber, done_at: optionalNumber, source_scope: optionalText, source_message_id: optionalText, confidence: Type.Optional(Type.Number()), recall_count: Type.Optional(Type.Number()), author: Type.String(), updated_at: Type.Number() });
export const MemoryView = Type.Object({ profile: Profile, memories: Type.Array(MemoryRow) });
export type MemoryView = Static<typeof MemoryView>;
export const MemoryList = Type.Object({ items: Type.Array(MemoryRow), total: Type.Number(), profile: Profile });
export const Skills = Type.Object({ skills: Type.Array(Type.Object({ name: Type.String(), description: Type.String(), files: Type.Array(Type.Unknown()), enabled: Type.Boolean() })) });
export type Skills = Static<typeof Skills>["skills"];
export const Skill = Type.Object({ name: Type.String(), body: Type.String(), files: Type.Record(Type.String(), Type.String()) });
export const StatusResult = Type.Object({ status: Type.String() });
export const ScheduleResult = Type.Object({ status: Type.Optional(Type.String()), name: Type.Optional(Type.String()), next_fire_at: optionalNumber });
export const UrlResult = Type.Object({ url: Type.String() });
export const TicketResult = Type.Object({ ticket: Type.String() });
export const RevokedResult = Type.Object({ revoked: Type.Boolean() });
export const RefreshResult = Type.Object({ results: Type.Array(Type.Object({ server: Type.String(), status: Type.String(), tools: Type.Number() })) });

export const StopResult = Type.Object({ stopped: Type.Boolean() });
export const ResetResult = Type.Object({ reset: Type.Boolean() });

const HealthStateSchema = Type.Union([
  Type.Literal("ready"),
  Type.Literal("degraded"),
  Type.Literal("unavailable"),
]);
export const HealthReport = Type.Object({
  overall: HealthStateSchema,
  sampledAt: Type.Number(),
  commit: Type.String(),
  components: Type.Object({
    worker: HealthStateSchema,
    bridge: HealthStateSchema,
    model: HealthStateSchema,
    requests: HealthStateSchema,
    r2: HealthStateSchema,
    events: HealthStateSchema,
    schedule: HealthStateSchema,
    sandbox: HealthStateSchema,
    mcp: HealthStateSchema,
  }),
  alerts: Type.Union([Type.Null(), Type.Object({ active: Type.Number(), unacked: Type.Number() })]),
  requests: Type.Union([Type.Null(), Type.Object({
    detailBytes: Type.Number(),
    maxDetailBytes: Type.Number(),
    detailUtilization: Type.Number(),
    recentErrors1h: Type.Number(),
    recentWarns1h: Type.Number(),
    latencyMs: Type.Number(),
  })]),
  r2: Type.Object({ status: HealthStateSchema }),
  mcp: Type.Optional(Type.Union([Type.Null(), Type.Array(Type.Object({
    server: Type.String(),
    enabled: Type.Boolean(),
    login: Type.String(),
    tools: Type.Union([Type.Number(), Type.Null()]),
    issue: Type.Optional(Type.String()),
    health: Type.Optional(Type.Object({
      calls: Type.Number(),
      failed: Type.Number(),
      lastCallOk: Type.Optional(Type.Boolean()),
      consecutiveFailures: Type.Optional(Type.Number()),
      lastError: Type.Optional(Type.String()),
      catalogStatus: Type.Optional(Type.String()),
      catalogCode: Type.Optional(Type.String()),
    })),
  }))])),
});
export type HealthReport = Static<typeof HealthReport>;
