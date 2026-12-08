import { redactInPlace } from "../shared/redact";

export const WORK_THREAD_RE = /^work:(?:events|(?:schedule|commitment):[0-9a-f-]{36})$/;
export const EXT_MAIL_THREAD_RE = /^ext:mail:[a-f0-9]{16}$/;
export const ANY_THREAD_RE = /^(?:owner|(?:group|private):[1-9][0-9]{0,19}|work:(?:events|(?:schedule|commitment):[0-9a-f-]{36})|ext:mail:[a-f0-9]{16})$/;

export const isOwnerThread = (ns: string) => ns === "owner";
export const isWorkThread = (ns: string) => WORK_THREAD_RE.test(ns);
export const isExternalMailThread = (ns: string) => EXT_MAIL_THREAD_RE.test(ns);
export const isExternalThread = (ns: string) =>
  ns.startsWith("group:") || ns.startsWith("private:") || isExternalMailThread(ns);
export const isPrivilegedThread = (ns: string) => isOwnerThread(ns) || isWorkThread(ns);

export type ActionTier = 0 | 1 | 2;
export type TieredAction =
  | "mind_write"
  | "sandbox_exec"
  | "subagent_spawn"
  | "readonly"
  | "mail_reply"
  | "external_reply"
  | "gmail_send"
  | "outlook_send"
  | "github_write"
  | "cua_write"
  | "cloudflare_mutate"
  | "control_plane";

const TIER_MAP: Record<TieredAction, ActionTier> = {
  mind_write: 0,
  sandbox_exec: 0,
  subagent_spawn: 0,
  readonly: 0,
  mail_reply: 1,
  external_reply: 1,
  gmail_send: 2,
  outlook_send: 2,
  github_write: 2,
  cua_write: 2,
  cloudflare_mutate: 2,
  control_plane: 2,
};

export function classifyActionTier(action: TieredAction): ActionTier {
  return TIER_MAP[action];
}

export function classifyToolAction(toolName: string): TieredAction | undefined {
  if (toolName === "gmail_send") return "gmail_send";
  if (toolName === "outlook_send") return "outlook_send";
  if (toolName.startsWith("mcp_github_") && /(create|update|delete|merge|comment|close|open|reopen|push|write|put|post|add|remove|assign|unassign|label|review|submit|approve|request|dismiss|edit|fork|archive|dispatch|rerun|cancel|trigger|publish|release)/i.test(toolName)) {
    return "github_write";
  }
  if (toolName.startsWith("mcp_cua_") && !/(list_spaces|list_tools|get_screen_state|find_nodes)/i.test(toolName)) {
    return "cua_write";
  }
  if (/^(?:cf_|cloudflare_)/.test(toolName) || ["model_manage", "skill_publish", "cua_pair_device"].includes(toolName)) {
    return toolName.startsWith("cf_") || toolName.startsWith("cloudflare_") ? "cloudflare_mutate" : "control_plane";
  }
  if (toolName === "mail_thread_reply") return "mail_reply";
  return undefined;
}

export function requiresProposal(action: TieredAction, isBackgroundWorkstream: boolean): boolean {
  return isBackgroundWorkstream && classifyActionTier(action) === 2;
}

function normalizeProposalValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(item => (item === undefined ? null : normalizeProposalValue(item)));
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = normalizeProposalValue(val);
    }
    return out;
  }
  return v;
}

export function canonicalProposalPayload(payload: unknown): string {
  return redactInPlace(JSON.stringify(normalizeProposalValue(payload ?? {})) ?? "{}").text;
}
