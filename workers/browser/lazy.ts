import { runtimeHooks } from "./console-hooks";

const oncePerDocument = () => {
  let bound: Document | undefined;
  return (init: () => void) => {
    if (bound !== document) {
      bound = document;
      init();
    }
  };
};

function createLazy<T>(load: () => Promise<T>, init?: (mod: T) => void): () => Promise<void> {
  let pending: Promise<T> | undefined;
  const run = oncePerDocument();
  return () => {
    const work = (pending ??= load().catch(error => {
      pending = undefined;
      throw error;
    }));
    return work.then(mod => {
      if (init) run(() => init(mod));
    });
  };
}

const ensureUiCore = createLazy(() => import("./ui-sdk-core"));

export const ensureChat = createLazy(
  () => Promise.all([
    import("./ui-sdk-core"),
    import("./ui-sdk-chat"),
    import("./chat-navigation"),
    import("./trace"),
    import("./context-monitor"),
    import("./topology"),
    import("./sessions"),
    import("./subagent-chat"),
  ]),
  ([, , , , ctx, , sessions]) => {
    ctx.initContextMonitor?.();
    sessions.initSessions?.();
  },
);

export const ensureExecutions = createLazy(
  () => Promise.all([import("./executions"), import("./request-detail")]),
  ([exec]) => {
    exec.initExecutions?.();
  },
);

export const ensureModels = createLazy(
  () => Promise.all([
    import("./ui-sdk-core"),
    import("./ui-sdk-tabs"),
    import("./mcp"),
    import("./cua-grants"),
    import("./mcp-servers"),
    import("./cloudflare"),
  ]),
  ([, , mcp, cua, mcpServers, cf]) => {
    mcp.initMcp?.();
    cua.initCuaGrants?.();
    mcpServers.initMcpServers?.();
    cf.initCloudflare?.();
  },
);

export const ensureMemory = createLazy(
  () => Promise.all([
    import("./ui-sdk-core"),
    import("./ui-sdk-tabs"),
    import("./memory"),
    import("./skill-runtime"),
    import("./access"),
  ]),
  ([, , mem, sr, access]) => {
    mem.initMemory?.();
    sr.initSkillRuntime?.();
    access.initAccess?.();
  },
);

export const ensureOperations = createLazy(
  () => Promise.all([
    import("./ui-sdk-core"),
    import("./ui-sdk-tabs"),
    import("./github"),
    import("./mail"),
    import("./outlook"),
  ]),
  ([, , , mail]) => {
    mail.initMail?.();
  },
);

export const ensureAccess = createLazy(
  () => Promise.all([import("./ui-sdk-core"), import("./ui-sdk-tabs"), import("./access")]),
  ([, , access]) => {
    access.initAccess?.();
  },
);

export const ensureWorkspace = createLazy(
  () => import("./workspace"),
  ws => {
    ws.initWorkspace?.();
  },
);

export const ensureSessions = createLazy(
  () => import("./sessions"),
  sessions => {
    sessions.initSessions?.();
  },
);

export function prefetchView(view: string): void {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;
  if (view === "chat") void ensureChat().catch(() => {});
  else if (view === "executions") void ensureExecutions().catch(() => {});
  else if (view === "models") void ensureModels().catch(() => {});
  else if (view === "memory") void ensureMemory().catch(() => {});
  else if (view === "operations") void ensureOperations().catch(() => {});
  else if (view === "access") void ensureAccess().catch(() => {});
  else if (view === "workspace") void ensureWorkspace().catch(() => {});
}

let idleScheduled = false;
export function scheduleIdlePrefetch(): void {
  if (idleScheduled) return;
  idleScheduled = true;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;
  const warm = () => {
    void ensureUiCore().catch(() => {});
    void ensureChat().catch(() => {});
    void ensureExecutions().catch(() => {});
  };
  const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
  if (typeof win.requestIdleCallback === "function") win.requestIdleCallback(warm, { timeout: 2500 });
  else setTimeout(warm, 1500);
}
Object.assign(runtimeHooks, { ensureExecutions });
