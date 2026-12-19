import { assertAllowedE2ERequest, isAllowedReadOnlyRequest, resolveE2ETarget } from './env.mjs';

const target = resolveE2ETarget(process.env);

export const tier = target.tier;
export const origin = target.origin;
export const commit = target.commit;
export const adminToken = target.adminToken;
export const hasAdminToken = target.hasAdminToken;
export const readOnly = target.readOnly;
export const workers = target.workers;
export const tests = target.tests;
export { assertAllowedE2ERequest, isAllowedReadOnlyRequest };
