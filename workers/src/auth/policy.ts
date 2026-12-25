import { isPrivilegedThread } from "../agency/policy";
import { DEFAULT_TOOL_POLICY, isCapabilityEnabled, type PolicyScope, type ToolPolicyConfig } from "./tool-policy";

export type { PolicyScope, ToolPolicyConfig } from "./tool-policy";

export type PrincipalTrust = "trusted" | "sandboxed" | "readonly";

export type TrustedPrincipal = {
  trust: "trusted";
  mode: "direct" | "schedule" | "peer";
  scope: "owner";
  actor: string;
  admin?: true;
  delegated: boolean;
  generation: number;
  replyChannel: "qq" | "web";
  sourceInputId?: string;
  sourceChildId?: string;
  turnId?: string;
  inputId?: string;
};

export type SandboxedPrincipal = {
  trust: "sandboxed";
  channel: "qq" | "peer";
  scope: string;
  externalScope: string;
  actor: string;
  speakerIsOwner?: true;
  delegated: boolean;
  generation: number;
  replyChannel: "qq" | "web";
  sourceInputId?: string;
  sourceChildId?: string;
  turnId?: string;
  inputId?: string;
};

export type ReadonlyPrincipal = {
  trust: "readonly";
  source: "mail" | "event";
  scope: string;
  actor: string;
  generation: number;
  replyChannel: "qq" | "web";
  turnId?: string;
  inputId?: string;
};

export type TurnPrincipal = TrustedPrincipal | SandboxedPrincipal | ReadonlyPrincipal;

export const policyScopeOf = (p: TurnPrincipal): PolicyScope | undefined =>
  p.trust === "trusted" ? (p.mode === "direct" ? undefined : "background") : p.trust === "sandboxed" ? "external" : undefined;

export const isTrustedDirect = (p: TurnPrincipal | undefined): p is TrustedPrincipal =>
  p?.trust === "trusted" && p.mode === "direct";

export const isTrustedBackground = (p: TurnPrincipal | undefined): p is TrustedPrincipal =>
  p?.trust === "trusted" && p.mode !== "direct";

export const canUseCapability = (p: TurnPrincipal, capabilityId: string, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) => {
  if (p.trust === "readonly") return false;
  const scope = policyScopeOf(p);
  return scope === undefined ? true : isCapabilityEnabled(policy, scope, capabilityId);
};

export const canManageControlPlane = (p: TurnPrincipal) =>
  isTrustedDirect(p) && !p.delegated;

export const canManageSkillState = (p: TurnPrincipal) =>
  isTrustedDirect(p) && !p.delegated;

export const canUseOwnerSandboxPool = (p: TurnPrincipal): p is TrustedPrincipal & { sourceInputId: string } =>
  isTrustedDirect(p) && Boolean(p.sourceInputId);

export const canDeliverToOwnerDirect = (p: TurnPrincipal) =>
  p.trust === "trusted";

export const canDeliverCrossScope = (p: TurnPrincipal) =>
  p.trust === "trusted" && !p.delegated && (p.mode === "direct" || p.mode === "schedule");

export const canReadCrossScope = (p: TurnPrincipal) =>
  p.trust === "trusted" && !p.delegated;

export const shouldRedactOutbound = (p: TurnPrincipal | undefined, crossScope: boolean) =>
  !p || p.trust !== "trusted" || p.mode === "peer" || (p.mode === "schedule" && crossScope);

export const canOrchestrateSubagents = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  p.trust !== "readonly" && Boolean(p.sourceInputId) && p.scope === "owner" && canUseCapability(p, "subagent", policy);

export const canUseCoding = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope) && p.trust !== "readonly" && canUseCapability(p, "coding", policy);

export const canUseSkillRuntime = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope) && p.trust === "trusted" && canUseCapability(p, "skill_bash", policy);

export const canUseMcp = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope) && p.trust === "trusted" && canUseCapability(p, "mcp_tools", policy);

export const canUseSteps = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope) && p.trust === "trusted" && canUseCapability(p, "update_steps", policy);

export const canUseMedia = (p: TurnPrincipal, kind: "media_recall" | "media_send", policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  p.trust !== "readonly" && canUseCapability(p, kind === "media_send" ? "sendIM" : "readIM", policy);

export const canUseWebSearch = (p: TurnPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  p.trust !== "readonly" && canUseCapability(p, "web_search", policy);
