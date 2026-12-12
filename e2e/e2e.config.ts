import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { origin } from './target.mjs';

export default {
  targets: [{ engine: web(), app: { url: origin } }],
  secrets: { adminToken: () => process.env.STAGING_ADMIN_TOKEN! },
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporters: ['list', 'junit', 'markdown'],
} satisfies E2EConfig;
