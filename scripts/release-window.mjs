import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const windowMs = 10 * 60_000;

// 只看已发起的候选，不按成功状态回退。CI 失败后须修复或在 main 重新运行 ci。
export async function batch({ sha, createdAt, latest, contains, dispatch, now = Date.now, sleep = delay }) {
  if (!Number.isFinite(createdAt) || !/^[a-f0-9]{40}$/.test(sha)) throw Error('缺少有效的推送信息');
  const covered = async () => {
    const ref = await latest();
    return ref && (ref === sha || await contains(ref, sha));
  };
  if (await covered()) return '已包含在此前候选中';
  const wait = createdAt + windowMs - now();
  if (wait > 0) {
    console.log('窗口结束时间', new Date(createdAt + windowMs).toISOString());
    await sleep(wait);
    if (await covered()) return '窗口内已经发起紧急发布';
  }
  await dispatch();
  return '已请求 ci 锁定当前 main 并执行完整检查';
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REF, GITHUB_EVENT_NAME } = process.env;
  if (GITHUB_REF !== 'refs/heads/main' || GITHUB_EVENT_NAME !== 'push') throw Error('仅限 main 推送');
  function api(path, ...args) {
    const response = execFileSync('gh', ['api', 'repos/' + GITHUB_REPOSITORY + '/' + path, ...args],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    return response.trim() ? JSON.parse(response) : null;
  }
  const ci = 'actions/workflows/ci.yml/';
  const result = await batch({
    sha: GITHUB_SHA,
    createdAt: Date.parse(api('actions/runs/' + GITHUB_RUN_ID).created_at),
    latest: () => api(ci + 'runs?event=workflow_dispatch&branch=main&per_page=1').workflow_runs[0]?.head_sha,
    contains: (tip, sha) => api('compare/' + sha + '...' + tip + '?per_page=1', '--jq', '.merge_base_commit.sha | @json') === sha,
    dispatch: () => api(ci + 'dispatches', '-f', 'ref=main'),
  });
  console.log(result);
}
