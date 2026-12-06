export type ExecutionDomain = "direct_human" | "mission_continuation" | "mission_subagent" | "external_untrusted" | "schedule_run";
export type PolicyPrincipal = {
  domain: ExecutionDomain; scope: string; actor: string; owner: boolean; admin?: true; generation: number;
  replyChannel: "qq" | "web"; sourceInputId?: string; workspaceEpoch?: string; subagentId?: string; sourceChildId?: string; turnId?: string; inputId?: string;
};
export const canOrchestrateSubagents = (p: PolicyPrincipal) => (p.domain === "direct_human" || p.domain === "mission_continuation") && Boolean(p.sourceInputId);
export const canUseCoding = (p: Pick<PolicyPrincipal, "domain" | "scope" | "actor" | "owner" | "replyChannel">, privateWorkspace = false) =>
  (p.domain === "direct_human" || p.domain === "mission_continuation" || p.domain === "mission_subagent")
  && (p.scope === "owner" ? p.owner : p.scope.startsWith("group:") || (privateWorkspace && !p.owner && p.replyChannel === "qq" && p.scope === `private:${p.actor}`));
export const canUseSkillRuntime = (p: PolicyPrincipal) => canUseCoding(p, true);
export const canManageControlPlane = (p: PolicyPrincipal) => p.domain === "direct_human" && p.owner && p.scope === "owner";
export const canDeliverCrossScope = (p: PolicyPrincipal) => p.domain === "direct_human";
export const canUseSteps = (p: PolicyPrincipal) => p.domain === "direct_human" || p.domain === "mission_continuation";
export const canUseMedia = (p: PolicyPrincipal, kind: "media_recall" | "media_send") =>
  p.domain === "direct_human" || p.domain === "mission_continuation" || (kind === "media_send" && p.domain === "external_untrusted");
export function mcpApprovalRequired(
  p: Pick<PolicyPrincipal, "domain" | "owner">,
  grant?: { toolApproval?: "none" | "required"; environmentApproval?: "none" | "required" },
  isEnvTool = false,
): boolean {
  if (p.domain === "external_untrusted") return true;
  if (p.owner) return false;
  return isEnvTool ? grant?.environmentApproval === "required" : grant?.toolApproval === "required";
}
