import assert from 'node:assert/strict';
import { test } from '@e2e-dev/web';
import { verifyLayerfs } from '../staging-smoke.mjs';
import { admin, requireModel, waitForDeploymentReady } from '../support.ts';
import { commit, origin } from '../target.mjs';

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: true });
});

test('子任务写入 LayerFS 并回报，重启后由新子任务读回', async () => {
  test.setTimeout(300_000);
  await requireModel();
  await verifyLayerfs(admin);
  assert.equal((await admin<{ commit: string }>('/admin/health')).commit, commit, '验收期间版本已变化');
});

test('外部 Agent 经 /mcp/peer 双向交互与令牌吊销', async () => {
  test.setTimeout(180_000);
  await requireModel();
  const peerId = `e2e-${Date.now().toString(36)}`;
  const nonce = `PEER-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const created = await admin<{ peer: { id: string; revision: string }; token: string }>('/admin/agent-peers', 'POST', {
    id: peerId,
    name: 'Staging E2E Peer',
    domain: 'autonomous',
  });
  assert.ok(created.token.startsWith('jp_'));
  let activeToken = created.token;
  const mcpCall = async (token: string, id: number, method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${origin}/mcp/peer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(35_000),
    });
    return res;
  };
  const waitTurn = async (token: string, initial: { ok: boolean; turnId?: string; status?: string; replies?: string[] }) => {
    assert.equal(initial.ok, true);
    let cur = initial;
    for (let i = 0; i < 6 && (cur.status === 'queued' || cur.status === 'working'); i++) {
      const pollRes = await mcpCall(token, 100 + i, 'tools/call', {
        name: 'poll_joule',
        arguments: { turn_id: cur.turnId, wait_seconds: 15 },
      });
      assert.equal(pollRes.status, 200);
      const pollJson = await pollRes.json() as { result: { content: Array<{ text: string }> } };
      cur = JSON.parse(pollJson.result.content[0]!.text) as typeof cur;
    }
    return cur;
  };
  try {
    const initRes = await mcpCall(created.token, 0, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'joule-staging-e2e', version: '1.0.0' },
    });
    assert.equal(initRes.status, 200);
    const listRes = await mcpCall(created.token, 1, 'tools/list');
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(listJson.result.tools.map(t => t.name), ['ask_joule', 'poll_joule']);

    const ask1Res = await mcpCall(created.token, 2, 'tools/call', {
      name: 'ask_joule',
      arguments: {
        message: `这是 staging 双向 MCP 验收测试。请记住暗号 ${nonce}，并调用 sendIM(final:true) 简短确认收到 ${nonce}。`,
        wait_seconds: 15,
      },
    });
    assert.equal(ask1Res.status, 200);
    const ask1Json = await ask1Res.json() as { result: { content: Array<{ text: string }> } };
    const turn1 = await waitTurn(created.token, JSON.parse(ask1Json.result.content[0]!.text) as { ok: boolean; turnId?: string; status?: string; replies?: string[] });
    assert.equal(turn1.status, 'completed');
    assert.ok((turn1.replies ?? []).join('\n').includes(nonce), `首轮回复未包含暗号: ${JSON.stringify(turn1.replies)}`);

    const ask2Res = await mcpCall(created.token, 3, 'tools/call', {
      name: 'ask_joule',
      arguments: {
        message: '我上一条给你的暗号是什么？请直接调用 sendIM(final:true) 回复该暗号。',
        wait_seconds: 15,
      },
    });
    assert.equal(ask2Res.status, 200);
    const ask2Json = await ask2Res.json() as { result: { content: Array<{ text: string }> } };
    const turn2 = await waitTurn(created.token, JSON.parse(ask2Json.result.content[0]!.text) as { ok: boolean; turnId?: string; status?: string; replies?: string[] });
    assert.equal(turn2.status, 'completed');
    assert.ok((turn2.replies ?? []).join('\n').includes(nonce), `次轮回复未记住暗号: ${JSON.stringify(turn2.replies)}`);

    const rotated = await admin<{ peer: { revision: string }; token: string }>(`/admin/agent-peers/${encodeURIComponent(peerId)}`, 'PATCH', {
      expectedRevision: created.peer.revision,
      rotateToken: true,
    });
    activeToken = rotated.token;
    assert.equal((await mcpCall(created.token, 4, 'tools/list')).status, 401);
    assert.equal((await mcpCall(rotated.token, 5, 'tools/list')).status, 200);
  } finally {
    await admin(`/admin/agent-peers/${encodeURIComponent(peerId)}`, 'DELETE').catch(() => {});
  }
  assert.equal((await mcpCall(activeToken, 6, 'tools/list')).status, 401);
});
