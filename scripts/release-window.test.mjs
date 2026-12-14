import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batch } from './release-window.mjs';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
function setup() {
  const events = [];
  let candidate;
  const args = {
    sha: a, createdAt: 1000, now: () => 61_000,
    sleep: ms => events.push(ms),
    latest: () => candidate,
    contains: (tip, sha) => tip > sha,
    dispatch: () => { events.push('ci'); candidate = b; },
  };
  return { args, events, set: ref => { candidate = ref; } };
}

test('首个推送固定十分钟截止时间，后续推送和重跑不会重复发布', async () => {
  const { args, events } = setup();
  await batch(args);
  await batch({ ...args, sha: b, createdAt: 230_000 });
  await batch(args);
  assert.deepEqual(events, [540_000, 'ci']);
});

test('下一批不会被上一批吞掉，排队超过窗口后直接派发', async () => {
  const { args, events, set } = setup();
  set(b);
  await batch({ ...args, sha: c, now: () => 702_000 });
  assert.deepEqual(events, ['ci']);
});

test('窗口内紧急发布已覆盖目标时不重复派发，更新的提交仍可成批检查', async () => {
  const { args, events, set } = setup();
  await batch({ ...args, sleep: () => set(a) });
  assert.deepEqual(events, []);
  await batch({ ...args, sha: b });
  assert.deepEqual(events, [540_000, 'ci']);
});

test('时间戳或祖先查询异常时不派发，不回退到旧的成功版本', async () => {
  const { args, events, set } = setup();
  await assert.rejects(batch({ ...args, createdAt: NaN }));
  set(b);
  await assert.rejects(batch({ ...args, contains: () => { throw Error('API'); } }), /API/);
  assert.deepEqual(events, []);
});
