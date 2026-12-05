import { createHash } from "node:crypto";

export const sha256Bytes = (input: string | Uint8Array): Buffer => createHash("sha256").update(input).digest();
export const sha256Hex = (input: string | Uint8Array): string => createHash("sha256").update(input).digest("hex");

export const FNV1A_32_OFFSET = 0x811c9dc5;

export function fnv1a32Step(hash: number, code: number): number {
  return Math.imul(hash ^ code, 0x01000193) >>> 0;
}

export function fnv1a32Update(hash: number, input: string): number {
  let next = hash;
  for (let i = 0; i < input.length; i++) {
    next = fnv1a32Step(next, input.charCodeAt(i));
  }
  return next >>> 0;
}

export const fnv1a32 = (input: string): number => fnv1a32Update(FNV1A_32_OFFSET, input);
