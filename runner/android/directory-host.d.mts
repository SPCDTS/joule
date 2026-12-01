import type {AndroidDriver} from '../src/cua-reverse-bridge.ts';
export function startAndroidDriver(path:string,signal:AbortSignal):Promise<AndroidDriver>;
