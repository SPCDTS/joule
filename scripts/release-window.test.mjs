import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batch, summarizeRuns } from './release-window.mjs';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
function setup({ active = false, candidate: initialCandidate } = {}) {
  const events = [];
  let candidate = initialCandidate;
  let running = active;
  const args = {
    sha: a,
    createdAt: 1000,
    now: () => 61_000,
    sleep: ms => events.push(ms),
    inspect: () => ({ latest: candidate, active: running }),
    contains: (tip, sha) => tip > sha,
    dispatch: () => {
      events.push('ci');
      candidate = b;
      running = true;
    },
  };
  return {
    args,
    events,
    set: ref => { candidate = ref; },
    setActive: value => { running = value; },
  };
}

test('空闲无在途主干发布时立即派发，后续已被覆盖的推送不重复派发', async () => {
  const { args, events } = setup({ active: false });
  const first = await batch(args);
  assert.match(first, /立即请求/);
  const second = await batch({ ...args, sha: b, createdAt: 230_000 });
  assert.equal(second, '已包含在此前候选中');
  await batch(args);
  assert.deepEqual(events, ['ci']);
});

test('存在在途主干发布时进入固定十分钟窗口，后续推送和重跑不会重复发布', async () => {
  const { args, events } = setup({ active: true });
  await batch(args);
  await batch({ ...args, sha: b, createdAt: 230_000 });
  await batch(args);
  assert.deepEqual(events, [540_000, 'ci']);
});

test('上一批派发后仍在进行时，下一批开启十分钟窗口且排队超过窗口后直接派发', async () => {
  const { args, events, set, setActive } = setup({ active: false });
  await batch(args);
  assert.deepEqual(events, ['ci']);
  await batch({ ...args, sha: c, createdAt: 100_000, now: () => 160_000 });
  assert.deepEqual(events, ['ci', 540_000, 'ci']);
  set(b);
  setActive(true);
  await batch({ ...args, sha: c, now: () => 702_000 });
  assert.deepEqual(events, ['ci', 540_000, 'ci', 'ci']);
});

test('在途发布窗口内紧急发布已覆盖目标时不重复派发，更新的提交仍可成批检查', async () => {
  const { args, events, set } = setup({ active: true });
  const skipped = await batch({ ...args, sleep: () => set(a) });
  assert.equal(skipped, '窗口内已经发起紧急发布');
  assert.deepEqual(events, []);
  await batch({ ...args, sha: b });
  assert.deepEqual(events, [540_000, 'ci']);
});

test('时间戳、状态或祖先查询异常时不派发，不回退到旧的成功版本', async () => {
  const { args, events, set } = setup({ active: false });
  await assert.rejects(batch({ ...args, createdAt: NaN }));
  await assert.rejects(batch({ ...args, inspect: () => { throw Error('RUNS'); } }), /RUNS/);
  await assert.rejects(batch({ ...args, inspect: () => ({ latest: a }) }));
  set(b);
  await assert.rejects(batch({ ...args, contains: () => { throw Error('API'); } }), /API/);
  assert.deepEqual(events, []);
});

test('窗口等待结束后重新读取运行状态异常时不盲目派发', async () => {
  const { args, events } = setup({ active: true });
  let calls = 0;
  await assert.rejects(batch({
    ...args,
    inspect: () => {
      calls += 1;
      if (calls === 1) return { latest: undefined, active: true };
      throw Error('AFTER_SLEEP');
    },
  }), /AFTER_SLEEP/);
  assert.deepEqual(events, [540_000]);
});

test('summarizeRuns 正确识别空闲、在途与历史在途运行并在载荷异常时拒绝', () => {
  assert.deepEqual(summarizeRuns({ workflow_runs: [] }), { latest: undefined, active: false });
  assert.deepEqual(
    summarizeRuns({ workflow_runs: [{ head_sha: a, status: 'completed', conclusion: 'success' }] }),
    { latest: a, active: false },
  );
  assert.deepEqual(
    summarizeRuns({ workflow_runs: [{ head_sha: b, status: 'queued' }, { head_sha: a, status: 'completed' }] }),
    { latest: b, active: true },
  );
  assert.deepEqual(
    summarizeRuns({
      workflow_runs: [
        { head_sha: b, status: 'completed', conclusion: 'cancelled' },
        { head_sha: a, status: 'in_progress' },
      ],
    }),
    { latest: b, active: true },
  );
  assert.throws(() => summarizeRuns(null));
  assert.throws(() => summarizeRuns({ workflow_runs: [{ head_sha: a }] }));
  assert.throws(() => summarizeRuns({ workflow_runs: [{ head_sha: 'short', status: 'completed' }] }));
});
