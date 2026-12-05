import type * as C from "./request-contracts";
import type { Static } from "typebox";

export type SubagentProgress = {
  loadChat?: () => Promise<void>;
  requestChatReload?: () => void;
  scheduleConsolePoll?: () => void;
  syncChatStateBanner?: () => void;
  resetChatTrace?: () => void;
  loadTopology?: (force?: boolean) => Promise<void>;
  scheduleTopology?: () => void;
  stopTopology?: () => void;
  resetTopology?: () => void;
  renderChatNavigation?: (threads?: Static<typeof C.ChatView>[] | unknown[]) => void;
  expandChatThread?: (thread: string) => void;
  resetChatNavigation?: () => void;
  refreshContextMonitor?: (force?: boolean) => Promise<void>;
  resetContextMonitor?: (clear?: boolean) => void;
  setContextMonitorExpanded?: (open: boolean) => void;
  openHistory?: (thread: string) => void;
  compactChat?: (thread: string) => Promise<void>;
  resetThread?: (thread: string, trigger?: HTMLButtonElement) => Promise<void>;
  closeSessionHistory?: () => void;
  resetSubagentChat?: () => void;
  loadSubagentChat?: (older?: boolean) => Promise<void>;
  openRequest?: (id: string) => Promise<void>;
  clearRequestDetail?: () => void;
  openExecutions?: (criteria: Record<string, string | undefined>) => void;
  loadExecutions?: (reset?: boolean) => Promise<void>;
  resetExecutions?: () => void;
  loadMemory?: () => Promise<void>;
  resetMemory?: () => void;
};

export const runtimeHooks: SubagentProgress = {};

// 仅保留类型导入以免把 schema 运行时打包进首屏 chunk。
export type _EnsureReqContracts = Static<typeof C.PendingChat>;
