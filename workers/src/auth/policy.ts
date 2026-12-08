import { isPrivilegedThread, isWorkThread } from "../agency/policy";

export type ExecutionDomain = "direct_human" | "mission_continuation" | "mission_subagent" | "external_untrusted" | "schedule_run";
export type PolicyPrincipal = {
  domain: ExecutionDomain; scope: string; actor: string; owner: boolean; admin?: true; generation: number;
  replyChannel: "qq" | "web"; sourceInputId?: string; subagentId?: string; sourceChildId?: string; turnId?: string; inputId?: string;
};
export const canOrchestrateSubagents = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "mission_continuation") && p.owner && isPrivilegedThread(p.scope) && Boolean(p.sourceInputId);
export const canUseCoding = (p: Pick<PolicyPrincipal, "domain" | "scope" | "owner">) =>
  (p.domain === "direct_human" || p.domain === "mission_continuation" || p.domain === "mission_subagent" || (isWorkThread(p.scope) && p.domain === "schedule_run")) && p.owner && isPrivilegedThread(p.scope);
export const canUseSkillRuntime = (p: PolicyPrincipal) => canUseCoding(p);
export const canManageControlPlane = (p: PolicyPrincipal) => p.domain === "direct_human" && p.owner && p.scope === "owner";
export const canDeliverCrossScope = (p: PolicyPrincipal) => p.domain === "direct_human" && p.owner && p.scope === "owner";
export const canUseSteps = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "mission_continuation") && p.owner && isPrivilegedThread(p.scope);
export const canUseMedia = (p: PolicyPrincipal, kind: "media_recall" | "media_send") =>
  p.domain === "direct_human" || p.domain === "mission_continuation" || (kind === "media_send" && p.domain === "external_untrusted");
export function mcpApprovalRequired(p: Pick<PolicyPrincipal, "domain" | "owner">): boolean {
  if (p.domain === "external_untrusted") return true;
  return !p.owner;
}
