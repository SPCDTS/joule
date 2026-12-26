import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const windowMs = 10 * 60_000;

export function summarizeRuns(payload) {
  if (!payload || !Array.isArray(payload.workflow_runs)) throw Error('缺少有效的 ci 运行记录');
  const runs = payload.workflow_runs;
  for (const run of runs) {
    if (!run || typeof run.status !== 'string' || !run.status) throw Error('ci 运行记录缺少有效状态');
  }
  const latest = runs[0]?.head_sha;
  if (runs.length > 0 && (typeof latest !== 'string' || !/^[a-f0-9]{40}$/.test(latest))) {
    throw Error('ci 运行记录缺少有效提交号');
  }
  return {
    latest,
    active: runs.some(run => run.status !== 'completed'),
  };
}

// 只看已发起的候选，不按成功状态回退。CI 失败后须修复或在 main 重新运行 ci。
export async function batch({ sha, createdAt, inspect, contains, dispatch, now = Date.now, sleep = delay }) {
  if (!Number.isFinite(createdAt) || !/^[a-f0-9]{40}$/.test(sha)) throw Error('缺少有效的推送信息');
  const isCovered = async ref => Boolean(ref && (ref === sha || await contains(ref, sha)));
  const readState = async () => {
    const state = await inspect();
    if (!state || typeof state.active !== 'boolean') throw Error('缺少有效的 ci 运行状态');
    return state;
  };
  const current = await readState();
  if (await isCovered(current.latest)) return '已包含在此前候选中';
  if (!current.active) {
    await dispatch();
    return '当前无在途主干发布，已立即请求 ci 锁定当前 main 并执行完整检查';
  }
  const wait = createdAt + windowMs - now();
  if (wait > 0) {
    console.log('检测到在途主干发布，窗口结束时间', new Date(createdAt + windowMs).toISOString());
    await sleep(wait);
    const refreshed = await readState();
    if (await isCovered(refreshed.latest)) return '窗口内已经发起紧急发布';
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
    inspect: () => summarizeRuns(api(ci + 'runs?event=workflow_dispatch&branch=main&per_page=10')),
    contains: (tip, sha) => api('compare/' + sha + '...' + tip + '?per_page=1', '--jq', '.merge_base_commit.sha | @json') === sha,
    dispatch: () => api(ci + 'dispatches', '-f', 'ref=main'),
  });
  console.log(result);
}
