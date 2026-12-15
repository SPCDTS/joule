import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const thread = '/admin/threads/owner';
const workspace = thread + '/workspace';
const resources = workspace + '/resources';

// 只回收本次新建的资源。保留默认工作区和已有实验数据。
export async function inSandbox(api, storage, run) {
  const label = 'release-' + randomUUID();
  const item = await api(resources, 'POST', { label, storage });
  assert.match(item.id, /^sbx:[a-f0-9-]{36,64}$/);
  assert.ok(item.label === label && item.storage === storage && item.isDefault === false);
  const cleanup = async () => {
    const result = await api(resources + '/' + item.id, 'DELETE');
    assert.equal(result.deleted, true);
  };
  try {
    await run(item.id);
  } catch (primaryError) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([primaryError, cleanupError],
        `验收失败（${primaryError?.message ?? primaryError}），清理失败（${cleanupError?.message ?? cleanupError}）`, { cause: primaryError });
    }
    throw primaryError;
  }
  await cleanup();
}

async function delegate(api, id, command, wait) {
  const children = () => api(thread + '/subagents');
  const previous = new Set((await children()).map(child => child.id));
  const requestId = randomUUID();
  const start = Date.now() - 5000;
  const text = '这是 staging 发布验收。请只派一个新子任务 subagent(action="spawn", sandboxId="' + id
    + '", mcpTools=[])，要求它在绑定工作区的当前目录用 bash 原样执行下列命令，仅返回标准输出。'
    + '禁止联网或访问其他工作区。等待子任务完成后在当前网页原样回复其输出，不要自行执行。\n' + command;
  await api(thread + '/chat', 'POST', { requestId, text });
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    await wait(2000);
    const chat = await api(thread + '/chat?after=' + start);
    const row = chat.messages.find(m => m.id === 'web:' + requestId);
    if (row?.status === 'failed') throw Error('委派回合执行失败');
    if (row?.status !== 'done' || chat.active || chat.queued) continue;
    const child = (await children()).find(c => c.sandboxId === id && !previous.has(c.id));
    if (!child || child.status === 'running') continue;
    assert.equal(child.status, 'done', '子任务未成功完成');
    if (!child.lastReportAt) continue;
    const reply = chat.messages.find(m => m.role === 'assistant' && m.source === 'web'
      && m.at >= child.lastReportAt && /J[0-9a-f]{16}\b/.test(m.text));
    if (reply) return reply.text.match(/J([0-9a-f]{16})\b/)[1];
  }
  throw Error('未收到本次子任务的网页回报');
}

export async function verifyLayerfs(api, wait = delay) {
  await inSandbox(api, 'layerfs', async id => {
    // 第一次只回传摘要，重启后必须读到原文。复述提示词或上轮输出无法通过。
    const digest = await delegate(api, id, `python3 -c 'import hashlib,os,pathlib; b=os.urandom(8); pathlib.Path("check.bin").write_bytes(b); print("J"+hashlib.sha256(b).hexdigest()[:16])'`, wait);
    const query = '?sandboxId=' + encodeURIComponent(id);
    const state = await api(workspace + query);
    assert.equal(state.storage, 'layerfs');
    assert.ok(state.layerfs?.configured && state.layerfs.bytes > 0, 'LayerFS 未落盘');
    await api(workspace + '/reset-runtime' + query, 'POST', {});
    assert.equal((await api(workspace + query)).container, 'stopped');
    const value = await delegate(api, id, `python3 -c 'import pathlib; print("J"+pathlib.Path("check.bin").read_bytes().hex())'`, wait);
    assert.equal(createHash('sha256').update(Buffer.from(value, 'hex')).digest('hex').slice(0, 16), digest);
  });
}
