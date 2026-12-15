import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const stagingBuild = {
  LAYERFS_BUILDER: 'rust:1.85.1-bookworm',
  LAYERFS_BUILD_COMMIT: 'a6c6499591f57085d6ba4274e0d1d6b13ec7b4b8',
  LAYERFS_BUILD_DIRTY: 'false',
};

export async function layerfsDigest(directory) {
  const hash = createHash('sha256');
  for (const name of ['layerfs', 'layerfs-daemon', 'layerfs.commit']) {
    const path = join(directory, name);
    if (!(await lstat(path)).isFile()) throw Error('LayerFS 产物必须是普通文件');
    const data = await readFile(path);
    if (name === 'layerfs.commit') {
      if (data.toString() !== stagingBuild.LAYERFS_BUILD_COMMIT + '\n') throw Error('LayerFS 提交号不匹配');
    } else if (data.length < 64 || data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== 62) {
      throw Error('LayerFS 需要 Linux amd64 可执行文件');
    }
    hash.update(createHash('sha256').update(data).digest());
  }
  return hash.digest('hex');
}

export async function verifyLayerfs(directory, expected) {
  if (await layerfsDigest(directory) !== expected) throw Error('LayerFS 预构建摘要不匹配');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = '.scratch/staging-layerfs';
  const manifest = join(directory, 'digest');
  if (process.argv[2] === 'build') {
    execFileSync('docker', [
      'build', '--platform', 'linux/amd64', '--target', 'layerfs-export',
      ...Object.entries(stagingBuild).flatMap(([key, value]) => ['--build-arg', key + '=' + value]),
      '--output', 'type=local,dest=' + directory, '-f', 'workers/sandbox/Dockerfile.layerfs', 'workers/sandbox',
    ], { stdio: 'inherit' });
    await writeFile(manifest, await layerfsDigest(directory));
  } else if (process.argv[2] !== 'verify') {
    throw Error('请指定 build 或 verify');
  }
  const digest = await readFile(manifest, 'utf8');
  await verifyLayerfs(directory, digest);
  console.log('LayerFS', stagingBuild.LAYERFS_BUILD_COMMIT, 'SHA-256', digest);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'digest=' + digest + '\n');
}
