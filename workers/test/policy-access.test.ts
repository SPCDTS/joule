import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  fakeRemote,
  input,
  login,
  rows,
  sandboxRuntimeFixture,
  scriptedModel,
  seedThreadInput,
  thread,
} from "./helpers";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { GrantStore } from "../src/auth/grants";
import { PermissionManagement } from "../src/auth/management";
import { MCP_CONFIG, noEnvironments } from "../src/mcp/config";
import { McpPolicyStore, type McpAuthority } from "../src/mcp/policy";
import { messageId } from "../src/communication/service";
import { RegistryDO } from "../src/registry";
import { SandboxDO } from "../src/sandbox/do";
import type { InboundRow } from "../src/thread/model";
import type { ThreadPolicy } from "../src/thread/policy";

afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

const OWNER_QQ = "qq:10000001";
const MEMBER_QQ = "qq:10000003";
const PRIVATE_SCOPE = "private:10000003";

describe("GrantStore workspace_epoch UUID pinning & revocation", () => {
  it("mints, preserves across benign updates, clears on revoke, and rotates workspace_epoch on re-grant", async () => {
    await runInDurableObject(env.REGISTRY.getByName("main"), (_i, state) => {
      const store = new GrantStore(state.storage, { QQ_OWNER: "10000001" });
      const first = store.put({ user: MEMBER_QQ, caps: ["workspace", "schedule"], expires_in_hours: 24 }, OWNER_QQ, 1_000);
      expect(first.workspace_epoch).toMatch(/^[0-9a-f-]{36}$/);
      expect(store.workspaceEpoch(MEMBER_QQ, PRIVATE_SCOPE, 2_000)).toBe(first.workspace_epoch);
      expect(store.canAccess({ user: MEMBER_QQ, cap: "workspace", scope: PRIVATE_SCOPE }, 2_000)).toBe(true);
      expect(store.canAccess({ user: MEMBER_QQ, cap: "workspace", scope: TEST_GROUP }, 2_000)).toBe(false);

      // Extending expiry preserves existing workspace_epoch
      const extended = store.put({ user: MEMBER_QQ, caps: ["workspace"], expires_in_hours: 48 }, OWNER_QQ, 3_000);
      expect(extended.workspace_epoch).toBe(first.workspace_epoch);

      // Revoking workspace clears epoch; re-granting mints a NEW epoch
      store.revoke({ user: MEMBER_QQ, caps: ["workspace"] }, 4_000);
      expect(store.workspaceEpoch(MEMBER_QQ, PRIVATE_SCOPE, 5_000)).toBeUndefined();

      const second = store.put({ user: MEMBER_QQ, caps: ["workspace"] }, OWNER_QQ, 6_000);
      expect(second.workspace_epoch).toMatch(/^[0-9a-f-]{36}$/);
      expect(second.workspace_epoch).not.toBe(first.workspace_epoch);
    });
  });

  it("pins workspace_epoch on private human input and revokes active coding & subagentCoding when grant rotates", async () => {
    const perm = new PermissionManagement(env);
    await perm.apply({ action: "set_user", input: { user: MEMBER_QQ, caps: ["workspace"] } }, OWNER_QQ);
    await seedThreadInput(PRIVATE_SCOPE, 10000003, 1, "turn-priv");

    const pinned = await runInDurableObject(thread(PRIVATE_SCOPE), async (i, s) => {
      const policy = (i as unknown as { policy: ThreadPolicy }).policy;
      const row = s.storage.sql.exec<InboundRow>("SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1").one();
      const principal = await policy.codingPrincipalForInput(row);
      expect(principal?.workspaceEpoch).toMatch(/^[0-9a-f-]{36}$/);
      return { epoch: principal?.workspaceEpoch, messageId: row.message_id };
    });

    // Spawn a subagent inheriting the pinned workspaceEpoch
    const cid = crypto.randomUUID(), address = `sub:${PRIVATE_SCOPE}:${cid}`;
    const identity = { turn: "message" as const, as: { userId: "10000003", nickname: "", owner: false } };
    const origin = { generation: 0, target: { kind: "private" as const, userId: "10000003" }, selfId: "10000000", scopeName: "", sourceInputId: pinned.messageId, workspaceEpoch: pinned.epoch!, capabilities: { coding: true } };
    await runInDurableObject(thread(PRIVATE_SCOPE), (_i, s) => {
      s.storage.sql.exec("INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline) VALUES(?,'test',?,'running',?,?,0,0)", cid, Date.now(), JSON.stringify(identity), JSON.stringify(origin));
    });
    await env.SUBAGENT.getByName(address).start({ parent: PRIVATE_SCOPE, id: cid, task: "test", identity, model: { provider: "faux", id: "test" }, capabilities: { coding: true } });
    expect((await thread(PRIVATE_SCOPE).validateSubagentAccess(cid))?.capabilities.coding).toBe(true);

    // Rotating the grant (revoke -> re-grant) mints a new epoch, invalidating BOTH the old human input AND the child
    await perm.apply({ action: "revoke_user", input: { user: MEMBER_QQ, caps: ["workspace"] } }, OWNER_QQ);
    await perm.apply({ action: "set_user", input: { user: MEMBER_QQ, caps: ["workspace"] } }, OWNER_QQ);

    await runInDurableObject(thread(PRIVATE_SCOPE), async (i, s) => {
      const policy = (i as unknown as { policy: ThreadPolicy }).policy;
      const row = s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id=?", pinned.messageId).one();
      expect(await policy.codingPrincipalForInput(row)).toBeUndefined();
      await s.storage.deleteAlarm();
    });
    const codingRes = await runInDurableObject(thread(PRIVATE_SCOPE), i => i.subagentCoding(cid, { kind: "read", operationId: "after-rotate", path: "a.txt" }));
    expect(codingRes.isError).toBe(true);
    await runInDurableObject(env.SUBAGENT.getByName(address), (_i, s) => s.storage.deleteAlarm());
  });
});

describe("PermissionManagement & group/private/generation policy boundaries", () => {
  it("inspects aggregated user, MCP, skill, and device permissions and handles apply changes", async () => {
    fakeRemote();
    await login();
    const perm = new PermissionManagement(env);
    await perm.apply({ action: "set_user", input: { user: MEMBER_QQ, caps: ["send", "schedule"], targets: ["qq:group:200000001"] } }, OWNER_QQ);
    await perm.apply({
      action: "set_mcp",
      input: { scope: TEST_GROUP, server: "notion", expected: "none", input: { tools: ["notion-search"], resourceAllow: [], actors: ["10000003"], expiresAt: null } },
    });

    const summary = await perm.inspect(MEMBER_QQ, TEST_GROUP);
    expect(summary.total).toBe(1);
    expect(summary.permissions.caps).toEqual(["send", "schedule"]);
    expect(summary.permissions.targets).toEqual(["qq:group:200000001"]);
    expect(summary.permissions.mcp[0]).toMatchObject({ server: "notion", tools: ["notion-search"], status: "current" });
    await expect(perm.apply({ action: "set_user", input: { user: MEMBER_QQ, caps: ["send"] } })).rejects.toThrow("owner_required");
  });

  it("allows group direct_human sandbox coding while denying skill_publish and cf management", async () => {
    await runInDurableObject(env.SANDBOX.getByName(TEST_GROUP), instance => {
      const host = sandboxRuntimeFixture();
      Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, { runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset });
    });

    const publishSpy = vi.spyOn(RegistryDO.prototype, "skillPublish");
    const seen = scriptedModel([{
      name: "codemode",
      args: { code: 'text(ALL_TOOLS.map(t => t.name).join(",")); try { text(await tools.skill_publish({path:"out/s",packageHash:"' + "a".repeat(64) + '",expectedRevision:"absent"})); } catch (e) { text(String(e)); }' },
    }]);
    await thread(TEST_GROUP).submit(input(1, "检查群工具", 10000004, 200000001, true));
    expect(seen.outputs.join("\n")).toContain("skill_publish_denied");
    expect(seen.outputs.join("\n")).not.toMatch(/sandbox_list|sandbox_create|web_fetch/);
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("blocks nested coding & send_file after mid-turn generation bump and denies private/self/schedule coding", async () => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec").mockImplementation(async () => {
      await runInDurableObject(thread(TEST_GROUP), (_i, s) => { s.storage.sql.exec("UPDATE session_state SET generation=generation+1 WHERE id=1"); });
      return { stdout: "first", stderr: "", code: 0, timedOut: false, truncated: false };
    });
    const exportSpy = vi.spyOn(SandboxDO.prototype, "exportAsset");
    const genSeen = scriptedModel([
      { name: "codemode", args: { code: 'text(await tools.bash({command:"first"})); text(await tools.bash({command:"second"}));' } },
      { name: "send_file", args: { path: "out/a.png" } },
    ]);
    await thread(TEST_GROUP).submit(input(2, "代次撤权", 10000004, 200000001, true));
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy).not.toHaveBeenCalled();
    expect(genSeen.outputs.join("\n")).toContain("本回合无权使用沙箱工具");
  });

  it.each(["private", "self", "schedule"] as const)("denies %s coding", async kind => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    scriptedModel([{ name: "codemode", args: { code: 'text(await tools.bash({command:"forbidden"}));' } }]);
    const msg = input(kind === "private" ? 3 : 4, "运行", kind === "self" ? 10000000 : 10000004, kind === "private" ? undefined : 200000001, true);
    await thread(kind === "private" ? "private:10000004" : TEST_GROUP).submit({ ...msg, ...(kind === "schedule" ? { kind: "schedule" as const } : {}) });
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("enforces cs-event-guard read-only tools & noEnvironments() on event and non-child agent turns", async () => {
    fakeRemote();
    await login();
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const owner = thread("owner");
    const seen = scriptedModel([
      { name: "mem_remember", args: { kind: "fact", text: "不可写" } },
      { name: "subagent", args: { action: "spawn", task: "x" } },
      { name: "agent_send", args: { to: TEST_GROUP, text: "hi" } },
      { name: "generate_image", args: { prompt: "cat" } },
      { name: "bash", args: { command: "ls" } },
      { name: "write", args: { path: "x.txt", content: "x" } },
      { name: "edit", args: { path: "x.txt", edits: [{ oldText: "x", newText: "y" }] } },
      { name: "send_file", args: { path: "x.txt" } },
      { name: "codemode", args: { code: 'text("blocked")' } },
    ]);
    await owner.deliverEvent({ ...input(10, "[外部事件] gmail · 告警", 10000001), kind: "event", messageId: "evt_gmail_readonly_1" });
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(9);
    expect(seen.outputs.slice(0, 4).every(o => o.includes("event_turn_readonly"))).toBe(true);
    expect(seen.outputs.slice(4).every(o => o.includes("not available") || o.includes("event_turn_readonly"))).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();

    // Non-child agent turn + McpPolicyStore.environments()
    await seedThreadInput("owner", 10000001, 1, "turn-owner");
    await evictDurableObject(owner);
    const agentSeen = scriptedModel([{ name: "auth_grant", args: { user: MEMBER_QQ, caps: ["send"] } }]);
    await owner.agentReceive({ id: messageId(TEST_GROUP, "0:ext-1"), from: TEST_GROUP, to: "owner", text: "外部 agent 来信", files: [], targetGeneration: 0 });
    await expect.poll(() => agentSeen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);
    expect(agentSeen.outputs.join("\n")).toMatch(/owner|denied/);

    await runInDurableObject(owner, async (_i, state) => {
      const store = new McpPolicyStore(new DurableObjectSqliteDatabase(state.storage), MCP_CONFIG);
      const srv = { id: "notion", transport: { kind: "http", url: "https://mcp.example" }, enabled: true, credential: { kind: "none" }, tools: { allow: [] }, resourceAllow: [], environments: [{ id: "prod", name: "prod" }], access: { revision: "r1" } } as unknown as Parameters<McpPolicyStore["environments"]>[1];
      const evtAuth: McpAuthority = { scope: "owner", kind: "event", actor: "10000001", owner: true, generation: 0, replyChannel: "qq" };
      const agtAuth: McpAuthority = { scope: "owner", kind: "agent", actor: TEST_GROUP, owner: false, generation: 0, replyChannel: "qq" };
      expect(await store.environments(evtAuth, srv)).toEqual(noEnvironments());
      expect(await store.environments(agtAuth, srv)).toEqual(noEnvironments());
    });
  });
});
