import { describe, expect, it } from "vitest";
import { canWriteMemory, canWriteRuleMemory, type MemoryBinding } from "../src/memory/tools";

const member: MemoryBinding = {
  ns: "group:200000001", owner: false, userId: "10000003", turnId: "turn:synthetic",
  scope: "group:200000001", messageId: "1", origin: "message",
};

describe("memory write authorization", () => {
  it("allows verified members to write their thread while isolating private and owner namespaces", () => {
    expect(canWriteMemory(member)).toBe(true);
    expect(canWriteMemory({ ...member, owner: true })).toBe(true);
    expect(canWriteMemory({ ...member, ns: "private:10000003", scope: "private:10000003" })).toBe(true);
    expect(canWriteMemory({ ...member, ns: "private:10000004", scope: "private:10000004" })).toBe(false);
    expect(canWriteMemory({ ...member, scope: "group:200000002" })).toBe(false);
    expect(canWriteMemory({ ...member, ns: "owner" })).toBe(false);
    expect(canWriteMemory({ ...member, ns: "owner", owner: true, scope: "private:10000003" })).toBe(true);
  });

  it("allows task-memory writes on subagent continuations and schedules while keeping events and agents read-only", () => {
    expect(canWriteMemory({ ...member, owner: true, origin: "subagent" })).toBe(true);
    expect(canWriteMemory({ ...member, origin: "subagent" })).toBe(true);
    expect(canWriteMemory({ ...member, ns: "owner", scope: "private:admin:web", userId: "admin:web", owner: true, origin: "subagent" })).toBe(true);
    for (const origin of ["event", "agent"] as const) {
      expect(canWriteMemory({ ...member, owner: true, origin })).toBe(false);
    }
    expect(canWriteMemory(JSON.parse(JSON.stringify({ ...member, origin: undefined })))).toBe(false);
    expect(canWriteMemory({ ...member, origin: "schedule" })).toBe(true);
  });

  it("accepts trusted web administration only in its bound scope", () => {
    expect(canWriteMemory({ ...member, origin: "web", userId: "admin:web" })).toBe(true);
    expect(canWriteMemory({ ...member, origin: "web", ns: "private:10000004", scope: "private:10000004", userId: "admin:web" })).toBe(true);
    expect(canWriteMemory({ ...member, origin: "web", scope: "group:200000002" })).toBe(false);
  });

  it("restricts rule memory writes to direct human owner turns", () => {
    expect(canWriteRuleMemory({ ...member, owner: true })).toBe(true);
    expect(canWriteRuleMemory({ ...member, owner: true, ns: "owner", scope: `private:${member.userId}` })).toBe(true);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "web", userId: "admin:web" })).toBe(true);
    expect(canWriteRuleMemory(member)).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "subagent" })).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "schedule" })).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "event" })).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: true, origin: "agent" })).toBe(false);
    expect(canWriteRuleMemory({ ...member, owner: false, origin: "web", userId: "admin:web" })).toBe(false);
  });
});
