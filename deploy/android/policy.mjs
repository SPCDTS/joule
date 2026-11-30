// Offline operator CLI, NOT an MCP tool. The directory must be controlled by the administrator.
import {
  readFileSync,
  writeFileSync,
  lstatSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  rmdirSync,
  openSync, closeSync, fsyncSync, fchmodSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
const fail = () => {
  throw Error('invalid input');
};
const canon = (x) =>
  Array.isArray(x)
    ? '[' + x.map(canon).join(',') + ']'
    : x && typeof x === 'object'
      ? '{' +
        Object.keys(x)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canon(x[k]))
          .join(',') +
        '}'
      : JSON.stringify(x);
try {
  const [mode, path, scope, space, name, seconds, count] =
    process.argv.slice(2);
  if (
    !['grant', 'revoke'].includes(mode) ||
    !path ||
    !/^[a-f0-9]{64}$/.test(scope) ||
    !/^android:[a-z0-9-]{1,48}$/.test(space) ||
    !/^android_[a-zA-Z0-9_]{1,110}$/.test(name)
  )
    fail();
  const dir = dirname(path),
    d = lstatSync(dir);
  if (!d.isDirectory() || d.uid !== process.getuid() || d.mode & 0o022) fail();
  const lock = join(dir, '.policy-lock');
  mkdirSync(lock, { mode: 0o700 });
  let tmp;
  try {
    const f = lstatSync(path);
    if (
      !f.isFile() ||
      f.uid !== process.getuid() ||
      f.mode & 0o022 ||
      f.size > 1048576
    )
      fail();
    const p = JSON.parse(readFileSync(path));
    if (!p || Array.isArray(p) || typeof p !== 'object') fail();
    if (mode === 'revoke') {
      if (p[scope]?.[space]) delete p[scope][space][name];
    } else {
      const review = JSON.parse(readFileSync(process.env.ANDROID_REVIEW));
      const tier = review[name]?.tier;
      if (!['read', 'interaction', 'sensitive'].includes(tier)) fail();
      const max = tier === 'read' ? 300 : 120,
        uses = Number(count),
        dur = Number(seconds);
      if (
        !Number.isInteger(uses) ||
        uses < 1 ||
        uses > (tier === 'read' ? 8 : 1) ||
        !Number.isInteger(dur) ||
        dur < 1 ||
        dur > max
      )
        fail();
      const data = readFileSync(0, 'utf8').trim();
      if (data.length > 65536 || (!data && tier !== 'read')) fail();
      const args = data ? JSON.parse(data) : undefined;
      if (
        args !== undefined &&
        (!args || typeof args !== 'object' || Array.isArray(args))
      )
        fail();
      const start = Date.now();
      ((p[scope] ??= {})[space] ??= {})[name] = {
        version: randomUUID(),
        start,
        end: start + dur * 1000,
        uses,
        ...(args
          ? { args: createHash('sha256').update(canon(args)).digest('hex') }
          : {}),
      };
    }
    tmp = join(dir, '.policy-' + randomUUID());
    const fd = openSync(tmp, 'wx', 0o640);
    try {
      writeFileSync(fd, JSON.stringify(p) + '\n');
      fchmodSync(fd, 0o640);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
    tmp = undefined;
    const dirfd = openSync(dir, 'r');
    try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
  } finally {
    if (tmp)
      try {
        unlinkSync(tmp);
      } catch {}
    rmdirSync(lock);
  }
} catch {
  console.error('Policy update failed or durability unconfirmed; inspect state, do not automatically retry');
  process.exitCode = 1;
}
