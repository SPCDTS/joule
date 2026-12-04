import type { Readiness } from './environment-status.ts';

/** Windows MCP 服务和原生后端共享的唯一执行契约。 */
export interface Subject { principal: string; scope: string }
export interface Target {
  kind: 'wsb'; id: string; memoryMb: number; idleTimeoutMs: number;
  maxLifetimeMs: number; instructions?: string;
}
export type Command = { kind: 'powershell'; script: string; cwd?: string; timeoutMs: number };
export interface Execution {
  id: string; requestId: string; subject: Subject; target: Target;
  command: Command; sessionId?: string; deadline: number;
}
export type ExecutionStatus =
  | { state: 'running' }
  | { state: 'succeeded'; result: { exitCode: number; stdout: string; stderr: string; truncated: boolean } }
  | { state: 'failed'; error: string }
  | { state: 'cancelled' }
  | { state: 'unknown'; error: string };
/** 调度器在落盘派发意图后只调用一次 dispatch。重启只 inspect，禁止未知结果重放。
 * 后端必须自己持久化原生执行证据；stop 只有确认停止才返回 cancelled。
 * WSB stop 销毁整个临时 session。
 */
export interface SessionEvidence {
  claim: 'helper' | 'abandoned' | null;
  receipt: 'started' | 'not-started' | null;
  closingSinceMs: number | null;
}

export interface Backend {
  probe?(target: Target): Promise<Readiness>;
  dispatch(execution: Execution): Promise<void>;
  inspect(execution: Execution): Promise<ExecutionStatus>;
  stop(execution: Execution): Promise<ExecutionStatus>;
  closeSession(sessionId: string): Promise<boolean>;
  inspectSession?(sessionId: string): Promise<SessionEvidence>;
  pruneExpired?(beforeMs: number): Promise<number>;
}
export interface ServerConfig {
  stateDir: string; host: '127.0.0.1'; port: number;
  principals: Array<{ id: string; tokenEnv: string }>;
  targets: Target[];
}
export const CALLER_META_KEY = 'joule/caller';
