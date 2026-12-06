import { createHash } from "node:crypto";

export const sha256Bytes = (input: string | Uint8Array): Buffer => createHash("sha256").update(input).digest();
export const sha256Hex = (input: string | Uint8Array): string => createHash("sha256").update(input).digest("hex");
export const fnv1a32 = (input: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193) >>> 0;
  return hash >>> 0;
};
