import { Type, type Static } from "typebox";
import {
  defaultSandboxLifecyclePolicy,
  effectiveSandboxInlineCommit,
  SandboxLifecyclePolicySchema,
  type SandboxLifecyclePolicy,
  type SandboxPolicyEnv,
} from "./sandbox/lifecycle";
import { sha256Hex } from "./shared/hash";
import { idList } from "./shared/qq-scope";

export const QQ_ID = "[1-9]\\d{4,15}";
export const ModelSelectionSchema = Type.Object({
  provider: Type.String({ pattern: "^[a-z][a-z0-9-]{0,31}$" }), id: Type.String({ minLength: 1, maxLength: 100 }),
  reasoningEffort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh")])),
}, { additionalProperties: false });
export type ModelSelection = Static<typeof ModelSelectionSchema>;
export const SettingsSchema = Type.Object({
  groupTrigger: Type.Union([Type.Literal("mention_or_reply"), Type.Literal("mention_only"), Type.Literal("off")]),
  allowGroups: Type.Array(Type.String({ pattern: `^${QQ_ID}$` }), { maxItems: 500 }), allowUsers: Type.Array(Type.String({ pattern: `^${QQ_ID}$` }), { maxItems: 500 }),
  extractNamespaces: Type.Array(Type.String({ pattern: `^(owner|group:${QQ_ID}|private:${QQ_ID})$` }), { maxItems: 100 }),
  model: ModelSelectionSchema, subagentModel: Type.Optional(ModelSelectionSchema), backgroundModel: Type.Optional(ModelSelectionSchema), replyGuard: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type Settings = Static<typeof SettingsSchema>;
export type GroupTrigger = Settings["groupTrigger"];
export const SendLimitsSchema = Type.Object({ perChatMinute: Type.Integer({ minimum: 1, maximum: 600 }), perChatHour: Type.Integer({ minimum: 1, maximum: 36000 }),
  chatBreakerMinutes: Type.Integer({ minimum: 1, maximum: 1440 }), globalMinute: Type.Integer({ minimum: 1, maximum: 6000 }), globalBreakerMinutes: Type.Integer({ minimum: 1, maximum: 1440 }) }, { additionalProperties: false });
export type SendLimits = Static<typeof SendLimitsSchema>;
export const DEFAULT_SEND_LIMITS: SendLimits = { perChatMinute: 6, perChatHour: 60, chatBreakerMinutes: 60, globalMinute: 30, globalBreakerMinutes: 10 };
const MaintenanceSettingsSchema = Type.Object({ rawDays: Type.Integer({ minimum: 0, maximum: 3650 }), rawHardMaxDays: Type.Integer({ minimum: 0, maximum: 3650 }),
  summaryDays: Type.Integer({ minimum: 0, maximum: 3650 }), eventsDays: Type.Integer({ minimum: 0, maximum: 3650 }), consolidate: Type.Boolean() }, { additionalProperties: false });
export const MaintenanceOverrideSchema = Type.Partial(MaintenanceSettingsSchema);
export type MaintenanceOverride = Static<typeof MaintenanceOverrideSchema>;
export const OpsSettingsSchema = Type.Object({ sendLimits: SendLimitsSchema, alertOwner: Type.Boolean(), alertThrottleMinutes: Type.Integer({ minimum: 10, maximum: 1440 }),
  ownerAlertThrottleMinutes: Type.Integer({ minimum: 30, maximum: 1440 }), defaults: MaintenanceSettingsSchema,
  threads: Type.Record(Type.String({ pattern: `^(owner|group:${QQ_ID}|private:${QQ_ID})$` }), MaintenanceOverrideSchema, { maxProperties: 500 }),
  sandbox: Type.Optional(SandboxLifecyclePolicySchema) }, { additionalProperties: false });
export type OpsSettings = Static<typeof OpsSettingsSchema>;
export type SettingsSnapshot = { value: Settings; revision: string; defaults: Settings; overrides: Settings | null; updatedAt: number | null };
type SettingsEnv = { QQ_ALLOW_USERS?: string; QQ_ALLOW_GROUPS?: string; QQ_GROUP_MENTIONS?: string | boolean; MEMORY_EXTRACT_NAMESPACES?: string; MODEL_PROVIDER?: string; MODEL_ID?: string };
export const defaultSettings = (env: SettingsEnv): Settings => ({
  groupTrigger: env.QQ_GROUP_MENTIONS === false || env.QQ_GROUP_MENTIONS === "false" ? "off" : "mention_only",
  allowGroups: idList(env.QQ_ALLOW_GROUPS), allowUsers: idList(env.QQ_ALLOW_USERS),
  extractNamespaces: (env.MEMORY_EXTRACT_NAMESPACES ?? "owner").split(",").map(ns => ns.trim()).filter(Boolean),
  model: { provider: env.MODEL_PROVIDER || "deepseek", id: env.MODEL_ID || "deepseek-flash" },
});
export const effectiveSettings = (env: SettingsEnv, overrides: Settings | null): Settings => overrides ?? defaultSettings(env);
export const replyGuardEnabled = (settings: Settings, env: { MODEL_PROVIDER?: string }): boolean => settings.replyGuard ?? env.MODEL_PROVIDER !== "faux";
export function settingsRevision(value: Settings): string {
  const { groupTrigger, allowGroups, allowUsers, extractNamespaces, model, subagentModel, backgroundModel, replyGuard } = value;
  const pick = (m: ModelSelection) => ({ provider: m.provider, id: m.id, reasoningEffort: m.reasoningEffort ?? null });
  return sha256Hex(JSON.stringify({ groupTrigger, allowGroups, allowUsers, extractNamespaces, model: pick(model),
    ...(subagentModel ? { subagentModel: pick(subagentModel) } : {}), ...(backgroundModel ? { backgroundModel: pick(backgroundModel) } : {}),
    ...(replyGuard !== undefined ? { replyGuard } : {}) })).slice(0, 16);
}
export type OpsSettingsSnapshot = { value: OpsSettings; revision: string; updatedAt: number | null };
export function defaultOpsSettings(env: { HISTORY_RAW_DAYS?: string; HISTORY_RAW_HARD_MAX_DAYS?: string; HISTORY_SUMMARY_DAYS?: string; EVENTS_RETENTION_DAYS?: string } & SandboxPolicyEnv): OpsSettings {
  const days = (v: string | undefined, fb: number) => v !== undefined && /^\d+$/.test(v) && Number(v) <= 3650 ? Number(v) : fb;
  return { sendLimits: { ...DEFAULT_SEND_LIMITS }, alertOwner: true, alertThrottleMinutes: 10, ownerAlertThrottleMinutes: 30,
    defaults: { rawDays: days(env.HISTORY_RAW_DAYS, 30), rawHardMaxDays: days(env.HISTORY_RAW_HARD_MAX_DAYS, 90), summaryDays: days(env.HISTORY_SUMMARY_DAYS, 365), eventsDays: days(env.EVENTS_RETENTION_DAYS, 30), consolidate: true }, threads: {},
    sandbox: defaultSandboxLifecyclePolicy(env) };
}
export function normalizeStoredOpsSettings(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (copy.sandbox && typeof copy.sandbox === "object" && !Array.isArray(copy.sandbox)) {
    const sandbox: Record<string, unknown> = { ...(copy.sandbox as Record<string, unknown>) };
    delete sandbox.scratchInstance;
    if (sandbox.keepalive && typeof sandbox.keepalive === "object" && !Array.isArray(sandbox.keepalive)) {
      const keepalive: Record<string, unknown> = { ...(sandbox.keepalive as Record<string, unknown>) };
      delete keepalive.storageScope;
      sandbox.keepalive = keepalive;
    }
    if (sandbox.prewarm && typeof sandbox.prewarm === "object" && !Array.isArray(sandbox.prewarm)) {
      const prewarm: Record<string, unknown> = { ...(sandbox.prewarm as Record<string, unknown>) };
      delete prewarm.storageScope;
      sandbox.prewarm = prewarm;
    }
    copy.sandbox = sandbox;
  }
  return copy;
}
export function effectiveSandboxLifecyclePolicy(
  value: Pick<OpsSettings, "sandbox"> | undefined,
  env?: SandboxPolicyEnv,
): SandboxLifecyclePolicy {
  const stored = value?.sandbox;
  if (!stored) return defaultSandboxLifecyclePolicy(env);
  return {
    keepalive: stored.keepalive,
    prewarm: stored.prewarm,
    inlineCommit: effectiveSandboxInlineCommit(stored, env),
  };
}
export const threadOpsSettings = (value: OpsSettings, thread: string): OpsSettings["defaults"] => ({ ...value.defaults, ...value.threads[thread] });
export const opsSettingsRevision = (value: OpsSettings) => sha256Hex(JSON.stringify({ ...value, threads: Object.fromEntries(Object.entries(value.threads).sort(([a], [b]) => a.localeCompare(b))) })).slice(0, 16);
