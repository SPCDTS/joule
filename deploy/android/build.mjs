// Run in an isolated checkout after npm --prefix runner ci. Emits only program files.
import { createRequire } from 'node:module';
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const require = createRequire(
    new URL('../../runner/package.json', import.meta.url),
  ),
  { build } = require('esbuild');
const src = fileURLToPath(new URL('../../runner/android/', import.meta.url)),
  out = resolve(process.argv[2]);
mkdirSync(out, { recursive: false, mode: 0o700 });
for (const entry of ['phone', 'vps'])
  await build({
    entryPoints: [join(src, entry + '.mjs')],
    outfile: join(out, entry + '.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: entry === 'phone' ? 'node22' : 'node24',
    banner: {
      js: "import {createRequire as __requireFrom} from 'node:module'; const require=__requireFrom(import.meta.url);",
    },
  });
copyFileSync(
  new URL('./preflight.png', import.meta.url),
  join(out, 'preflight.png'),
);
copyFileSync(join(src, 'review.json'), join(out, 'review.json'));
for (const dep of ['ws', 'jsqr', 'pngjs'])
  copyFileSync(
    require.resolve(dep + '/package.json').replace(/package\.json$/, 'LICENSE'),
    join(out, dep + '-LICENSE'),
  );
copyFileSync(
  join(src, '../node_modules/typebox/license'),
  join(out, 'typebox-LICENSE'),
);
writeFileSync(
  join(out, 'SHA256SUMS'),
  [
    'phone.mjs',
    'vps.mjs',
    'review.json',
    'preflight.png',
    'ws-LICENSE',
    'jsqr-LICENSE',
    'pngjs-LICENSE',
    'typebox-LICENSE',
  ]
    .map(
      (f) =>
        createHash('sha256')
          .update(readFileSync(join(out, f)))
          .digest('hex') +
        '  ' +
        f,
    )
    .join('\n') + '\n',
);
