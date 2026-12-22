import { isPrivilegedThread } from "../agency/policy";
import { DEFAULT_TOOL_POLICY, isCapabilityEnabled, type ExecutionDomain, type ToolPolicyConfig } from "./tool-policy";

export type { ExecutionDomain, ToolPolicyConfig } from "./tool-policy";

export type PolicyPrincipal = {
  domain: ExecutionDomain;
  scope: string;
  actor: string;
  owner: boolean;
  admin?: true;
  delegated?: true;
  eventTriage?: true;
  inboundMail?: true;
  generation: number;
  replyChannel: "qq" | "web";
  sourceInputId?: string;
  subagentId?: string;
  sourceChildId?: string;
  turnId?: string;
  inputId?: string;
};

export const isExternalIsolated = (p: Pick<PolicyPrincipal, "domain" | "inboundMail" | "eventTriage">) =>
  p.domain === "external" && !p.inboundMail && !p.eventTriage;

export const canOrchestrateSubagents = (p: PolicyPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  Boolean(p.sourceInputId) && p.scope === "owner"
  && (p.domain === "owner" || p.domain === "autonomous" || isExternalIsolated(p))
  && isCapabilityEnabled(policy, p.domain, "subagent");

export const canUseCoding = (p: Pick<PolicyPrincipal, "domain" | "scope" | "owner" | "inboundMail" | "eventTriage">, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope)
  && ((p.domain === "owner" && p.owner) || (p.domain === "autonomous" && p.owner) || isExternalIsolated(p))
  && isCapabilityEnabled(policy, p.domain, "coding");

export const canUseSkillRuntime = (p: PolicyPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  (p.domain === "owner" || p.domain === "autonomous") && p.owner && isPrivilegedThread(p.scope)
  && isCapabilityEnabled(policy, p.domain, "skill_bash");

export const canManageControlPlane = (p: PolicyPrincipal) =>
  p.domain === "owner" && !p.delegated && p.owner && p.scope === "owner";

export const canManageSkillState = (p: PolicyPrincipal) =>
  p.domain === "owner" && !p.delegated && p.owner && p.scope === "owner";

export const canDeliverToOwnerDirect = (p: PolicyPrincipal) =>
  (p.domain === "owner" || p.domain === "autonomous") && p.owner && p.scope === "owner";

export const canDeliverCrossScope = (p: PolicyPrincipal) =>
  canDeliverToOwnerDirect(p) && !p.delegated;

export const canUseSteps = (p: PolicyPrincipal, policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  isPrivilegedThread(p.scope)
  && ((p.domain === "owner" && p.owner) || (p.domain === "autonomous" && p.owner))
  && isCapabilityEnabled(policy, p.domain, "update_steps");

export const canUseMedia = (p: PolicyPrincipal, kind: "media_recall" | "media_send", policy: ToolPolicyConfig = DEFAULT_TOOL_POLICY) =>
  ((p.domain === "owner" && p.owner) || (p.domain === "autonomous" && p.owner) || isExternalIsolated(p))
  && isCapabilityEnabled(policy, p.domain, kind === "media_send" ? "sendIM" : "readIM");
