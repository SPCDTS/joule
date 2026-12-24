import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import {
  canDeliverCrossScope, canDeliverToOwnerDirect, canManageControlPlane, canOrchestrateSubagents,
  canUseCoding, canUseMedia, canUseSkillRuntime, canUseSteps, isExternalIsolated, type PolicyPrincipal,
} from "../src/auth/policy";
import {
  capabilityForToolName, DEFAULT_TOOL_POLICY, formatExternalTurnCapabilities,
  hasAnyCodemodeCapability, isToolAllowedInDomain, normalizeToolPolicy,
} from "../src/auth/tool-policy";
import { classifyActionTier, classifyToolAction, requiresProposal } from "../src/agency/policy";
import { isOwnerActor, ownerDeliveryTarget, ownerQqId, ownerQqTarget, resolveChannelKind } from "../src/identity";
import { isLoopOrAutoMail, normalizeSubject } from "../src/mail/guard";
import { FILE_MAX_BYTES } from "../src/media/model";
import { PI_SAFETY_RULE } from "../src/prompt";
import { inboundKey, isAllowed, isTriggered, normalizeMessage, ownerIds, policyFrom, renderText, threadKey, type InboundInput } from "../src/policy";
import { workspaceExecutionEnv, type WorkspaceFiles } from "../src/sandbox/execution-env";
import { scheduledInput, type Schedule } from "../src/schedule/model";
import { defaultSettings } from "../src/settings";
import { isInboundMail, isOwnerDirectMessage, type InboundRow } from "../src/thread/model";

function qqEvent(messageId: number, text = "你好", userId = 10000003, groupId?: number, mention = false) {
  const message = [{ type: "text", data: { text } }];
  return {
    post_type: "message", message_type: groupId ? "group" : "private", self_id: 10000000, user_id: userId,
    message_id: messageId, time: 1700000000 + messageId, sender: { nickname: `成员${userId}` }, group_id: groupId,
    message: mention ? [{ type: "at", data: { qq: "10000000" } }, ...message] : message,
  };
}
function qqInput(messageId: number, text = "你好", userId = 10000003, groupId?: number, mention = false): InboundInput {
  const v = normalizeMessage(qqEvent(messageId, text, userId, groupId, mention));
  if (!v) throw new Error("invalid fixture");
  return v;
}

const secrets = { QQ_OWNER: "10000001,10000002", QQ_ALLOW_USERS: " 10000003 ", QQ_ALLOW_GROUPS: "200000001" };
const policy = policyFrom(secrets, defaultSettings(secrets));

describe("QQ routing & PolicyPrincipal", () => {
  it("renders segments, enforces trigger rules, routes scopes, and ignores malformed events", () => {
    const msg = normalizeMessage({ ...qqEvent(1), sender: { card: "名\n[来源]", nickname: "ignored" }, message: [
      { type: "reply", data: { id: 12 } }, { type: "at", data: { qq: "10000000" } },
      { type: "text", data: { text: " 查历史" } }, { type: "image", data: { file: "untrusted" } },
    ] });
    expect(msg).toMatchObject({ nickname: "名 来源", text: "[reply][@你] 查历史[image]", routeText: " 查历史", replyToId: "12", mentionedSelf: true, imageCount: 1 });
    expect(renderText([{ type: "at", data: { qq: "all" } }, { type: "at", data: { qq: "10000004", name: "四\n号" } }])).toBe("[@全体成员][@四 号 qq:10000004]");

    for (const text of ["@机器人", "[CQ:at,qq=10000000]"]) expect(isTriggered(policy, qqInput(1, text, 10000004, 200000001))).toBe(false);
    expect(isTriggered(policy, qqInput(1, "你好", 10000004, 200000001, true))).toBe(true);
    expect(isTriggered({ ...policy, groupTrigger: "off" }, qqInput(1, "你好", 10000004, 200000001, true))).toBe(false);
    expect(isTriggered({ ...policy, groupTrigger: "mention_or_reply" }, qqInput(1, "回复", 10000004, 200000001), true)).toBe(true);
    expect(isAllowed(policy, qqInput(1, "陌生人", 10000004))).toBe(false);
    expect(threadKey(policy, qqInput(1, "owner", 10000001))).toBe("owner");
    expect(threadKey(policy, qqInput(1))).toBe("owner");
    expect(threadKey(policy, qqInput(1, "群", 10000001, 200000001))).toBe("owner");
    expect(inboundKey(qqInput(1, "群", 10000004, 200000001))).toBe("10000000:group:200000001:10000004:1");

    for (const bad of [null, { ...qqEvent(1), post_type: "notice" }, { ...qqEvent(1), user_id: "0" }, { ...qqEvent(1), self_id: "bad" }]) expect(normalizeMessage(bad)).toBeUndefined();
    expect(ownerIds({ QQ_OWNER: "bad,0" })).toEqual([]);
    expect(defaultSettings({ QQ_ALLOW_USERS: "*" }).allowUsers).toEqual([]);
    expect(normalizeMessage(qqEvent(1, "文".repeat(17000)))?.text).toHaveLength(16000);
  });

  it("enforces ExecutionDomain capability checks and dynamic toolPolicy toggles", () => {
    const base: PolicyPrincipal = { domain: "owner", scope: "owner", actor: "10000001", owner: true, generation: 1, replyChannel: "qq", sourceInputId: "in-1" };
    const cont: PolicyPrincipal = { ...base, delegated: true };
    const sub: PolicyPrincipal = { ...cont, subagentId: "sub-1" };
    const extQq: PolicyPrincipal = { domain: "external", scope: "owner", actor: "10000003", owner: false, generation: 1, replyChannel: "qq", sourceInputId: "in-2" };
    const extGroupCont: PolicyPrincipal = { domain: "external", scope: "group:200000001", actor: "10000003", owner: false, delegated: true, generation: 1, replyChannel: "qq", sourceInputId: "in-1" };
    const extMail: PolicyPrincipal = { domain: "external", scope: "owner", actor: "stranger@example.test", owner: false, inboundMail: true, generation: 1, replyChannel: "web" };
    const extEvent: PolicyPrincipal = { domain: "external", scope: "owner", actor: "event", owner: false, eventTriage: true, generation: 1, replyChannel: "qq" };
    const auto: PolicyPrincipal = { ...base, domain: "autonomous", actor: "owner" };

    expect(isExternalIsolated(extQq)).toBe(true);
    expect(isExternalIsolated(extMail)).toBe(false);
    expect(isExternalIsolated(extEvent)).toBe(false);

    // Owner & autonomous
    expect(canOrchestrateSubagents(cont)).toBe(true);
    expect(canOrchestrateSubagents(sub)).toBe(true);
    expect(canOrchestrateSubagents(auto)).toBe(true);
    expect(canOrchestrateSubagents(extQq)).toBe(true);
    expect(canOrchestrateSubagents(extGroupCont)).toBe(false);
    expect(canOrchestrateSubagents(extMail)).toBe(false);
    expect(canOrchestrateSubagents(extEvent)).toBe(false);

    // Coding & skill runtime
    expect(canUseCoding(base)).toBe(true);
    expect(canUseCoding(sub)).toBe(true);
    expect(canUseCoding(auto)).toBe(true);
    expect(canUseCoding(extQq)).toBe(true);
    expect(canUseCoding(extMail)).toBe(false);
    expect(canUseCoding(extEvent)).toBe(false);
    expect(canUseCoding({ ...base, scope: "private:10000003", owner: false })).toBe(false);
    expect(canUseSkillRuntime(cont)).toBe(true);
    expect(canUseSkillRuntime(auto)).toBe(true);
    expect(canUseSkillRuntime(extQq)).toBe(false);

    // Control plane & cross-scope delivery
    expect(canManageControlPlane(base)).toBe(true);
    expect(canManageControlPlane(cont)).toBe(false);
    expect(canManageControlPlane(auto)).toBe(false);
    expect(canDeliverToOwnerDirect(base)).toBe(true);
    expect(canDeliverToOwnerDirect(cont)).toBe(true);
    expect(canDeliverToOwnerDirect(auto)).toBe(true);
    expect(canDeliverToOwnerDirect({ ...auto, owner: false })).toBe(false);
    expect(canDeliverToOwnerDirect(extQq)).toBe(false);
    expect(canDeliverToOwnerDirect(extMail)).toBe(false);
    expect(canDeliverToOwnerDirect(extEvent)).toBe(false);
    expect(canDeliverCrossScope(base)).toBe(true);
    expect(canDeliverCrossScope(auto)).toBe(true);
    expect(canDeliverCrossScope({ ...auto, owner: false })).toBe(false);
    expect(canDeliverCrossScope(cont)).toBe(false);
    expect(canDeliverCrossScope(extQq)).toBe(false);

    // Steps & media
    expect(canUseSteps(base)).toBe(true);
    expect(canUseSteps(auto)).toBe(false);
    expect(canUseSteps(extQq)).toBe(false);
    expect(canUseMedia(cont, "media_recall")).toBe(true);
    expect(canUseMedia(cont, "media_send")).toBe(true);
    expect(canUseMedia(auto, "media_send")).toBe(true);
    expect(canUseMedia(auto, "media_send", normalizeToolPolicy({ autonomous: [], external: [] }))).toBe(false);
    expect(canUseMedia(extQq, "media_recall")).toBe(true);
    expect(canUseMedia(extQq, "media_send")).toBe(true);
    expect(canUseMedia(extMail, "media_recall")).toBe(false);
    expect(canUseMedia(extEvent, "media_send")).toBe(false);

    // Dynamic policy overrides + normalization + tool lookup
    const normalized = normalizeToolPolicy({
      autonomous: ["send_message", "send_file", "qq_read", "skill_publish", "control_plane", "external_action", "sandbox_manage"],
      external: ["send_message", "qq_read", "mind_write", "control_plane", "unknown_tool"],
    });
    expect(normalized.autonomous).toEqual(["sendIM", "readIM"]);
    expect(normalized.external).toEqual(["sendIM", "readIM"]);
    expect(normalized.owner.length).toBeGreaterThanOrEqual(19);

    const minimal = normalizeToolPolicy({ autonomous: ["sendIM"], external: ["sendIM"] });
    expect(canUseCoding(extQq, normalized)).toBe(false);
    expect(canOrchestrateSubagents(extQq, normalized)).toBe(false);
    expect(canOrchestrateSubagents(auto, normalized)).toBe(false);
    expect(canUseMedia(extQq, "media_recall", normalized)).toBe(true);
    expect(canUseMedia(extQq, "media_recall", minimal)).toBe(false);
    expect(hasAnyCodemodeCapability(normalized, "external")).toBe(false);
    expect(hasAnyCodemodeCapability(DEFAULT_TOOL_POLICY, "external")).toBe(true);

    expect(capabilityForToolName("mcp_manage")).toBe("control_plane");
    expect(capabilityForToolName("mcp_refresh_tools")).toBe("control_plane");
    expect(capabilityForToolName("mcp_notion_search_deadbeef")).toBe("mcp_tools");
    expect(capabilityForToolName("skill_list")).toBe("skill_bash");
    expect(capabilityForToolName("read_skill")).toBe("read_skill");
    expect(capabilityForToolName("r2_list")).toBe("coding");
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "bash")).toBe(true);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "r2_list")).toBe(true);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "file_copy")).toBe(true);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "sendIM")).toBe(true);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "readIM")).toBe(true);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "send_message")).toBe(false);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "send_file")).toBe(false);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "qq_read")).toBe(false);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "r2_read")).toBe(false);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "r2_write")).toBe(false);
    expect(isToolAllowedInDomain(DEFAULT_TOOL_POLICY, "external", "mind_remember")).toBe(false);
    expect(isToolAllowedInDomain(normalized, "external", "bash")).toBe(false);
    expect(isToolAllowedInDomain(normalized, "external", "r2_list")).toBe(false);
    expect(isToolAllowedInDomain(normalized, "external", "file_copy")).toBe(false);
    expect(formatExternalTurnCapabilities(DEFAULT_TOOL_POLICY)).toContain("ext:<scope>");
    expect(formatExternalTurnCapabilities(DEFAULT_TOOL_POLICY)).toContain("generate_image（经 codemode 调用并在本会话隔离空间生成 r2://.tmp/... 图片，用 sendIM(attachments) 发送）");
    expect(formatExternalTurnCapabilities(normalized)).toContain("文件读写与沙箱脚本");
    expect(PI_SAFETY_RULE).toContain("外部通道隔离模式");
    expect(PI_SAFETY_RULE).toContain("以 <turn-identity> 声明的本回合可用与锁定能力为准");
    expect(PI_SAFETY_RULE).not.toContain("生图、设备、MCP");
  });

  it("renders schedule target hint only for legacy group/private conversations", () => {
    const sample = (conversation: Schedule["conversation"]): Schedule => ({
      id: "9e06c3bd-480f-4d45-bdea-67305d7a2058",
      revision: 1,
      name: "早报",
      prompt: "生成早报",
      conversation,
      rule: { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=30", dtstart: 0 },
      status: "active",
      mode: "thread",
      options: { stale_after_ms: 600_000 },
      created_by: "qq:10000001",
      created_at: 0,
      updated_at: 0,
      next_fire_at: 0,
      failures: 0,
      runs: [],
    });
    const ownerPrompt = scheduledInput(sample("owner"), 1_796_949_000_000, 1);
    expect(ownerPrompt).not.toContain("目标会话");
    expect(ownerPrompt).toContain("target（qq:group:ID 或 qq:private:ID）");
    const legacyPrompt = scheduledInput(sample("group:200000001" as "owner"), 1_796_949_000_000, 2);
    expect(legacyPrompt).toContain("目标会话 qq:group:200000001");
  });
});

describe("identity, inbound classification & action tiers", () => {
  it("classifies owner direct messages vs inbound mail", () => {
    const row = (over: Partial<InboundRow>): InboundRow => ({
      message_id: "m-1", platform_message_id: "p-1", user_id: "10000001", self_id: "10000000",
      text: "hi", received_at: 1, status: "queued", turn_id: null,
      chat_kind: "private", chat_id: "10000001", nickname: "主人",
      scope_name: "", when_busy: null, kind: "message", reply_channel: "qq",
      session_generation: 0, mail_meta: null, ...over,
    });
    expect(isOwnerDirectMessage({ QQ_OWNER: "10000001" }, row({}))).toBe(true);
    expect(isOwnerDirectMessage({ QQ_OWNER: "10000001" }, row({ user_id: "10000003", chat_id: "10000003" }))).toBe(false);
    expect(isOwnerDirectMessage({ QQ_OWNER: "10000001" }, row({ chat_kind: "group", chat_id: "200000001" }))).toBe(false);
    expect(isOwnerDirectMessage({ QQ_OWNER: "10000001" }, row({ user_id: "admin:web", chat_id: "owner", reply_channel: "web" }))).toBe(true);
    const mailRow = row({ user_id: "mail:alice@example.test", chat_id: "owner", reply_channel: "web", mail_meta: JSON.stringify({ mailbox: "bot@mail.test", mailId: "m1", sender: "alice@example.test", senderLabel: "Alice", subject: "Hi" }) });
    expect(isInboundMail(mailRow)).toBe(true);
    expect(isOwnerDirectMessage({ QQ_OWNER: "10000001" }, mailRow)).toBe(false);
  });

  it("unifies owner actors across web and QQ even when QQ_OWNER is empty", () => {
    expect(isOwnerActor({}, "owner", "web")).toBe(true);
    expect(isOwnerActor({}, "admin:web", "web")).toBe(true);
    expect(isOwnerActor({}, "admin:web", "qq")).toBe(false);
    expect(isOwnerActor({ QQ_OWNER: "10000001" }, "qq:10000001")).toBe(true);
    expect(isOwnerActor({ QQ_OWNER: "10000001" }, "10000003")).toBe(false);
    expect(ownerQqId({})).toBeUndefined();
    expect(ownerQqTarget({})).toBeUndefined();
    expect(ownerDeliveryTarget({})).toEqual({ kind: "private", userId: "owner" });
    expect(ownerDeliveryTarget({ QQ_OWNER: "10000001" })).toEqual({ kind: "private", userId: "10000001" });
    expect(resolveChannelKind({ reply_channel: "web", kind: "message" })).toBe("web");
    expect(resolveChannelKind({ reply_channel: "qq", kind: "event" })).toBe("system");
  });

  it("classifies action tiers and detects email loops", () => {
    expect(classifyActionTier("mind_write")).toBe(0);
    expect(classifyActionTier("mail_reply")).toBe(1);
    expect(classifyActionTier("gmail_send")).toBe(2);
    expect(classifyActionTier("mail_send")).toBe(2);
    expect(classifyToolAction("gmail_send")).toBe("gmail_send");
    expect(classifyToolAction("external_action")).toBe("mail_reply");
    expect(classifyToolAction("mcp_manage")).toBe("control_plane");
    expect(classifyToolAction("mcp_cua_space_bash_deadbeef")).toBeUndefined();
    expect(classifyToolAction("mcp_github_create_issue_deadbeef")).toBeUndefined();
    expect(requiresProposal("gmail_send", true)).toBe(true);
    expect(requiresProposal("mail_send", true)).toBe(true);
    expect(requiresProposal("gmail_send", false)).toBe(false);
    expect(requiresProposal("mail_reply", true)).toBe(false);

    expect(normalizeSubject("Re: 回复:  项目进展 ")).toBe("项目进展");
    expect(isLoopOrAutoMail(new Headers({ "X-Joule-Loop": "1" }), "a@b.test", "joule@b.test")).toBe(true);
    expect(isLoopOrAutoMail(new Headers({ "Auto-Submitted": "auto-replied" }), "a@b.test", "joule@b.test")).toBe(true);
    expect(isLoopOrAutoMail(new Headers({ Precedence: "bulk" }), "a@b.test", "joule@b.test")).toBe(true);
    expect(isLoopOrAutoMail(new Headers(), "joule@b.test", "joule@b.test")).toBe(true);
    expect(isLoopOrAutoMail(new Headers(), "human@b.test", "joule@b.test")).toBe(false);
  });
});

describe("Code Mode execution env", () => {
  it("reads/writes bounded workspace files, preserves BOM/newlines, and rejects escapes or revoked permissions", async () => {
    const context = BACKGROUND_CONTEXT, bytes = new TextEncoder().encode("\uFEFF中文\r\n第二行\n"), contents = new Map([["/out/note.txt", bytes]]);
    const files: WorkspaceFiles = {
      readBlob: vi.fn(async p => { const b = contents.get(p); if (!b) throw Error("not_found"); return { bytes: b, name: "note.txt", mime: "text/plain" }; }),
      writeFile: vi.fn(async (p, d) => { const b = typeof d === "string" ? new TextEncoder().encode(d) : d; contents.set(p, b); return { bytes: b.length }; }),
      readObject: vi.fn(async k => { const d = contents.get(k); if (!d) throw Error("not_found"); return d; }),
      writeObject: vi.fn(async (k, c) => { const b = typeof c === "string" ? new TextEncoder().encode(c) : c; contents.set(k, b); return { bytes: b.length }; }),
      createOutputPrefix: vi.fn(async () => "r2://.tmp/1790000000000/codemode/test"),
    };
    let allowed = true;
    const api = workspaceExecutionEnv({ id: "test", cwd: "/out", files: async () => { if (!allowed) throw Error("permission_denied"); return files; } });
    expect(await api.writeFile("large.bin", new Uint8Array(FILE_MAX_BYTES + 1), context)).toMatchObject({ ok: false, error: { message: "too_large" } });
    expect(await api.readTextFile("note.txt", context)).toEqual({ ok: true, value: "\uFEFF中文\r\n第二行\n" });
    expect(await api.readTextLines("note.txt", { maxLines: 1 }, context)).toEqual({ ok: true, value: ["\uFEFF中文"] });
    expect(await api.createTempFile({ prefix: "t-", suffix: ".png" }, context)).toEqual({ ok: true, value: "r2://.tmp/1790000000000/codemode/test/output.png" });
    await api.cleanup(context);
    expect(contents.has("r2://.tmp/1790000000000/codemode/test/output.png")).toBe(true);
    expect(await api.exec("pwd", {}, context)).toMatchObject({ ok: false, error: { code: "shell_unavailable" } });
    expect(await api.writeFile("../../outside", "x", context)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    allowed = false;
    expect(await api.readBinaryFile("note.txt", context)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
  });
});
