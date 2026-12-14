import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const ms = Type.Number({ minimum: 0, maximum: 600_000 });
const SPAN_NAMES = ["probe", "health", "discover", "r2", "open", "catalog", "lease", "daemon", "bind", "fuse", "drain", "publish", "invalidate", "commit"] as const;
const STEP_NAMES = ["home", "machine", "connect", "attach", "project", "branch", "mount"] as const;

export const MountSpanSchema = Type.Object({
  name: Type.Union(SPAN_NAMES.map(s => Type.Literal(s))),
  us: Type.Integer({ minimum: 0, maximum: 999_999_999 }),
}, strict);
export type MountSpan = Static<typeof MountSpanSchema>;

const step = Type.Object({
  name: Type.Union(STEP_NAMES.map(s => Type.Literal(s))),
  ms,
  spans: Type.Array(MountSpanSchema, { maxItems: 24 }),
}, strict);
const mountTimingSchema = Type.Object({
  ms,
  startupMs: Type.Optional(ms),
  steps: Type.Array(step, { maxItems: 7 }),
}, strict);

export const MountProfile = Type.Object({
  mounted: Type.Literal(true),
  path: Type.String(),
  timing: Type.Optional(mountTimingSchema),
}, strict);
export type MountTiming = Static<typeof mountTimingSchema> & { containerMs?: number; execRequestMs?: number; ipcMs?: number };

export const OpHelperTimingSchema = Type.Object({
  helperMs: ms,
  startupMs: Type.Optional(ms),
  commandMs: Type.Optional(ms),
}, strict);
export type OpHelperTiming = Static<typeof OpHelperTimingSchema>;

export const CommitHelperTimingSchema = Type.Object({
  helperMs: ms,
  cliMs: ms,
  startupMs: Type.Optional(ms),
  daemonMs: Type.Optional(ms),
  spans: Type.Optional(Type.Array(MountSpanSchema, { maxItems: 24 })),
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
