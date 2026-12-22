import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const thread = '/admin/threads/owner';
const workspace = thread + '/workspace';
const resources = workspace + '/resources';

// 只回收本次新建的资源。保留默认工作区和已有实验数据。
export async function inSandbox(api, storage, run, wait = delay) {
  const label = 'release-' + randomUUID();
  const item = await api(resources, 'POST', { label, storage });
  assert.match(item.id, /^sbx:[a-f0-9-]{36,64}$/);
  assert.ok(item.label === label && item.storage === storage && item.isDefault === false);
  const cleanup = async () => {
    const deleteResource = async () => {
      const result = await api(resources + '/' + item.id, 'DELETE');
      assert.equal(result.deleted, true);
    };
    try {
      await deleteResource();
      return;
    } catch (error) {
      if (!/HTTP 409\b/.test(error?.message ?? '')) throw error;
      const children = await api(thread + '/subagents');
      const active = Array.isArray(children)
        ? children.filter(child =>
          child?.status === 'running'
          && typeof child?.id === 'string'
          && child.id.length > 0
          && (
            child?.sandboxId === item.id
            || child?.workspace?.sandboxId === item.id
            || child?.workspace?.parentSandboxId === item.id
          ))
        : [];
      if (!active.length) throw error;
      let firstCancelError;
      for (const child of active) {
        try {
          await api('/admin/subagents/' + encodeURIComponent(child.id) + '/cancel?thread=owner', 'POST');
        } catch (cancelError) {
          firstCancelError ??= cancelError;
        }
      }
      if (firstCancelError) throw firstCancelError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await deleteResource();
          return;
        } catch (retryError) {
          if (!/HTTP 409\b/.test(retryError?.message ?? '') || attempt === 2) throw retryError;
          await wait(500);
        }
      }
    }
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

const marker = /J([0-9a-f]{16})\b/;
const isFailure = o => ['error', 'failed', 'aborted', 'interrupted'].includes(o.status);

function failedTool(observations, actor, turns) {
  const tools = observations.filter(o => o.kind === 'tool' && o.actor === actor && isFailure(o) && (!turns || turns.has(o.turn)));
  const parents = new Set(tools.map(o => o.parentCall).filter(Boolean));
  const leaves = tools.filter(o => !parents.has(o.callId));
  const candidates = leaves.length ? leaves : tools;
  return candidates.find(o => o.label !== 'codemode') ?? candidates[0];
}

function errorCode(value) {
  if (typeof value !== 'string') return;
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)
    || /^(timeout|aborted|interrupted|cancelled|canceled|failed|error|denied|forbidden|unauthorized|unavailable|offline|conflict)$/.test(value)) return value;
}

async function toolDiagnostic(api, tool) {
  const label = typeof tool.label === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(tool.label) ? tool.label : 'unknown';
  let detail, result;
  if (typeof tool.id === 'string' && /^[0-9a-f-]{36}$/.test(tool.id)) {
    try { detail = await api('/admin/tools/' + tool.id); } catch {}
  }
  if (typeof detail?.structuredResult?.text === 'string') {
    try { result = JSON.parse(detail.structuredResult.text); } catch {}
  }
  const text = detail?.result?.text;
  const code = ['error', 'code', 'errorClass', 'reason'].map(key => errorCode(result?.[key])).find(Boolean)
    ?? errorCode(typeof text === 'string' && /^([a-z][a-z0-9_]*)(?:：|:|$)/.exec(text)?.[1])
    ?? errorCode(tool.cancellation?.status) ?? tool.status;
  return `工具=${label}，错误=${code}`;
}

async function failChild(api, observations, child, parentTurns) {
  const tool = failedTool(observations, child.id);
  if (tool) throw Error(`子任务工具执行失败（阶段=child_tool，${await toolDiagnostic(api, tool)}）`);
  if (parentTurns) {
    const parent = failedTool(observations, 'thread', parentTurns);
    if (parent) throw Error(`主回合工具执行失败（阶段=parent_tool，${await toolDiagnostic(api, parent)}）`);
  }
  const model = observations.find(o => o.kind === 'model' && o.actor === child.id && isFailure(o));
  if (model) throw Error(`子任务模型请求失败（阶段=child_model，错误=${model.status}）`);
  if (child.status !== 'done') throw Error(`子任务未成功完成（阶段=child_status，错误=${errorCode(child.status) ?? 'unknown'}）`);
  throw Error('子任务已回报但缺少 J<16 hex> 标记（阶段=reply_format）');
}

export async function delegate(api, id, command, wait = delay, options = {}) {
  async function request(path, ...args) {
    try {
      return await api(thread + path, ...args);
    } catch {
      if (args[0] === 'POST') throw Error('委派请求结果未知（阶段=delegate_turn）');
      throw Error('读取委派状态失败（阶段=delegate_turn）');
    }
  }
  const children = () => request('/subagents');
  const previous = new Set((await children()).map(child => child.id));
  const requestId = randomUUID();
  const start = Date.now() - 5000;
  const text = '这是 staging 发布验收。请只派一个新子任务 subagent(action="spawn", sandboxId="' + id
    + '", mcpTools=[])，要求它在绑定工作区的当前目录用 bash 原样执行下列命令，仅返回标准输出。'
    + '禁止联网或访问其他工作区。等待子任务完成后在当前网页原样回复其输出，不要自行执行。\n' + command;
  await request('/chat', 'POST', { requestId, text });
  const deadline = Date.now() + (options.timeoutMs ?? 100_000);
  while (Date.now() < deadline) {
    await wait(Math.min(2000, deadline - Date.now()));
    const chat = await request('/chat?after=' + start);
    const row = chat.messages.find(m => m.id === 'web:' + requestId);
    if (row?.status === 'failed') throw Error('委派回合执行失败（阶段=delegate_turn）');
    if (typeof row?.turnId !== 'string' || !/^(?:turn:[A-Za-z0-9:_-]{1,180}|request:[0-9a-f-]{36})$/.test(row.turnId)) continue;
    const { observations } = await request('/trace?turn=' + encodeURIComponent(row.turnId));
    const dispatchedIds = new Set(observations.filter(o => o.kind === 'tool' && o.actor === 'thread'
      && o.turn === row.turnId && typeof o.dispatchActor === 'string' && o.dispatchActor).map(o => o.dispatchActor));
    const web = chat.messages.filter(m => m.role === 'assistant' && m.source === 'web');
    if (!dispatchedIds.size) {
      if (chat.active || chat.queued || observations.some(o => o.status === 'running')) continue;
      const spawn = failedTool(observations, 'thread', new Set([row.turnId]));
      if (spawn) throw Error(`子任务派发失败（阶段=spawn_tool，${await toolDiagnostic(api, spawn)}）`);
      if (observations.some(o => o.kind === 'turn' && o.turn === row.turnId && o.status === 'done')
        && web.some(m => m.turnId === row.turnId && !marker.test(m.text))) {
        throw Error('委派回合未派发子任务且缺少 J<16 hex> 标记（阶段=reply_format）');
      }
      continue;
    }
    const child = (await children()).find(c => c.sandboxId === id && !previous.has(c.id) && dispatchedIds.has(c.id));
    if (!child || child.status === 'running') continue;
    if (child.status !== 'done') return failChild(api, observations, child);
    if (!child.lastReportAt) continue;
    const wakeTurns = new Set(observations.filter(o => o.actor === 'thread' && typeof o.dispatch === 'string'
      && o.dispatch.startsWith('subagent-report:' + child.id + ':')
      && !/^subagent-report:[^:]+:watch-/.test(o.dispatch) && o.turn).map(o => o.turn));
    if (!wakeTurns.size || chat.active || chat.queued
      || observations.some(o => wakeTurns.has(o.turn) && o.status === 'running')) continue;
    const replies = web.filter(m => wakeTurns.has(m.turnId));
    for (const reply of replies) {
      const match = marker.exec(reply.text);
      if (match) return match[1];
    }
    if (observations.some(o => o.kind === 'turn' && wakeTurns.has(o.turn) && o.status === 'failed')) {
      const tool = failedTool(observations, child.id);
      const diagnostic = tool ? '，' + await toolDiagnostic(api, tool) : '';
      throw Error(`子任务回报回合失败（阶段=report_turn${diagnostic}）`);
    }
    if (replies.length) return failChild(api, observations, child, new Set([row.turnId, ...wakeTurns]));
  }
  throw Error('未收到本次子任务的网页回报');
}

export async function verifyLayerfs(api, wait = delay, options = {}) {
  await inSandbox(api, 'layerfs', async id => {
    // 第一次只回传摘要，重启后必须读到原文。复述提示词或上轮输出无法通过。
    const digest = await delegate(api, id, `python3 -c 'import hashlib,os,pathlib; b=os.urandom(8); pathlib.Path("check.bin").write_bytes(b); print("J"+hashlib.sha256(b).hexdigest()[:16])'`, wait, options);
    const query = '?sandboxId=' + encodeURIComponent(id);
    const state = await api(workspace + query);
    assert.equal(state.storage, 'layerfs');
    assert.ok(state.layerfs?.configured && state.layerfs.bytes > 0, 'LayerFS 未落盘');
    await api(workspace + '/reset-runtime' + query, 'POST', {});
    assert.equal((await api(workspace + query)).container, 'stopped');
    const value = await delegate(api, id, `python3 -c 'import pathlib; print("J"+pathlib.Path("check.bin").read_bytes().hex())'`, wait, options);
    assert.equal(createHash('sha256').update(Buffer.from(value, 'hex')).digest('hex').slice(0, 16), digest);
  });
}
