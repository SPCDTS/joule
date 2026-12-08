import { abortAllDurableObjects, env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "@earendil-works/pi-durable";
import {
  TEST_GROUP,
  createSubagentFixture,
  input,
  seedThreadInput,
  thread,
  twoModels,
} from "./helpers";
import {
  allowed,
  assertNoCredentials,
  messageId,
  redactReport,
  sessionId,
} from "../src/communication/service";
import type { InboundRow } from "../src/thread/model";

const group = TEST_GROUP;

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function sendFrom(from: string, to: string, seedId = "msg", text = "hello", kind?: string) {
  return runInDurableObject(env.THREAD.getByName(from), async (i, s) => {
    const row = s.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM inbound WHERE kind='message' ORDER BY rowid DESC LIMIT 1").one();
    return (i as unknown as { subagentHost: { sendAgentMessage(args: unknown, seed: string, row: unknown): Promise<{ messageId: string; status: string; files: string[] }> } })
      .subagentHost.sendAgentMessage({ to, text }, seedId, { ...row, ...(kind ? { kind } : {}) });
  });
}

describe("communication service boundaries & credential redaction", () => {
  it("restricts session IDs and allowed() strictly to owner <-> active subagent", async () => {
    const { address } = await createSubagentFixture("owner");
    expect(sessionId("owner")).toBe("owner");
    expect(sessionId(address)).toBe(address);
    expect(() => sessionId(group)).toThrow("agent_invalid_session");
    expect(await allowed(env, "owner", address)).toBe(true);
    expect(await allowed(env, address, "owner")).toBe(true);
    await expect(allowed(env, group, "owner")).rejects.toThrow("agent_invalid_session");
    await runInDurableObject(env.SUBAGENT.getByName(address), (_i, s) => s.storage.deleteAlarm());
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

describe("owner-subagent authority & child identity protection", () => {
  it("denies cross-thread peer agentReceive and event/schedule sendAgentMessage", async () => {
    await seedThreadInput("owner", 10000001, 1, "turn-owner");
    await seedThreadInput(group, 10000003, 1, "turn-group");
    const { address } = await createSubagentFixture("owner");

    try {
      await thread("owner").agentReceive({
        id: messageId(group, "0:peer-1"),
        from: group,
        to: "owner",
        text: "跨会话来信",
        files: [],
        targetGeneration: 0,
      });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toContain("agent_invalid_session");
    }

    for (const kind of ["event", "schedule"]) {
      await expect(sendFrom("owner", address, kind, "blocked", kind)).rejects.toThrow("agent_turn_denied");
    }
    await runInDurableObject(env.SUBAGENT.getByName(address), (_i, s) => s.storage.deleteAlarm());
  });

  it("protects child identity against childSteer forgery and stale generations", async () => {
    const { address } = await createSubagentFixture("owner");
    expect((await sendFrom("owner", address, "ok-parent", "来自父会话的追问")).status).toBe("accepted");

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

    await runInDurableObject(thread("owner"), (_i, s) => {
      s.storage.sql.exec("UPDATE session_state SET generation=1 WHERE id=1");
    });
    await expect(sendFrom("owner", address, "stale-gen", "旧代次")).rejects.toThrow("agent_session_revoked");

    twoModels([{ text: "unused" }], []);
    expect(await thread("owner").agentGeneration()).toBe(1);
    await runInDurableObject(env.SUBAGENT.getByName(address), (_i, s) => s.storage.deleteAlarm());
  });
});
