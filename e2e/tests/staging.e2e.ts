import assert from 'node:assert/strict';
import { test } from '@e2e-dev/web';
import { verifyLayerfs } from '../staging-smoke.mjs';
import { admin, requireModel, waitForDeploymentReady } from '../support.ts';
import { commit } from '../target.mjs';

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: true });
});

test('子任务写入 LayerFS 并回报，重启后由新子任务读回', async () => {
  test.setTimeout(300_000);
  await requireModel();
  await verifyLayerfs(admin);
  assert.equal((await admin<{ commit: string }>('/admin/health')).commit, commit, '验收期间版本已变化');
});
