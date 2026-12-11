import { isPrivilegedThread } from "../agency/policy";

export type ExecutionDomain = "direct_human" | "mission_continuation" | "mission_subagent" | "external_untrusted" | "schedule_run";
export type PolicyPrincipal = {
  domain: ExecutionDomain; scope: string; actor: string; owner: boolean; admin?: true; generation: number;
  replyChannel: "qq" | "web"; sourceInputId?: string; subagentId?: string; sourceChildId?: string; turnId?: string; inputId?: string;
};
export const canOrchestrateSubagents = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "mission_continuation") && p.owner && p.scope === "owner" && Boolean(p.sourceInputId);
export const canUseCoding = (p: Pick<PolicyPrincipal, "domain" | "scope" | "owner">) =>
  (p.domain === "direct_human" || p.domain === "mission_continuation" || p.domain === "mission_subagent" || p.domain === "schedule_run") && p.owner && isPrivilegedThread(p.scope);
export const canUseSkillRuntime = (p: PolicyPrincipal) => canUseCoding(p);
export const canManageControlPlane = (p: PolicyPrincipal) => p.domain === "direct_human" && p.owner && p.scope === "owner";
export const canManageSkillState = (p: PolicyPrincipal) => p.domain === "direct_human" && p.owner && p.scope === "owner";
export const canDeliverCrossScope = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "schedule_run") && p.owner && p.scope === "owner";
export const canUseSteps = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "mission_continuation") && p.owner && isPrivilegedThread(p.scope);
export const canUseMedia = (p: PolicyPrincipal, _kind: "media_recall" | "media_send") =>
  p.domain === "direct_human" || p.domain === "mission_continuation" || (p.domain === "schedule_run" && p.owner && isPrivilegedThread(p.scope));
