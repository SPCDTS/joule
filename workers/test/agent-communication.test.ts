import { abortAllDurableObjects, env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "@earendil-works/pi-durable";
import {
  TEST_GROUP,
  createSubagentFixture,
  input,
  sandboxRuntimeFixture,
  seedThreadInput,
  thread,
  twoModels,
} from "./helpers";
import { EdgeStore } from "../src/communication/edges";
import {
  assertNoCredentials,
  baselineEdges,
  configuredEdge,
  messageId,
  redactReport,
} from "../src/communication/service";
import { ThreadMcp } from "../src/mcp";
import { MCP_CONFIG } from "../src/mcp/config";
import { McpPolicyStore } from "../src/mcp/policy";
import { MediaRepository } from "../src/media/repository";
import type { InboundRow } from "../src/thread/model";

const group = TEST_GROUP;

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function sendFrom(from: string, to: string, seedId = "msg", text = "hello", kind?: string, files?: string[]) {
  return runInDurableObject(env.THREAD.getByName(from), async (i, s) => {
    const row = s.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM inbound WHERE kind='message' ORDER BY rowid DESC LIMIT 1").one();
    return (i as unknown as { subagentHost: { sendAgentMessage(args: unknown, seed: string, row: unknown): Promise<{ messageId: string; status: string; files: string[] }> } })
      .subagentHost.sendAgentMessage({ to, text, ...(files ? { files } : {}) }, seedId, { ...row, ...(kind ? { kind } : {}) });
  });
}

describe("EdgeStore & communication service primitives", () => {
  it("evaluates baseline/override edges, rejects invalid/self/child edges, and enforces limits", async () => {
    const cfg = JSON.stringify([["owner", group]]);
    expect(baselineEdges(cfg)).toEqual([["owner", group]]);
    expect(configuredEdge(cfg, "owner", group)).toBe(true);
    expect(() => baselineEdges('["bad"]')).toThrow("agent_invalid_config");

    await runInDurableObject(env.REGISTRY.getByName("main"), (_i, state) => {
      const store = new EdgeStore(state.storage, cfg);
      expect(store.allowed("owner", group)).toBe(true);
      expect(store.allowed(group, "owner")).toBe(false);
      store.set(group, "owner", "allow", "qq:10000001");
      expect(store.allowed(group, "owner")).toBe(true);
      store.set("owner", group, "deny", "qq:10000001");
      expect(store.allowed("owner", group)).toBe(false);
      expect(store.list().some(e => e.from === group && e.to === "owner" && e.effective === true)).toBe(true);
      expect(() => store.set("owner", "owner", "allow", "qq:10000001")).toThrow("agent_invalid_edge");
      expect(() => store.set("owner", "sub:owner:11111111-1111-4111-8111-111111111111", "allow", "qq:10000001")).toThrow("agent_invalid_edge");
    });
  });

  it("detects credentials in text/files and redacts structured secret blocks in reports", () => {
    expect(() => assertNoCredentials("token=ghp_1234567890abcdefghij1234567890")).toThrow("agent_credentials_forbidden");
    expect(() => assertNoCredentials("ok", "/scratch/.env.production")).toThrow("agent_credentials_forbidden");

    const yamlSecret = "before: keep\npassword: |\n  SYNTHETIC_BLOCK_123456\nvisible: ok";
    expect(() => assertNoCredentials(yamlSecret)).toThrow("agent_credentials_forbidden");
    const redacted = redactReport(yamlSecret);
    expect(redacted).not.toContain("SYNTHETIC_BLOCK_123456");
    expect(redacted).toContain("visible: ok");
    expect(redactReport(redacted)).toBe(redacted);
  });
});

describe("cross-thread authority, idempotency, and attachment recovery", () => {
  it("isolates untrusted peer agent turns from owner sandbox/MCP and denies event/schedule agent_send", async () => {
    await seedThreadInput("owner", 10000001, 1, "turn-owner");
    await seedThreadInput(group, 10000003, 1, "turn-group");
    const receipt = await sendFrom(group, "owner", "peer-1", "来自群里的汇报");
    expect(receipt.status).toBe("accepted");
    expect(receipt.messageId).toBe(messageId(group, "0:peer-1"));

    // Idempotent duplicate vs conflicting body
    expect((await sendFrom(group, "owner", "peer-1", "来自群里的汇报")).status).toBe("duplicate");
    await expect(sendFrom(group, "owner", "peer-1", "篡改文本")).rejects.toThrow("agent_message_conflict");

    await runInDurableObject(env.THREAD.getByName("owner"), async (i, s) => {
      const host = i as unknown as {
        policy: { codingPrincipalForInput(row: unknown): Promise<unknown>; mcpAuthority(row: unknown): Promise<Record<string, unknown>> };
        database: ConstructorParameters<typeof McpPolicyStore>[0];
      };
      const peer = s.storage.sql.exec("SELECT * FROM inbound WHERE kind='agent'").one();
      expect(await host.policy.codingPrincipalForInput(peer)).toBeUndefined();
      const auth = await host.policy.mcpAuthority(peer);
      expect(auth).toMatchObject({ kind: "agent", actor: "agent:owner", owner: false });

      const policy = new McpPolicyStore(host.database);
      const server = { id: "notion", access: { revision: "r" }, tools: { allow: ["read"] }, resourceAllow: ["doc:"] } as never;
      expect(await policy.allows(auth as never, server, "read")).toBe(false);

      const mcp = new ThreadMcp(host.database, env, createRegistry(), async () => auth as never, MCP_CONFIG, { scope: "owner" });
      await expect(mcp.setAccess(group, "notion", { tools: [], resourceAllow: [], actors: ["*"], expiresAt: null }, "none", { ...auth, owner: true } as never)).rejects.toThrow("denied");
      await s.storage.deleteAlarm();
    });

    for (const kind of ["event", "schedule"]) {
      await expect(sendFrom("owner", group, kind, "blocked", kind)).rejects.toThrow("agent_turn_denied");
    }
  });

  it("imports file attachments into r2://agent-files, supports readAgentBlob recovery, and enforces asset scope", async () => {
    await seedThreadInput("owner", 10000001, 1, "turn-owner");
    await seedThreadInput(group, 10000003, 1, "turn-group");
    await env.SANDBOX.getByName("owner").writeObject("r2://notes/spec.txt", new TextEncoder().encode("SPEC_CONTENT"));
    const runtime = sandboxRuntimeFixture();
    await runInDurableObject(env.SANDBOX.getByName("owner"), instance => {
      Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, { runtime: runtime.client, runtimeReady: runtime.ready, resetRuntime: runtime.reset });
    });

    const receipt = await sendFrom("owner", group, "with-file", "请查收附件", undefined, ["r2://notes/spec.txt"]);
    expect(receipt.status).toBe("accepted");
    expect(receipt.files).toHaveLength(1);
    expect(receipt.files[0]).toMatch(/^r2:\/\/agent-files\/[0-9a-f]{64}\/0-spec\.txt$/);
    expect(new TextDecoder().decode(await env.SANDBOX.getByName(group).readObject(receipt.files[0]!))).toBe("SPEC_CONTENT");

    // Non-matching scope asset cannot be imported
    const foreignRepo = new MediaRepository({ bucket: env.ASSETS, scope: "owner" });
    const foreignRef = await foreignRepo.put({ bytes: new Uint8Array([1, 2, 3]), name: "evil.txt", mime: "text/plain" });
    await expect((async () => await thread("owner").agentReceive({
      id: messageId(group, "0:bad-asset"),
      from: group,
      to: "owner",
      text: "bad",
      files: [foreignRef],
      targetGeneration: 0,
    }))()).rejects.toThrow("agent_asset_scope_denied");

    // readAgentBlob allows registered agent_files and rejects unregistered paths
    await runInDurableObject(env.THREAD.getByName(group), async (i, s) => {
      const peer = s.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM inbound WHERE kind='agent'").one();
      const host = i as unknown as { subagentHost: { readAgentBlob(row: unknown, path: string): Promise<{ bytes: Uint8Array }> } };
      const read = await host.subagentHost.readAgentBlob(peer, receipt.files[0]!);
      expect(new TextDecoder().decode(read.bytes)).toBe("SPEC_CONTENT");
      await expect(host.subagentHost.readAgentBlob(peer, "r2://unregistered.txt")).rejects.toThrow("agent_file_access_denied");
      await s.storage.deleteAlarm();
    });
  });

  it("protects child identity against narrow/agent hijacking, childSteer forgery, cross-principal follow-up, and stale generations", async () => {
    const { cid, address } = await createSubagentFixture("owner");
    await expect((async () => await thread("owner").agentChildNarrow(cid))()).rejects.toThrow("agent_child_identity_denied");
    expect((await sendFrom("owner", address, "ok-parent", "来自父会话的追问")).status).toBe("accepted");

    // Reject forged childSteer without valid parent/caller or combined with childModel
    await runInDurableObject(thread("owner"), async (i, s) => {
      const host = i as unknown as {
        subagentHost: { sendAgentMessage(args: { to: string; text?: string; childSteer?: true; childModel?: { provider: string; id: string } }, seed: string, row?: InboundRow, caller?: unknown): Promise<unknown> };
      };
      const row = s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE kind='message' LIMIT 1").one();
      await expect(host.subagentHost.sendAgentMessage({ to: group, text: "bad-peer-steer", childSteer: true }, "steer-1", row, { turn: "message", as: { userId: "10000001", nickname: "主", owner: true } })).rejects.toThrow("agent_invalid_message");
      await expect(host.subagentHost.sendAgentMessage({ to: address, text: "bad-combo", childSteer: true, childModel: { provider: "faux", id: "test" } }, "steer-2", row, { turn: "message", as: { userId: "10000001", nickname: "主", owner: true } })).rejects.toThrow("agent_invalid_message");
      await expect(host.subagentHost.sendAgentMessage({ to: address, text: "no-caller", childSteer: true }, "steer-3", row, undefined)).rejects.toThrow("agent_invalid_message");
      await s.storage.deleteAlarm();
    });
    await expect((async () => await thread("owner").agentReceive({ id: messageId(group, "0:forged-steer"), from: group, to: "owner", text: "hijack", files: [], childSteer: true, targetGeneration: 0 }))()).rejects.toThrow("agent_invalid_message");

    // Cross-principal follow-up isolation in group thread
    const { address: grpChildAddr } = await createSubagentFixture(group);
    await seedThreadInput(group, 10000004, 2, "turn-other-member");
    await runInDurableObject(thread(group), async (i, s) => {
      const host = i as unknown as {
        subagentHost: { sendAgentMessage(args: { to: string; text: string }, seed: string, row?: InboundRow): Promise<unknown> };
      };
      const otherRow = s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE user_id='10000004'").one();
      await expect(host.subagentHost.sendAgentMessage({ to: grpChildAddr, text: "cross-member-steer" }, "cross-1", otherRow)).rejects.toThrow("agent_child_identity_denied");
      await s.storage.deleteAlarm();
    });

    await runInDurableObject(thread("owner"), (_i, s) => {
      s.storage.sql.exec("UPDATE session_state SET generation=1 WHERE id=1");
    });
    await expect(sendFrom("owner", address, "stale-gen", "旧代次")).rejects.toThrow("agent_session_revoked");

    twoModels([{ text: "unused" }], []);
    expect(await thread("owner").agentGeneration()).toBe(1);
    await runInDurableObject(env.SUBAGENT.getByName(address), (_i, s) => s.storage.deleteAlarm());
    await runInDurableObject(env.SUBAGENT.getByName(grpChildAddr), (_i, s) => s.storage.deleteAlarm());
  });
});
