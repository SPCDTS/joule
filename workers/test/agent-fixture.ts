import { env, runInDurableObject } from "cloudflare:test";
import { input } from "./helpers";

export const TEST_GROUP = "group:200000001";
export const FIXED_CHILD_ID = "11111111-1111-4111-8111-111111111111";

export async function seedThreadInput(
  scope: string,
  user = 10000001,
  n = 1,
  turnId = "test-turn",
) {
  await runInDurableObject(env.THREAD.getByName(scope), async (instance, state) => {
    await (instance as any).queueInput(input(n, "local", user, scope === TEST_GROUP ? 200000001 : undefined));
    state.storage.sql.exec("UPDATE inbound SET turn_id=?,status='done'", turnId);
    await state.storage.deleteAlarm();
  });
}

export async function createSubagentFixture(
  parent = "owner",
  options: { cid?: string; coding?: boolean; endedAt?: number; withMission?: boolean } = {},
) {
  const cid = options.cid ?? crypto.randomUUID();
  const withMission = options.withMission ?? true;
  await seedThreadInput(parent, 10000001, 1);
  const identity = { turn: "message", as: { userId: "10000001", nickname: "", owner: true } };
  const origin = {
    generation: 0,
    target: parent === TEST_GROUP ? { kind: "group", groupId: "200000001" } : { kind: "private", userId: "10000001" },
    selfId: "99999999",
    scopeName: "",
    capabilities: { coding: options.coding ?? parent === "owner" },
  };
  const fullOrigin = await runInDurableObject(env.THREAD.getByName(parent), async (instance, state) => {
    if (!withMission) {
      state.storage.sql.exec(
        "INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline) VALUES(?,'test',?,'done',?,?,0,0)",
        cid,
        Date.now(),
        JSON.stringify(identity),
        JSON.stringify(origin),
      );
      return origin;
    }
    const lease = await (instance as any).missions.issue({
      sourceInputId: "fixture-mission:" + cid,
      scope: parent,
      actor: identity.as.userId,
      owner: identity.as.owner,
      generation: 0,
      replyChannel: "qq",
    });
    const nextOrigin = { ...origin, missionId: lease.id };
    state.storage.sql.exec(
      "INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline,mission_id) VALUES(?,'test',?,'done',?,?,0,0,?)",
      cid,
      Date.now(),
      JSON.stringify(identity),
      JSON.stringify(nextOrigin),
      lease.id,
    );
    return nextOrigin;
  });
  const address = "sub:" + parent + ":" + cid;
  await env.SUBAGENT.getByName(address).start({ parent, id: cid, task: "test", identity, model: { provider: "faux", id: "test" } } as any);
  await runInDurableObject(env.SUBAGENT.getByName(address), async (_instance, state) => {
    const meta = JSON.parse(state.storage.sql.exec<any>("SELECT value FROM meta WHERE key='subagent'").one().value);
    const nextMeta = { ...meta, status: "done", ...(options.endedAt !== undefined ? { endedAt: options.endedAt } : {}) };
    state.storage.sql.exec("UPDATE meta SET value=? WHERE key='subagent'", JSON.stringify(nextMeta));
    state.storage.sql.exec("DELETE FROM inbox");
    await state.storage.deleteAlarm();
  });
  return { cid, address, identity, origin: fullOrigin };
}
