export type AndroidCapability='screen'|'interaction'|'sensitive';
export const capabilities:readonly AndroidCapability[];
export function androidCapability(name:unknown): AndroidCapability|undefined;
export function reviewedCapability(name:unknown,tier:unknown): AndroidCapability|undefined;
export const MAX_CLAIM_FUTURE_MS:number;
export const CLAIM_SKEW_RESERVE_MS:number;
export const CLAIM_TTL_MS:number;
export function issueAndroidClaim(claim:string|undefined,now?:number):{claim:string;expires:number};
