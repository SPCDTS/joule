export type AndroidCapability='screen'|'interaction'|'sensitive';
export const capabilities:readonly AndroidCapability[];
export function androidCapability(name:unknown): AndroidCapability|undefined;
export function reviewedCapability(name:unknown,tier:unknown): AndroidCapability|undefined;
