import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import {
  canDeliverCrossScope, canManageControlPlane, canOrchestrateSubagents,
  canUseCoding, canUseMedia, canUseSkillRuntime, canUseSteps, mcpApprovalRequired, type PolicyPrincipal,
} from "../src/auth/policy";
import { classifyActionTier, classifyToolAction, isExternalMailThread, isWorkThread, requiresProposal } from "../src/agency/policy";
import { isOwnerActor, ownerDeliveryTarget, ownerQqId, ownerQqTarget, resolveChannelKind } from "../src/identity";
import { isLoopOrAutoMail, mailThreadKey, normalizeSubject } from "../src/mail/guard";
import { FILE_MAX_BYTES } from "../src/media/model";
import { canWriteMemory, canWriteRuleMemory, type MemoryBinding } from "../src/memory/tools";
import { inboundKey, isAllowed, isTriggered, normalizeMessage, ownerIds, policyFrom, renderText, threadKey, type InboundInput } from "../src/policy";
import { workspaceExecutionEnv, type WorkspaceFiles } from "../src/sandbox/execution-env";
import { defaultSettings } from "../src/settings";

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
    expect(threadKey(policy, qqInput(1))).toBe("private:10000003");
    expect(threadKey(policy, qqInput(1, "群", 10000001, 200000001))).toBe("group:200000001");
    expect(inboundKey(qqInput(1, "群", 10000004, 200000001))).toBe("10000000:group:200000001:10000004:1");

    for (const bad of [null, { ...qqEvent(1), post_type: "notice" }, { ...qqEvent(1), user_id: "0" }, { ...qqEvent(1), self_id: "bad" }]) expect(normalizeMessage(bad)).toBeUndefined();
    expect(ownerIds({ QQ_OWNER: "bad,0" })).toEqual([]);
    expect(defaultSettings({ QQ_ALLOW_USERS: "*" }).allowUsers).toEqual([]);
    expect(normalizeMessage(qqEvent(1, "文".repeat(17000)))?.text).toHaveLength(16000);
  });

  it("enforces ExecutionDomain capability checks and MCP approval rules", () => {
    const base: PolicyPrincipal = { domain: "direct_human", scope: "owner", actor: "10000001", owner: true, generation: 1, replyChannel: "qq", sourceInputId: "in-1" };
    const cont: PolicyPrincipal = { ...base, domain: "mission_continuation" };
    const sub: PolicyPrincipal = { ...cont, domain: "mission_subagent", subagentId: "sub-1" };
    const groupCont: PolicyPrincipal = { domain: "mission_continuation", scope: "group:200000001", actor: "10000003", owner: false, generation: 1, replyChannel: "qq", sourceInputId: "in-1" };
    const ext: PolicyPrincipal = { ...base, domain: "external_untrusted", owner: false, sourceInputId: undefined };

    expect(canOrchestrateSubagents(cont)).toBe(true);
    expect(canOrchestrateSubagents(groupCont)).toBe(false);
    expect(canOrchestrateSubagents(sub)).toBe(false);
    expect(canOrchestrateSubagents(ext)).toBe(false);
    expect(canUseCoding(base)).toBe(true);
    expect(canUseCoding(sub)).toBe(true);
    expect(canUseCoding(groupCont)).toBe(false);
    expect(canUseSkillRuntime(cont)).toBe(true);
    expect(canUseSkillRuntime(groupCont)).toBe(false);
    expect(canUseCoding(ext)).toBe(false);
    expect(canUseCoding({ ...base, scope: "private:10000003", owner: false })).toBe(false);
    expect(canManageControlPlane(base)).toBe(true);
    expect(canManageControlPlane(cont)).toBe(false);
    expect(canDeliverCrossScope(base)).toBe(true);
    expect(canDeliverCrossScope(cont)).toBe(false);
    expect(canUseSteps(cont)).toBe(true);
    expect(canUseSteps(ext)).toBe(false);
    expect(canUseMedia(cont, "media_recall")).toBe(true);
    expect(canUseMedia(ext, "media_recall")).toBe(false);
    expect(canUseMedia(ext, "media_send")).toBe(true);
    expect(mcpApprovalRequired(base)).toBe(false);
    expect(mcpApprovalRequired(groupCont)).toBe(true);
    expect(mcpApprovalRequired(ext)).toBe(true);
  });
});

describe("memory write authorization", () => {
  const member: MemoryBinding = { ns: "group:200000001", owner: false, userId: "10000003", turnId: "turn:synthetic", scope: "group:200000001", messageId: "1", origin: "message" };
  it("isolates memory & rule writes across scopes and origins", () => {
    expect(canWriteMemory(member)).toBe(true);
    expect(canWriteMemory({ ...member, ns: "private:10000003", scope: "private:10000003" })).toBe(true);
    expect(canWriteMemory({ ...member, ns: "private:10000004", scope: "private:10000004" })).toBe(false);
    expect(canWriteMemory({ ...member, ns: "owner" })).toBe(false);
    expect(canWriteMemory({ ...member, ns: "owner", owner: true, scope: "private:10000003" })).toBe(true);
    expect(canWriteMemory({ ...member, owner: true, origin: "subagent" })).toBe(true);
    expect(canWriteMemory({ ...member, owner: true, origin: "event" })).toBe(false);
    expect(canWriteMemory({ ...member, owner: true, origin: "agent" })).toBe(false);
    expect(canWriteMemory({ ...member, origin: "web", userId: "owner" })).toBe(true);
    expect(canWriteMemory({ ...member, origin: "web", userId: "admin:web" })).toBe(true);

    expect(canWriteRuleMemory({ ...member, owner: true })).toBe(true);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "web", userId: "owner" })).toBe(true);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "web", userId: "admin:web" })).toBe(true);
    expect(canWriteRuleMemory(member)).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "subagent" })).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "event" })).toBe(false);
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

  it("classifies workstream tiers, detects email loops, and stabilizes ext:mail thread keys", () => {
    const wid = "11111111-1111-4111-8111-111111111111";
    expect(isWorkThread("work:events")).toBe(true);
    expect(isWorkThread(`work:schedule:${wid}`)).toBe(true);
    expect(isWorkThread(`work:commitment:${wid}`)).toBe(true);
    expect(isWorkThread("owner")).toBe(false);
    expect(classifyActionTier("mind_write")).toBe(0);
    expect(classifyActionTier("mail_reply")).toBe(1);
    expect(classifyActionTier("gmail_send")).toBe(2);
    expect(classifyToolAction("gmail_send")).toBe("gmail_send");
    expect(requiresProposal("gmail_send", true)).toBe(true);
    expect(requiresProposal("gmail_send", false)).toBe(false);
    expect(requiresProposal("mail_reply", true)).toBe(false);

    expect(normalizeSubject("Re: 回复:  项目进展 ")).toBe("项目进展");
    const k1 = mailThreadKey("Joule@mail.example.test", "Bob@Example.Test", "项目进展");
    const k2 = mailThreadKey("joule@mail.example.test", "bob@example.test", "Re: 项目进展");
    expect(k1).toBe(k2);
    expect(isExternalMailThread(k1)).toBe(true);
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
