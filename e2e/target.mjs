import profile from '../workers/deployments/staging.json' with { type: 'json' };

// 线上入口固定在版本库中。本地运行器只可传入它刚启动的回环端口。
export const origin = process.env.JOULE_E2E_LOCAL_ORIGIN || profile.vars.PUBLIC_ORIGIN;
if (process.env.JOULE_E2E_LOCAL_ORIGIN && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) {
  throw Error('本地测试只接受 127.0.0.1 端口');
}
export const commit = process.env.JOULE_E2E_COMMIT;
if (!/^[a-f0-9]{40}$/.test(commit ?? '')) throw Error('请指定要验证的完整提交号 JOULE_E2E_COMMIT');
if (!process.env.STAGING_ADMIN_TOKEN) throw Error('缺少测试环境管理口令 STAGING_ADMIN_TOKEN');
