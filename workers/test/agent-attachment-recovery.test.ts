// 合并原 agent-attachment-recovery 与 agent-communication-* 中的附件导入、R2/SQL 恢复和子工作区权限回归用例。
import { env, reset, runInDurableObject, evictDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { SandboxDO } from "../src/sandbox/do";
import { MediaRepository, scopePrefix } from "../src/media/repository";
import { fingerprint, messageId } from "../src/communication/model";
import { incomingText } from "../src/communication/service";
import { runtime } from "./sandbox-runtime-fixture";
import { scriptedModel } from "./events-helpers";
import { input } from "./helpers";

afterEach(async () => { await reset(); vi.restoreAllMocks(); });
const group = "group:200000001";
const FIXED_CID = "11111111-1111-4111-8111-111111111111";

async function seed(scope: string, user = 10000001, n = user) {
  await runInDurableObject(env.THREAD.getByName(scope), async (i, s) => {
    await (i as any).queueInput(input(n, "local", user, scope === group ? 200000001 : undefined));
    s.storage.sql.exec("UPDATE inbound SET status='done',turn_id='local-turn'");
    await s.storage.deleteAlarm();
  });
}

async function child(parent = "owner", options: { cid?: string; coding?: boolean; endedAt?: number } = {}) {
  const cid = options.cid ?? crypto.randomUUID();
  await seed(parent, 10000001, 1);
  const identity = { turn: "message", as: { userId: "10000001", nickname: "", owner: true } };
  const origin = {
    generation: 0,
    target: parent === group ? { kind: "group", groupId: "200000001" } : { kind: "private", userId: "10000001" },
    selfId: "99999999",
    scopeName: "",
    capabilities: { coding: options.coding ?? parent === "owner" },
  };
  await runInDurableObject(env.THREAD.getByName(parent), async (i, s) => {
    const lease = await (i as any).missions.issue({
      sourceInputId: "fixture-mission:" + cid,
      scope: parent,
      actor: identity.as.userId,
      owner: identity.as.owner,
      generation: 0,
      replyChannel: "qq",
    });
    const fullOrigin = { ...origin, missionId: lease.id };
    s.storage.sql.exec(
      "INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline,mission_id) VALUES(?,'test',?,'done',?,?,0,0,?)",
      cid, Date.now(), JSON.stringify(identity), JSON.stringify(fullOrigin), lease.id,
    );
  });
  const address = "sub:" + parent + ":" + cid;
  await env.SUBAGENT.getByName(address).start({ parent, id: cid, task: "test", identity, model: { provider: "faux", id: "test" } } as any);
  await runInDurableObject(env.SUBAGENT.getByName(address), async (_i, s) => {
    const meta = JSON.parse(s.storage.sql.exec<any>("SELECT value FROM meta WHERE key='subagent'").one().value);
    const nextMeta = { ...meta, status: "done", ...(options.endedAt !== undefined ? { endedAt: options.endedAt } : {}) };
    s.storage.sql.exec("UPDATE meta SET value=? WHERE key='subagent'", JSON.stringify(nextMeta));
    s.storage.sql.exec("DELETE FROM inbox");
    await s.storage.deleteAlarm();
  });
  return { cid, address };
}

async function fileFixture(target: "group" | "child") {
  const to = target === "child" ? (await child("owner", { cid: FIXED_CID })).address : group;
  if (target === "group") { await seed("owner", 10000001, 1); await seed(group, 10000003, 1); }
  const files = await Promise.all(["one", "two"].map(name =>
    new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).put({ bytes: new TextEncoder().encode(name), name: name + ".txt", mime: "text/plain" })));
  const message = { id: messageId("owner", "independent-" + target), from: "owner", to, text: "files", files };
  await runInDurableObject(env.THREAD.getByName("owner"), (_i, s) => s.storage.put("agent-sent:" + message.id, { inputHash: "fixture", message, generation: 0 }));
  const recipient = target === "child" ? env.SUBAGENT.getByName(to) : env.THREAD.getByName(to);
  const sandbox = env.SANDBOX.getByName(to);
  const paths = files.map((f, n) => "r2://agent-files/" + message.id.slice(6) + "/" + n + "-" + f.name);
  return { message, recipient, sandbox, paths };
}

async function receiveError(recipient: any, message: any) {
  return runInDurableObject(recipient, async instance => {
    const i = instance as any;
    try { await i.agentReceive(message); return "accepted"; } catch (e) { return (e as Error).message; }
  });
}

it("owner Agent reads and forwards received files through real tools without coding_exec or access to other owner files", async () => {
  await seed("owner", 10000001); await seed(group, 10000003);
  await env.SANDBOX.getByName(group).writeObject("r2://out/note.txt", new TextEncoder().encode("peer-visible\nsecond"));
  await env.SANDBOX.getByName("owner").writeObject("r2://private.txt", new TextEncoder().encode("OWNER-PRIVATE-SENTINEL"));
  const path = "r2://agent-files/" + messageId(group, "0:owner-file").slice(6) + "/0-note.txt";
  const seen = scriptedModel([{ name: "codemode", args: { code: [
    'text(await tools.read({path:' + JSON.stringify(path) + ',limit:1}));',
    'try{text(await tools.read({path:"/scratch/private.txt"}));}catch(e){text("read-denied:"+String(e));}',
    'try{text(await tools.read({path:"r2://private.txt"}));}catch(e){text("r2-read-denied:"+String(e));}',
    'try{text(await tools.r2_read({key:"private.txt"}));}catch(e){text("r2-denied:"+String(e));}',
    'try{text(await tools.bash({command:"echo forbidden"}));}catch(e){text("bash-denied:"+String(e));}',
    'try{text(await tools.write({path:"/scratch/private.txt",content:"forbidden"}));}catch(e){text("write-denied:"+String(e));}',
  ].join("\n") } }]);
  const run = vi.spyOn(SandboxDO.prototype, "run"), readObject = vi.spyOn(SandboxDO.prototype, "readObject");
  await runInDurableObject(env.THREAD.getByName(group), async (i, s) => {
    const row = s.storage.sql.exec<{ received_at: number }>("SELECT * FROM inbound WHERE kind='message'").one();
    const args = { to: "owner", text: "file", files: ["r2://out/note.txt"] };
    const ticket = await (i as any).reserveAgentMessage(args, "owner-file", Math.min(row.received_at, Date.now()));
    expect((await (i as any).sendAgentMessage(args, "owner-file", ticket, row)).status).toBe("accepted");
  });
  await vi.waitFor(() => expect(seen.outputs.join("\n")).toContain("peer-visible"), { timeout: 10000 });
  await vi.waitFor(async () => {
    await runInDurableObject(env.THREAD.getByName("owner"), async (i, s) => {
      const row = s.storage.sql.exec<any>("SELECT * FROM inbound WHERE kind='agent'").one();
      expect(row.status).toBe("done");
      expect(await (i as any).codingPrincipalForInput(row)).toBeUndefined();
    });
  }, { timeout: 10000 });
  expect(seen.outputs.join("\n")).not.toContain("OWNER-PRIVATE-SENTINEL");
  expect(run).not.toHaveBeenCalled();
  expect(readObject).toHaveBeenCalledTimes(2);
  expect(readObject).toHaveBeenNthCalledWith(2, path);
  expect(readObject).not.toHaveBeenCalledWith("r2://private.txt");
  expect(readObject).not.toHaveBeenCalledWith("private.txt");
  await runInDurableObject(env.THREAD.getByName("owner"), async (i, s) => {
    const row = s.storage.sql.exec("SELECT * FROM inbound WHERE kind='agent'").one();
    const forwardArgs = { to: group, text: "return copy", files: [path] };
    const forwardTicket = await (i as any).reserveAgentMessage(forwardArgs, "forward-file", Date.now());
    expect((await (i as any).sendAgentMessage(forwardArgs, "forward-file", forwardTicket, row)).status).toBe("accepted");
    const privateArgs = { to: group, text: "denied", files: ["r2://private.txt"] };
    const privateTicket = await (i as any).reserveAgentMessage(privateArgs, "private-file", Date.now());
    await expect((i as any).sendAgentMessage(privateArgs, "private-file", privateTicket, row)).rejects.toThrow("agent_file_access_denied");
  });
  await runInDurableObject(env.THREAD.getByName(group), async (i, s) => {
    const row = s.storage.sql.exec("SELECT * FROM inbound WHERE kind='agent' ORDER BY rowid DESC LIMIT 1").one();
    const groupArgs = { to: "owner", text: "not received", files: ["r2://out/note.txt"] };
    const groupTicket = await (i as any).reserveAgentMessage(groupArgs, "group-agent-file", Date.now());
    await expect((i as any).sendAgentMessage(groupArgs, "group-agent-file", groupTicket, row)).rejects.toThrow("agent_file_access_denied");
    const received = JSON.parse((row as any).agent_files);
    const recvArgs = { to: "owner", text: "received file", files: received };
    const recvTicket = await (i as any).reserveAgentMessage(recvArgs, "group-received-file", Date.now());
    expect((await (i as any).sendAgentMessage(recvArgs, "group-received-file", recvTicket, row)).status).toBe("accepted");
  });
  expect(new TextDecoder().decode(await env.SANDBOX.getByName("owner").readObject("r2://private.txt"))).toBe("OWNER-PRIVATE-SENTINEL");
});

it("owner receives a valid group attachment and reads only that attachment without a sandbox task", async () => {
  await seed("owner", 10000001, 1); await seed(group, 10000003, 1);
  const file = await new MediaRepository({ bucket: env.ASSETS, scope: group }).put({ bytes: new TextEncoder().encode("public attachment"), name: "public.txt", mime: "text/plain" });
  const message = { id: messageId(group, "owner-file"), from: group, to: "owner", text: "file", files: [file] };
  await runInDurableObject(env.THREAD.getByName(group), (_i, s) => s.storage.put("agent-sent:" + message.id, { inputHash: "fixture", message, generation: 0 }));
  expect(await receiveError(env.THREAD.getByName("owner"), message)).toBe("accepted");
  await runInDurableObject(env.THREAD.getByName("owner"), async (instance, s) => {
    const i = instance as any;
    const row = s.storage.sql.exec<any>("SELECT * FROM inbound WHERE message_id=?", message.id).one();
    expect(await i.codingPrincipalForInput(row)).toBeUndefined();
    expect(new TextDecoder().decode((await i.readAgentBlob(row, JSON.parse(row.agent_files)[0])).bytes)).toBe("public attachment");
    await expect(i.readAgentBlob(row, "r2://private.txt")).rejects.toThrow("agent_file_access_denied");
    await s.storage.deleteAlarm();
  });
});

it("a child without coding_exec can receive, read and return only its registered attachments", async () => {
  const { cid, address } = await child(group);
  await env.SANDBOX.getByName(group).writeObject("r2://source.txt", new TextEncoder().encode("child-visible"));
  const receipt = await runInDurableObject(env.THREAD.getByName(group), async (i, s) => {
    const row = s.storage.sql.exec<{ received_at: number }>("SELECT * FROM inbound WHERE kind='message'").one();
    const args = { to: address, text: "file", files: ["r2://source.txt"] };
    const ticket = await (i as any).reserveAgentMessage(args, "child-file", row.received_at);
    return (i as any).sendAgentMessage(args, "child-file", ticket, row);
  });
  const parent = env.THREAD.getByName(group);
  expect((await parent.validateSubagentAccess(cid))?.capabilities.coding).toBe(false);
  await runInDurableObject(parent, async i => {
    expect(JSON.stringify(await i.subagentCoding(cid, { kind: "read", operationId: "read-attachment", path: receipt.files[0] }))).toContain("child-visible");
    expect((await i.subagentCoding(cid, { kind: "exec", operationId: "no-exec", command: "echo forbidden", timeoutMs: 1000 })).isError).toBe(true);
    expect((await i.subagentCoding(cid, { kind: "read", operationId: "private-read", path: "r2://private.txt" })).isError).toBe(true);
  });
  await runInDurableObject(env.SUBAGENT.getByName(address), async (i, s) => {
    const row = s.storage.sql.exec<{ received_at: number }>("SELECT received_at FROM inbox WHERE request_id=?", receipt.messageId).one();
    const args = { to: group, text: "return", files: receipt.files };
    const ticket = await (i as any).reserveAgentMessage(args, "child-return", row.received_at);
    expect((await (i as any).sendAgentMessage(args, "child-return", undefined, ticket)).status).toBe("accepted");
    await s.storage.deleteAlarm();
  });
});

it.each(["second-file", "inbound-sql"])("real importFiles -> ObjectFiles survives %s failure without booting container and accepts retry", async failure => {
  await seed("owner", 10000001, 1); await seed(group, 10000003, 1);
  const files = await Promise.all(["one", "two"].map(name =>
    new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).put({ bytes: new TextEncoder().encode(name), name: name + ".txt", mime: "text/plain" })));
  const message = { id: messageId("owner", "0:retry"), from: "owner", to: group, text: "files", files };
  await runInDurableObject(env.THREAD.getByName("owner"), (_i, s) => s.storage.put("agent-sent:" + message.id, { inputHash: "fixture", message, generation: 0 }));
  const sandbox = env.SANDBOX.getByName(group);
  const runSpy = vi.spyOn(SandboxDO.prototype, "run");
  if (failure === "second-file") await env.ASSETS.delete(await scopePrefix("owner") + "/assets/" + files[1]!.id);
  if (failure === "inbound-sql") await runInDurableObject(env.THREAD.getByName(group), (_i, s) => {
    s.storage.sql.exec("CREATE TRIGGER fail_agent_insert BEFORE INSERT ON inbound WHEN NEW.kind='agent' BEGIN SELECT RAISE(ABORT,'synthetic_sql_failure'); END");
  });
  const error = await receiveError(env.THREAD.getByName(group), message);
  expect(error).toContain(failure === "second-file" ? "asset_not_found" : "synthetic_sql_failure");
  const path = "r2://agent-files/" + message.id.slice(6) + "/0-one.txt";
  expect(new TextDecoder().decode(await sandbox.readObject(path))).toBe("one");
  expect(runSpy).not.toHaveBeenCalled();
  if (failure === "inbound-sql") await runInDurableObject(env.THREAD.getByName(group), (_i, s) => { s.storage.sql.exec("DROP TRIGGER fail_agent_insert"); });
  if (failure === "second-file") await new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).put({ bytes: new TextEncoder().encode("two"), name: "two.txt", mime: "text/plain" });
  await evictDurableObject(sandbox);
  const receipt = await env.THREAD.getByName(group).agentReceive(message);
  expect(receipt.status).toBe("accepted");
  expect(receipt.files).toEqual([path, "r2://agent-files/" + message.id.slice(6) + "/1-two.txt"]);
  expect(new TextDecoder().decode(await sandbox.readObject(receipt.files[1]!))).toBe("two");
  await sandbox.deleteObject(path);
  expect((await env.THREAD.getByName(group).agentReceive(message)).status).toBe("duplicate");
  await runInDurableObject(sandbox, async i => { await expect(i.readObject(path)).rejects.toThrow("not_found"); });
  expect((await env.ASSETS.list({ prefix: await scopePrefix(group) + "/assets/" })).objects).toEqual([]);
  await runInDurableObject(env.THREAD.getByName(group), async (_i, s) => {
    expect(s.storage.sql.exec("SELECT * FROM inbound WHERE message_id=?", message.id).toArray()).toHaveLength(1);
    await s.storage.deleteAlarm();
  });
});

it.each(["edited", "deleted"])("duplicate child delivery preserves %s copies and returns the stored receipt", async copy => {
  const { address } = await child("owner", { cid: FIXED_CID, coding: true, endedAt: Date.now() });
  const bytes = new TextEncoder().encode("original");
  const ref = await new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).put({ bytes, name: "review.txt", mime: "text/plain" });
  const message = { id: messageId("owner", "0:review-duplicate"), from: "owner", to: address, text: "file", files: [ref] };
  const path = "r2://agent-files/" + message.id.slice(6) + "/0-review.txt";
  await runInDurableObject(env.THREAD.getByName("owner"), async (_i, s) => {
    await s.storage.put("agent-sent:" + message.id, { inputHash: "fixture", message, generation: 0 });
  });
  await runInDurableObject(env.SUBAGENT.getByName(address), async (_i, s) => {
    s.storage.sql.exec("INSERT INTO inbox(request_id,text,received_at,status,agent_hash,agent_files) VALUES(?,?,?,'reported',?,?)", message.id, incomingText(message, [path]), Date.now(), fingerprint(message), JSON.stringify([path]));
  });
  const sandbox = env.SANDBOX.getByName(address);
  if (copy === "edited") await sandbox.writeObject(path, new TextEncoder().encode("receiver edited"));
  const receipts = await runInDurableObject(env.SUBAGENT.getByName(address), async i => Promise.all([i.agentReceive(message), i.agentReceive(message)]));
  expect(receipts).toEqual([0, 1].map(() => ({ messageId: message.id, status: "duplicate", files: [path] })));
  if (copy === "edited") expect(new TextDecoder().decode(await sandbox.readObject(path))).toBe("receiver edited");
  else await runInDurableObject(sandbox, async i => { await expect(i.readObject(path)).rejects.toThrow("not_found"); });
  const conflict = { ...message, text: "different" };
  await runInDurableObject(env.THREAD.getByName("owner"), async (_i, s) => {
    await s.storage.put("agent-sent:" + message.id, { inputHash: "fixture", message: conflict, generation: 0 });
  });
  await runInDurableObject(env.SUBAGENT.getByName(address), async (i, s) => {
    await expect(i.agentReceive(conflict)).rejects.toThrow("agent_message_conflict");
    await s.storage.deleteAlarm();
  });
});

it.each(["group", "child"] as const)("%s recovers a real second attachment R2 failure across SandboxDO reconstruction", async target => {
  const f = await fileFixture(target);
  const writeObj = vi.spyOn(SandboxDO.prototype, "writeObject");
  writeObj.mockResolvedValueOnce({ bytes: 3 }).mockRejectedValueOnce(new Error("synthetic_r2_outage"));
  expect(await receiveError(f.recipient, f.message)).toBe("synthetic_r2_outage");
  writeObj.mockRestore();
  expect((await f.recipient.agentReceive(f.message)).status).toBe("accepted");
  expect(new TextDecoder().decode(await f.sandbox.readObject(f.paths[0]!))).toBe("one");
  expect(new TextDecoder().decode(await f.sandbox.readObject(f.paths[1]!))).toBe("two");
  expect((await f.recipient.agentReceive(f.message)).status).toBe("duplicate");
  await runInDurableObject(f.recipient, (_i, s) => s.storage.deleteAlarm());
});

it("unknown container command remains unknown across real SandboxDO reconstruction and is not replayed", async () => {
  await runInDurableObject(env.SANDBOX.getByName("review-unknown"), async (instance, s) => {
    const i = instance as any, host = runtime();
    host.fail();
    Object.assign(i.workspace.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
    const command = { operationId: "lost-command", operation: { kind: "exec" as const, command: "unknown" } };
    expect((await i.run(command)).status).toBe("unknown");
    const rebuilt = new SandboxDO(s, env);
    Object.assign((rebuilt as any).workspace.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
    expect((await rebuilt.run(command)).status).toBe("unknown");
    expect(host.executions()).toBe(1);
  });
});
