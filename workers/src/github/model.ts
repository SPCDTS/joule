import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { DEFAULT_SETTINGS, normalizeEvent, parseSettings, type ExternalEvent, type SourceSettings } from "../events/model";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import { sha256Hex } from "../shared/hash";

export const MAX_BODY = 256 * 1024;
// Covers the legal legacy maximum (1000 safe-integer ID pairs plus Unicode filters).
export const MAX_CONFIG_BYTES = 256 * 1024;
import { CHOICES, RuleSchema, CommentFiltersSchema, DEFAULT_COMMENT_FILTERS, reservedEvent } from "./rules";
export { CHOICES };
const Repo = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}$" });
const ConfigSchema = Type.Object({
  repositoryIds: Type.Array(Type.Object({ installationId: Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER}), repositoryId: Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER}) }, {additionalProperties:false}), {maxItems:1000,uniqueItems:true}),
  selections: Type.Array(Type.String({ pattern: "^[a-z_]{1,40}(?:\\.[a-z_]{1,40})?$" }), { maxItems: 100, uniqueItems: true }),
  rules: Type.Optional(Type.Array(RuleSchema, { maxItems: 100 })),
  commentFilters: Type.Optional(CommentFiltersSchema),
  paused: Type.Boolean(), settings: Type.Unknown(),
}, { additionalProperties: false });
export type GitHubConfig = Omit<Static<typeof ConfigSchema>, "settings"> & { settings: SourceSettings };
export const DEFAULT_GITHUB: GitHubConfig = {
  repositoryIds: [], selections: ["issues.opened", "pull_request.opened", "pull_request.ready_for_review", "release.published"],
  paused: false, settings: { ...DEFAULT_SETTINGS, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } },
};
export function parseGitHubConfig(value: unknown): GitHubConfig | undefined {
  if (!Check(ConfigSchema, value) || new TextEncoder().encode(JSON.stringify(value)).length > MAX_CONFIG_BYTES) return;
  if (value.selections.some(s => reservedEvent(s.split(".")[0]!)) || value.rules?.some(r => reservedEvent(r.event) || r.event !== "issue_comment" && r.subject !== undefined)) return;
  const settings = parseSettings(value.settings);
  if (!settings) return;
  return { ...value, settings, rules: value.rules ?? [], commentFilters: value.commentFilters ?? { ...DEFAULT_COMMENT_FILTERS } };
}
export class WebhookError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
export async function readBounded(request: Request, max = MAX_BODY): Promise<Uint8Array> {
  try {
    return await readBoundedBytes(request, { maxBytes: max, checkContentLength: "strict", requireBody: true, timeoutMs: 5000 });
  } catch (error) {
    if (error instanceof BodyLimitError) {
      if (error.kind === "too_large") throw new WebhookError(413, "body_too_large");
      if (error.kind === "missing_body") throw new WebhookError(400, "missing_body");
      if (error.kind === "timeout") throw new WebhookError(408, "body_timeout");
    }
    throw error;
  }
}
export async function verifySignature(bytes: Uint8Array, signature: string, secret: string): Promise<boolean> {
  if (!secret || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.slice(7).match(/../g)!, hex => parseInt(hex, 16)), bytes);
}
const object = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const str = (v: unknown, max: number): string | undefined => typeof v === "string" && v.length <= max ? v : undefined;
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const objectId = (v: unknown): v is string => typeof v === "string" && [40, 64].includes(v.length) && !/[^0-9a-f]/i.test(v);

function workflowSummary(action: string, run: Record<string, unknown>): string {
  const parts = [action, str(run.conclusion, 64)].filter(Boolean);
  if (objectId(run.head_sha) && !/^0+$/.test(run.head_sha)) parts.push("head_sha=" + run.head_sha);
  if (Array.isArray(run.pull_requests)) {
    const numbers = new Set<number>();
    for (const pr of run.pull_requests) {
      const n = object(pr)?.number;
      if (positive(n)) numbers.add(n);
      if (numbers.size === 3) break;
    }
    for (const n of numbers) parts.push("PR #" + n);
  }
  // Last so an unusually long branch cannot displace the validated IDs.
  const branch = str(run.head_branch, 512);
  if (branch) parts.push("head_branch=" + branch);
  return parts.join(" ");
}

export type GitHubDelivery = {
  deliveryId: string; bodyHash: string; repository: string; repositoryId: number; event: string; action: string;
  installationId?: number; lifecycleUserId?: number; lifecycle?: boolean; revalidateOnly?: boolean;
  receivedAt: number; normalized: ExternalEvent | null;
  commentSubject?: string; authorId?: number; authorType?: string; generic?: boolean;
};
/** Only bounded selected metadata/comment excerpts survive; never raw bodies, supplied URLs or routing fields. */
export async function readWebhook(request: Request, secret: string | undefined): Promise<GitHubDelivery> {
  if (!secret) throw new WebhookError(503, "unconfigured");
  const deliveryId = request.headers.get("x-github-delivery") ?? "", event = request.headers.get("x-github-event") ?? "";
  const signature = request.headers.get("x-hub-signature-256") ?? "";
  if (!/^[A-Za-z0-9-]{1,80}$/.test(deliveryId) || !/^[a-z_]{1,40}$/.test(event)
    || signature.length > 71 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")
    || request.headers.has("content-encoding")) throw new WebhookError(400, "invalid_headers");
  const bytes = await readBounded(request);
  if (!await verifySignature(bytes, signature, secret)) throw new WebhookError(401, "invalid_signature");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new WebhookError(400, "invalid_json"); }
  const p = object(value), repo = object(p?.repository);
  const installationId = object(p?.installation)?.id, subjectUserId=object(p?.sender)?.id;
  const subjects={installationId:positive(installationId)?installationId:undefined,lifecycleUserId:positive(subjectUserId)?subjectUserId:undefined};
  if (event === "ping") {
    if (!positive(p?.hook_id)) throw new WebhookError(400,"invalid_ping");
    return {deliveryId,bodyHash:sha256Hex(bytes),
      repository:"",repositoryId:0,event,action:"",receivedAt:Date.now(),normalized:null,...subjects};
  }
  const lifecycle = ["installation","installation_repositories","repository","github_app_authorization"].includes(event);
  if (event !== "github_app_authorization" && !positive(installationId)) throw new WebhookError(400,"invalid_installation");
  if (lifecycle) {
    const action = str(p?.action,40), userId = object(p?.sender)?.id;
    if (!action || !/^[a-z_]+$/.test(action) || event === "github_app_authorization" && (action !== "revoked" || !positive(userId)))
      throw new WebhookError(400,"invalid_lifecycle");
    const hasSubResource = ["issue", "pull_request", "comment", "review", "release", "workflow_run", "discussion"].some(k => p?.[k] !== undefined);
    const revalidateOnly = !hasSubResource && (
      event === "repository" && positive(repo?.id) && ["renamed", "edited", "created", "publicized", "archived", "unarchived"].includes(action)
      || event === "installation_repositories" && action === "added" && Array.isArray(p?.repositories_added) && (!Array.isArray(p?.repositories_removed) || p.repositories_removed.length === 0)
    );
    return {deliveryId,bodyHash:sha256Hex(bytes), repository:"",repositoryId:0,
      installationId:positive(installationId)?installationId:undefined,lifecycleUserId:positive(userId)?userId:undefined,
      lifecycle:true,...(revalidateOnly?{revalidateOnly:true}:{}),event,action,receivedAt:Date.now(),normalized:null};
  }

  const repository = str(repo?.full_name, 140), repositoryId = repo?.id;
  if (!p || !repository || !Check(Repo, repository) || !positive(repositoryId)
    || repository.split("/").some(part => part === "." || part === "..")) throw new WebhookError(400, "invalid_repository");
  const action = p.action === undefined ? "" : str(p.action, 40);
  if (action === undefined || p.action !== undefined && !/^[a-z_]+$/.test(action)) throw new WebhookError(400, "invalid_action");
  const bodyHash = sha256Hex(bytes), receivedAt = Date.now();
  if (reservedEvent(event)) throw new WebhookError(400, "reserved_control_event");
  let title = "", summary = "", path = "", valid = false;
  let commentSubject: string | undefined, authorId: number | undefined, authorType: string | undefined, generic = false;
  const item = object(p[event === "issues" ? "issue" : event === "pull_request" ? "pull_request" : event === "release" ? "release" : "workflow_run"]);
  if (event === "issues" || event === "pull_request") {
    valid = !!item && positive(item.number) && typeof item.title === "string" && item.title.length <= 4096 && !!action
      && (event !== "issues" || !item.pull_request);
    if (valid) {
      title = String(item!.title); path = (event === "issues" ? "/issues/" : "/pull/") + item!.number;
      summary = action;
      if (event === "pull_request" && action === "closed") {
        summary = item!.merged === true ? "closed (merged)" : item!.merged === false ? "closed (not merged)" : "closed (merge status unknown)";
      }
    }
  } else if (event === "release") {
    valid = !!item && positive(item.id) && typeof item.tag_name === "string" && item.tag_name.length <= 256 && !!action;
    if (valid) { title = str(item!.name, 4096) ?? String(item!.tag_name); path = "/releases"; summary = action + " " + item!.tag_name; }
  } else if (event === "workflow_run") {
    valid = !!item && positive(item.id) && typeof item.name === "string" && item.name.length <= 4096 && !!action;
    if (valid) { title = String(item!.name); path = "/actions/runs/" + item!.id; summary = workflowSummary(action, item!); }
  } else if (event === "push") {
    valid = !action && typeof p.ref === "string" && p.ref.length <= 512 && objectId(p.after);
    if (valid) {
      const deleted = p.deleted === true || /^0+$/.test(String(p.after));
      title = "Push " + p.ref;
      path = deleted ? "" : "/commit/" + p.after;
      summary = deleted ? "Deleted ref" : "Repository push";
    }
  } else if (["issue_comment", "pull_request_review", "pull_request_review_comment"].includes(event)) {
    const subject = object(event === "issue_comment" ? p.issue : p.pull_request);
    const comment = object(event === "pull_request_review" ? p.review : p.comment);
    const author = object(comment?.user);
    const isPR = event !== "issue_comment" || !!object(subject?.pull_request);
    valid = !!subject && positive(subject.number) && typeof subject.title === "string" && subject.title.length <= 4096
      && !!comment && positive(comment.id) && positive(author?.id) && ["User", "Bot", "Organization", "Mannequin"].includes(String(author?.type))
      && (typeof comment.body === "string" || event === "pull_request_review" && comment.body === null)
      && !!action && (event !== "issue_comment" || subject.pull_request === undefined || !!object(subject.pull_request))
      && (event !== "pull_request_review" || typeof comment.state === "string" && /^[a-z_]{1,40}$/.test(comment.state));
    if (valid) {
      commentSubject = isPR ? "pull_request" : "issue"; authorId = Number(author!.id); authorType = String(author!.type);
      title = String(subject!.title);
      path = (isPR ? "/pull/" : "/issues/") + subject!.number
        + (event === "pull_request_review" ? "#pullrequestreview-" : event === "pull_request_review_comment" ? "#discussion_r" : "#issuecomment-") + comment!.id;
      summary = action + (event === "pull_request_review" ? " " + comment!.state : "") + ": " + (comment!.body ?? "");
    }
  } else {
    // Unknown repository notifications get metadata only; never traverse arbitrary payload.
    valid = true; generic = true; title = event; summary = action || "收到仓库事件（通用摘要）";
  }
  if (!valid) throw new WebhookError(400, "unsupported_or_invalid_event");
  const normalized = normalizeEvent({ source: "github", externalId: bodyHash,
    occurredAt: receivedAt, kind: "github." + event, title: repository + ": " + title, summary,
    actor: str(object(p.sender)?.login, 120) ?? "", ref: "https://github.com/" + repository + path });
  if (!normalized) throw new WebhookError(400, "invalid_normalized_event");
  return { deliveryId, bodyHash, repository, repositoryId, event, action, receivedAt, normalized, commentSubject, authorId, authorType, generic, ...subjects };
}
