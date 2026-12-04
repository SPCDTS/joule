import { Type, type Static } from "typebox";
import { MaintenanceOverrideSchema, OpsSettingsSchema, SendLimitsSchema, type MaintenanceOverride } from "../src/settings-schema";
export { MaintenanceOverrideSchema, SendLimitsSchema, type MaintenanceOverride };


const strings = () => Type.Array(Type.String());
const nullableString = () => Type.Union([Type.String(), Type.Null()]);
const nullableNumber = () => Type.Union([Type.Number(), Type.Null()]);
export const PersonaSchema = Type.Object({ text: Type.String(), revision: Type.String() });
export type Persona = Static<typeof PersonaSchema>;
export const PersonaSavedSchema = Type.Object({ value: PersonaSchema });
export const GrantsSchema = Type.Object({ grants: Type.Array(Type.Object({
  user: Type.String(), caps: strings(), targets: strings(), scopes: Type.Optional(strings()),
  expired: Type.Boolean(), expires_at: Type.Optional(Type.Number()),
})) });
export const OpsSchema = Type.Object({ value: OpsSettingsSchema, revision: Type.String() });
export type OpsSnapshot = Static<typeof OpsSchema>;
export const OpsSavedSchema = Type.Object({ current: OpsSchema });
export const AlertItemSchema = Type.Object({
  id: Type.Optional(Type.String()),
  kind: Type.Optional(Type.String()),
  updatedAt: Type.Number(),
  scope: Type.String(),
  origin: Type.String(),
  message: Type.String(),
  status: Type.String(),
  closedAt: nullableNumber(),
  ackedAt: Type.Optional(nullableNumber()),
  occurrences: Type.Optional(Type.Number()),
  lastSeenAt: Type.Optional(Type.Number()),
});
export const AlertsSchema = Type.Object({ alerts: Type.Array(AlertItemSchema), next: Type.Optional(Type.String()) });
export const AlertActionResultSchema = Type.Object({ alert: AlertItemSchema });
export const DiagLogSchema = Type.Object({
  seq: Type.Optional(Type.Number()),
  at: Type.Number(),
  level: Type.Union([Type.Literal("warn"), Type.Literal("error")]),
  event: Type.String(),
  subsystem: Type.Optional(Type.String()),
  code: Type.Optional(Type.String()),
  site: Type.Optional(Type.String()),
  fingerprint: Type.Optional(Type.String()),
  thread: Type.Optional(Type.String()),
  turnId: Type.Optional(Type.String()),
  actor: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
  traceId: Type.Optional(Type.String()),
  errorName: Type.Optional(Type.String()),
  status: Type.Optional(Type.Number()),
  detail: Type.Optional(Type.Unknown()),
});
export type DiagLog = Static<typeof DiagLogSchema>;
export const DiagLogsSchema = Type.Object({ logs: Type.Array(DiagLogSchema), next: Type.Optional(Type.Number()) });
export const DeliverySchema = Type.Object({ id: Type.String(), createdAt: Type.Number(), state: Type.String(), messageId: Type.Optional(Type.String()), error: Type.Optional(Type.String()) });
export const DeliveriesSchema = Type.Object({ deliveries: Type.Array(DeliverySchema), next: Type.Optional(Type.String()) });
export const ReconciledSchema = Type.Object({ state: Type.String() });

const WorkspaceObjectSchema = Type.Object({ key: Type.String(), bytes: Type.Number(), uploadedAt: Type.Number() });
export const WorkspaceSummarySchema = Type.Object({
  container: Type.String(),
  scratch: Type.Object({
    hasBackup: Type.Boolean(),
    sizeBytes: Type.Number(),
    updatedAt: Type.Union([Type.Number(), Type.Null()]),
    expiresAt: Type.Union([Type.Number(), Type.Null()]),
  }),
  objects: Type.Object({
    files: Type.Array(WorkspaceObjectSchema),
    totalBytes: Type.Number(),
    truncated: Type.Boolean(),
  }),
});
export type WorkspaceObject = Static<typeof WorkspaceObjectSchema>;
export type WorkspaceSummary = Static<typeof WorkspaceSummarySchema>;

export const McpServerRecordSchema = Type.Object({
  online: Type.Optional(Type.Boolean()),
  server: Type.Object({ id: Type.String(), enabled: Type.Boolean(),
    transport: Type.Object({ kind: Type.Optional(Type.String()), url: Type.String(), headers: Type.Record(Type.String(), Type.String()) }),
    credential: Type.Object({ kind: Type.String(), scope: Type.Optional(Type.String()) }),
    resourceAllow: strings(), access: Type.Object({ revision: Type.Optional(Type.String()) }),
    tools: Type.Object({ allow: strings(), readOnly: Type.Optional(strings()) }),
  }),
  revision: Type.String(), credentialSet: Type.Boolean(),
  discovered: Type.Union([Type.Null(), Type.Array(Type.Object({
    name: Type.String(),
    description: Type.String(),
    declaration: Type.Optional(Type.String()),
    inputSchema: Type.Optional(Type.String()),
    outputSchema: Type.Optional(Type.String()),
    schemaTruncated: Type.Optional(Type.Boolean()),
  }))]),
});
export const McpServersSchema = Type.Object({ servers: Type.Array(McpServerRecordSchema) });
export type McpServerRecord = Static<typeof McpServerRecordSchema>;
export const McpGrantSchema = Type.Object({ environments: Type.Optional(strings()), environmentApproval: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")])), toolApproval: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")])), revision: Type.String(), tools: strings(), actors: strings(), resourceAllow: strings(), expiresAt: nullableNumber(), serverRevision: Type.Optional(Type.String()) });
export type McpGrant = Static<typeof McpGrantSchema>;
export const PermissionViewSchema = Type.Object({
  user: Type.String(), scope: Type.String(), isOwner: Type.Boolean(), caps: strings(), targets: strings(), expiresAt: nullableNumber(),
  devices: Type.Array(Type.Object({ id: Type.String(), caps: strings() })), skills: strings(),
  mcp: Type.Array(Type.Object({ server: Type.String(), status: Type.String(), tools: strings(), resources: strings(),
    environments: strings(), toolApproval: Type.String(), environmentApproval: Type.String(), expiresAt: nullableNumber() })),
});
export type PermissionView = Static<typeof PermissionViewSchema>;
export const McpAccessSchema = Type.Object({ grant: Type.Union([McpGrantSchema, Type.Null()]) });
const McpApprovalSchema = Type.Object({ id: Type.String(), scope: Type.String(), status: Type.String(), server_id: Type.String(), tool_name: Type.String(),
  actor: Type.String(), generation: Type.Number(), reply_channel: Type.String(), operation_id: Type.String(), contract: Type.String(), args_json: Type.String(),
  created_at: Type.Number(), expires_at: Type.Number(), result_json: nullableString(),
});
export type McpApproval = Static<typeof McpApprovalSchema>;
export const McpApprovalsSchema = Type.Object({ approvals: Type.Array(McpApprovalSchema) });
export const McpToolResultSchema = Type.Object({ output: Type.Optional(Type.Array(Type.Union([
  Type.Object({ type: Type.Literal("text"), text: Type.String() }),
  Type.Object({ type: Type.Literal("image"), mimeType: Type.String() }),
]))) });
export type McpToolResult = Static<typeof McpToolResultSchema>;
export const McpDecisionSchema = Type.Object({ result: Type.Optional(McpToolResultSchema) });
export const McpManageResultSchema = Type.Object({ status: Type.Optional(Type.String()), url: Type.Optional(Type.String()), message: Type.Optional(Type.String()), code: Type.Optional(Type.String()) });
export const McpRejectedToolsSchema = Type.Object({ error: Type.Literal("tools_rejected"), rejectedTools: Type.Array(Type.Object({ name: Type.String(), reason: Type.String() })) });
export const McpThreadsSchema = Type.Object({ threads: Type.Array(Type.Object({ key: Type.String(), name: Type.Optional(Type.String()) })) });

const SkillRuntimeStateFileSchema = Type.Object({ path: Type.String(), bytes: Type.Number(), mode: Type.Number() });
const SkillRuntimeStateSchema = Type.Union([
  Type.Object({
    skill: Type.String(),
    revision: Type.String(),
    updatedAt: Type.Number(),
    totalBytes: Type.Number(),
    fileCount: Type.Number(),
    files: Type.Array(SkillRuntimeStateFileSchema),
  }),
  Type.Object({ error: Type.Literal("unavailable") }),
]);
const SkillRuntimeGrantItemSchema = Type.Object({
  group: Type.String(),
  revision: Type.String(),
  updatedAt: Type.Number(),
});
export const SkillRuntimeItemSchema = Type.Object({
  skill: Type.String(),
  description: Type.String(),
  enabled: Type.Boolean(),
  updatedAt: Type.Number(),
  deps: Type.Union([Type.String(), Type.Null()]),
  grants: Type.Array(SkillRuntimeGrantItemSchema),
  state: SkillRuntimeStateSchema,
});
export const SkillRuntimeOverviewSchema = Type.Object({
  skills: Type.Array(SkillRuntimeItemSchema),
  groups: Type.Array(Type.Object({ key: Type.String(), name: Type.Optional(Type.String()) })),
});
export type SkillRuntimeOverview = Static<typeof SkillRuntimeOverviewSchema>;
export const SkillRuntimeGrantSavedSchema = Type.Object({
  skill: Type.String(),
  group: Type.String(),
  enabled: Type.Boolean(),
  revision: Type.String(),
});
export const SkillRuntimeClearedSchema = Type.Object({
  skill: Type.String(),
  cleared: Type.Literal(true),
});
