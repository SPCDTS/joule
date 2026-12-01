export type AndroidCapability='screen'|'interaction'|'sensitive';
export const capabilities:readonly AndroidCapability[];
export function androidCapability(name:unknown): AndroidCapability|undefined;
