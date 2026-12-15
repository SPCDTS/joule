const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8] as const;
const CHUNK_LEN = 1024;
const BLOCK_LEN = 64;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const TEXT_ENCODER = new TextEncoder();

export const LAYERFS_BRANCH_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;
export const LAYERFS_STACK_ID_RE = /^31[0-9a-f]{32}$/i;
export const LAYERFS_BRANCH_ID_RE = /^11[0-9a-f]{32}$/i;
export const LAYERFS_INODE_SCOPE_RE = /^[0-9a-f]{64}$/i;
export const LAYERFS_NODE_ID_RE = /^(?:12|32)[0-9a-f]{64}$/i;
export const LAYERFS_COMMIT_ID_RE = /^12[0-9a-f]{64}$/;
export const LAYERFS_LAYER_ID_RE = /^32[0-9a-f]{64}$/;
// LayerFS `resolve::commit` accepts full 66-char unprefixed lowercase CommitId/LayerId or an 8..66 hex prefix.
export const LAYERFS_COMMIT_REF_RE = /^[0-9a-f]{8,66}$/;

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function g(state: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void {
  state[a] = (state[a]! + state[b]! + mx) >>> 0;
  state[d] = rotr(state[d]! ^ state[a]!, 16);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotr(state[b]! ^ state[c]!, 12);
  state[a] = (state[a]! + state[b]! + my) >>> 0;
  state[d] = rotr(state[d]! ^ state[a]!, 8);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotr(state[b]! ^ state[c]!, 7);
}

function round(state: Uint32Array, m: Uint32Array): void {
  g(state, 0, 4, 8, 12, m[0]!, m[1]!);
  g(state, 1, 5, 9, 13, m[2]!, m[3]!);
  g(state, 2, 6, 10, 14, m[4]!, m[5]!);
  g(state, 3, 7, 11, 15, m[6]!, m[7]!);
  g(state, 0, 5, 10, 15, m[8]!, m[9]!);
  g(state, 1, 6, 11, 12, m[10]!, m[11]!);
  g(state, 2, 7, 8, 13, m[12]!, m[13]!);
  g(state, 3, 4, 9, 14, m[14]!, m[15]!);
}

function permute(m: Uint32Array): void {
  const copy = new Uint32Array(m);
  for (let i = 0; i < 16; i++) m[i] = copy[MSG_PERMUTATION[i]!]!;
}

function compress(cv: Uint32Array, blockWords: Uint32Array, counter: bigint, blockLen: number, flags: number): Uint32Array {
  const state = new Uint32Array(16);
  state.set(cv.subarray(0, 8), 0);
  state.set(IV.subarray(0, 4), 8);
  state[12] = Number(counter & 0xffffffffn);
  state[13] = Number((counter >> 32n) & 0xffffffffn);
  state[14] = blockLen >>> 0;
  state[15] = flags >>> 0;
  const m = new Uint32Array(blockWords);
  for (let r = 0; r < 7; r++) {
    round(state, m);
    if (r < 6) permute(m);
  }
  for (let i = 0; i < 8; i++) {
    state[i] = (state[i]! ^ state[i + 8]!) >>> 0;
    state[i + 8] = (state[i + 8]! ^ cv[i]!) >>> 0;
  }
  return state;
}

function wordsFromBytes(bytes: Uint8Array, offset: number, len: number): Uint32Array {
  const words = new Uint32Array(16);
  const end = Math.min(len, BLOCK_LEN);
  for (let i = 0; i < end; i++) words[i >>> 2]! |= bytes[offset + i]! << ((i & 3) * 8);
  return words;
}

function wordsToBytes(words: Uint32Array, byteLen: number): Uint8Array {
  const out = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) out[i] = (words[i >>> 2]! >>> ((i & 3) * 8)) & 0xff;
  return out;
}

interface OutputNode { cv: Uint32Array; blockWords: Uint32Array; counter: bigint; blockLen: number; flags: number }

function parentOutput(leftCv: Uint32Array, rightCv: Uint32Array): OutputNode {
  const blockWords = new Uint32Array(16);
  blockWords.set(leftCv.subarray(0, 8), 0);
  blockWords.set(rightCv.subarray(0, 8), 8);
  return { cv: IV, blockWords, counter: 0n, blockLen: BLOCK_LEN, flags: PARENT };
}

function chainingValue(node: OutputNode): Uint32Array {
  return compress(node.cv, node.blockWords, node.counter, node.blockLen, node.flags).subarray(0, 8);
}

function hashChunk(input: Uint8Array, start: number, len: number, chunkCounter: bigint): OutputNode {
  let cv: Uint32Array = new Uint32Array(IV);
  let pos = 0;
  let blocks = 0;
  if (len === 0) return { cv, blockWords: new Uint32Array(16), counter: chunkCounter, blockLen: 0, flags: CHUNK_START | CHUNK_END };
  while (len - pos > BLOCK_LEN) {
    const bw = wordsFromBytes(input, start + pos, BLOCK_LEN);
    cv = compress(cv, bw, chunkCounter, BLOCK_LEN, blocks === 0 ? CHUNK_START : 0).subarray(0, 8);
    blocks += 1;
    pos += BLOCK_LEN;
  }
  const rem = len - pos;
  return { cv, blockWords: wordsFromBytes(input, start + pos, rem), counter: chunkCounter, blockLen: rem, flags: (blocks === 0 ? CHUNK_START : 0) | CHUNK_END };
}

/** Pure-TS BLAKE3-256 digest matching LayerFS core/worker history hashing. */
export function blake3(input: Uint8Array): Uint8Array {
  const cvStack: Uint32Array[] = [];
  let chunkCounter = 0n;
  let offset = 0;
  if (input.length <= CHUNK_LEN) {
    const node = hashChunk(input, 0, input.length, 0n);
    return wordsToBytes(compress(node.cv, node.blockWords, node.counter, node.blockLen, node.flags | ROOT), 32);
  }
  while (input.length - offset > CHUNK_LEN) {
    let newCv = chainingValue(hashChunk(input, offset, CHUNK_LEN, chunkCounter));
    chunkCounter += 1n;
    let total = chunkCounter;
    while ((total & 1n) === 0n) {
      const left = cvStack.pop();
      if (!left) break;
      newCv = chainingValue(parentOutput(left, newCv));
      total >>= 1n;
    }
    cvStack.push(newCv);
    offset += CHUNK_LEN;
  }
  let output = hashChunk(input, offset, input.length - offset, chunkCounter);
  while (cvStack.length > 0) output = parentOutput(cvStack.pop()!, chainingValue(output));
  return wordsToBytes(compress(output.cv, output.blockWords, output.counter, output.blockLen, output.flags | ROOT), 32);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Derive LayerFS `BranchId::named(stack, name)` (`0x11` tag + 16-byte BLAKE3 body). */
export function deriveLayerfsBranchId(stackIdHex: string, branchName: string): string {
  if (!LAYERFS_STACK_ID_RE.test(stackIdHex) || !LAYERFS_BRANCH_NAME_RE.test(branchName)) {
    throw new Error("invalid_request");
  }
  const domain = TEXT_ENCODER.encode("layerfs/sdk-branch/v1\0");
  const stack = hexToBytes(stackIdHex.toLowerCase());
  const name = TEXT_ENCODER.encode(branchName);
  const msg = new Uint8Array(domain.length + stack.length + name.length);
  msg.set(domain, 0);
  msg.set(stack, domain.length);
  msg.set(name, domain.length + stack.length);
  const digest = blake3(msg);
  const branchId = new Uint8Array(17);
  branchId[0] = 0x11;
  branchId.set(digest.subarray(0, 16), 1);
  return bytesToHex(branchId);
}

function formatSubagentBranch(prefix: "sa" | "sn", subagentId: string, attempt = 1): string {
  const clean = subagentId.toLowerCase().replace(/[^a-z0-9_-]+/g, "");
  const suffix = attempt > 1 ? `-r${Math.trunc(attempt)}` : "";
  const base = `${prefix}-${clean}`.slice(0, Math.max(1, 63 - suffix.length));
  const candidate = `${base}${suffix}`.replace(/[^a-z0-9]+$/g, "");
  if (!LAYERFS_BRANCH_NAME_RE.test(candidate) || candidate === "main" || candidate === "work") {
    throw new Error("invalid_request");
  }
  return candidate;
}

/** Format a valid LayerFS subagent branch name (`<= 63` lowercase `[a-z0-9._-]`, never `main` or `work`). */
export function subagentBranchName(subagentId: string, attempt = 1): string {
  return formatSubagentBranch("sa", subagentId, attempt);
}

/** Format a valid LayerFS read-only snapshot branch name (`<= 63` lowercase `[a-z0-9._-]`). */
export function snapshotBranchName(subagentId: string, attempt = 1): string {
  return formatSubagentBranch("sn", subagentId, attempt);
}

export function isValidLayerfsBranchName(name: string): boolean {
  return LAYERFS_BRANCH_NAME_RE.test(name);
}

export function isValidLayerfsCommitRef(ref: string): boolean {
  return LAYERFS_COMMIT_REF_RE.test(ref);
}

export function isValidLayerfsCommitOrBranchRef(ref: string): boolean {
  return isValidLayerfsBranchName(ref) || isValidLayerfsCommitRef(ref);
}
