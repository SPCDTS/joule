import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const ms = Type.Number({ minimum: 0, maximum: 600_000 });
const SPAN_NAMES = ["probe", "health", "discover", "r2", "open", "catalog", "lease", "daemon", "bind", "fuse", "drain", "publish", "invalidate", "commit"] as const;
const STEP_NAMES = ["home", "machine", "connect", "attach", "project", "branch", "mount"] as const;

export const MountSpanSchema = Type.Object({
  name: Type.Enum(SPAN_NAMES),
  us: Type.Integer({ minimum: 0, maximum: 999_999_999 }),
}, strict);
export type MountSpan = Static<typeof MountSpanSchema>;

const step = Type.Object({
  name: Type.Enum(STEP_NAMES),
  ms,
  spans: Type.Array(MountSpanSchema, { maxItems: 24 }),
}, strict);
const mountTimingSchema = Type.Object({
  ms,
  startupMs: Type.Optional(ms),
  steps: Type.Array(step, { maxItems: 16 }),
}, strict);

export const MountProfile = Type.Object({
  mounted: Type.Literal(true),
  path: Type.String(),
  timing: Type.Optional(mountTimingSchema),
}, strict);
export type MountLockTiming = { mountLockQueuedAhead: number; mountLockWaitMs: number; mountLockHoldMs: number };
export type MountTiming = Static<typeof mountTimingSchema> & Partial<MountLockTiming> & { containerMs?: number; execRequestMs?: number; ipcMs?: number };

export const CliStepsSchema = Type.Object({
  dispatchMs: Type.Optional(ms),
  byNameMs: Type.Optional(ms),
  recordsMs: Type.Optional(ms),
  hostArgsMs: Type.Optional(ms),
  storeOpenMs: Type.Optional(ms),
  commitRpcMs: Type.Optional(ms),
  closeStoresMs: Type.Optional(ms),
  closeSessionsMs: Type.Optional(ms),
}, strict);
export type CliSteps = Static<typeof CliStepsSchema>;

const nonNegInt = Type.Integer({ minimum: 0 });
export const SandboxResourceSnapshotSchema = Type.Object({
  capturedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  helperUserCpuMs: Type.Optional(ms),
  helperSysCpuMs: Type.Optional(ms),
  helperMaxRssKb: Type.Optional(nonNegInt),
  cgroupMemoryBytes: Type.Optional(nonNegInt),
  cgroupMemoryPeakBytes: Type.Optional(nonNegInt),
  cgroupMemoryLimitBytes: Type.Optional(nonNegInt),
  cgroupCpuUsageMs: Type.Optional(ms),
  cgroupCpuUserMs: Type.Optional(ms),
  cgroupCpuSysMs: Type.Optional(ms),
  cgroupNrThrottled: Type.Optional(nonNegInt),
  cgroupThrottledMs: Type.Optional(ms),
  cgroupPidsCurrent: Type.Optional(nonNegInt),
  daemonPid: Type.Optional(Type.Integer({ minimum: 2 })),
  daemonRssKb: Type.Optional(nonNegInt),
  daemonHwmKb: Type.Optional(nonNegInt),
  daemonThreads: Type.Optional(nonNegInt),
  daemonCpuMs: Type.Optional(ms),
}, strict);
export type SandboxResourceSnapshot = Static<typeof SandboxResourceSnapshotSchema>;

export const SandboxDaemonStatsSchema = Type.Object({
  daemonPid: Type.Optional(Type.Integer({ minimum: 2 })),
  daemonStartedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  poolVacant: Type.Optional(nonNegInt),
  poolRunning: Type.Optional(nonNegInt),
  reservedVacant: Type.Optional(nonNegInt),
  reservedRunning: Type.Optional(nonNegInt),
  retainedCount: Type.Optional(nonNegInt),
  overlayBytes: Type.Optional(nonNegInt),
  sampledAt: Type.Integer({ minimum: 0 }),
}, strict);
export type SandboxDaemonStats = Static<typeof SandboxDaemonStatsSchema>;

export const OpHelperTimingSchema = Type.Object({
  helperMs: ms,
  startupMs: Type.Optional(ms),
  commandMs: Type.Optional(ms),
  resources: Type.Optional(SandboxResourceSnapshotSchema),
}, strict);
export type OpHelperTiming = Static<typeof OpHelperTimingSchema>;

export const CommitHelperTimingSchema = Type.Object({
  helperMs: ms,
  cliMs: ms,
  startupMs: Type.Optional(ms),
  daemonMs: Type.Optional(ms),
  spans: Type.Optional(Type.Array(MountSpanSchema, { maxItems: 24 })),
  cliSteps: Type.Optional(CliStepsSchema),
  traceReadMs: Type.Optional(ms),
  resources: Type.Optional(SandboxResourceSnapshotSchema),
}, strict);
export type CommitHelperTiming = Static<typeof CommitHelperTimingSchema>;

export const LayerfsCommitOutputSchema = Type.Object({
  status: Type.Optional(Type.Union([Type.Literal("committed"), Type.Literal("unchanged"), Type.Literal("skipped"), Type.Literal("unknown")])),
  committed: Type.Boolean(),
  commit: Type.Union([Type.String(), Type.Null()]),
  timing: Type.Optional(CommitHelperTimingSchema),
}, strict);

export const ExecLayerfsCommitSchema = Type.Union([
  Type.Object({
    status: Type.Union([Type.Literal("committed"), Type.Literal("unchanged"), Type.Literal("unknown")]),
    committed: Type.Boolean(),
    commit: Type.Union([Type.String(), Type.Null()]),
    timing: Type.Optional(CommitHelperTimingSchema),
  }, strict),
  Type.Object({
    status: Type.Union([Type.Literal("failed"), Type.Literal("unknown")]),
    committed: Type.Literal(false),
    commit: Type.Null(),
    error: Type.Union([
      Type.Literal("persistence_failed"),
      Type.Literal("sandbox_unavailable"),
      Type.Literal("workspace_quota"),
      Type.Literal("operation_unknown"),
    ]),
    issues: Type.Optional(Type.Unknown()),
    timing: Type.Optional(CommitHelperTimingSchema),
  }, strict),
]);
export type ExecLayerfsCommit = Static<typeof ExecLayerfsCommitSchema>;
