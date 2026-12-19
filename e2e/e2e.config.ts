import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { adminToken, origin, tests, workers } from './target.mjs';

export default {
  targets: [{ engine: web(), app: { url: origin } }],
  tests,
  secrets: {
    adminToken: () => {
      if (!adminToken) throw new Error('缺少当前环境的管理口令');
      return adminToken;
    },
  },
  workers,
  retries: 0,
  timeout: 120_000,
  trace: 'retain-on-failure',
  reporters: ['list', 'junit', 'markdown'],
} satisfies E2EConfig;
