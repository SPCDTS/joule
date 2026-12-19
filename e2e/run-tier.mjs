import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [tier, ...extraArgs] = process.argv.slice(2);
const root = fileURLToPath(new URL('./', import.meta.url));
const bin = fileURLToPath(new URL('./node_modules/e2e/dist/cli/bin.js', import.meta.url));

const child = spawn(process.execPath, [bin, 'run', ...extraArgs], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, JOULE_E2E_ENV: tier },
});

process.exitCode = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', code => resolve(code ?? 1));
});
