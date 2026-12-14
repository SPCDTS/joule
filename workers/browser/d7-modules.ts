import type { D7State } from "./d7-state";
import type { ModCtx, ModuleCommandMutator } from "./modules/shared";

export {
  MODULE_SUBTABS,
  PAGE_SIZE,
  type JouleChipSpec,
  type ModCtx,
  type ModuleCommandMutator,
  alignChatStreamAfterResize,
  buildTurnOtlpJson,
  downloadBlob,
  escapeHtml,
  fmtSec,
  hwMeterHTML,
  pinChatStreamToBottom,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
} from "./modules/shared";

export type ModuleRenderer = (el: HTMLElement, state: D7State, ctx: ModCtx) => ModuleCommandMutator | void;

const moduleLoaders: Record<string, () => Promise<ModuleRenderer>> = {
  chat: () => import("./modules/chat").then((m) => m.renderChat),
  model: () => import("./modules/model").then((m) => m.renderModel),
  usage: () => import("./modules/usage").then((m) => m.renderUsage),
  qq: () => import("./modules/qq").then((m) => m.renderQQ),
  memory: () => import("./modules/memory").then((m) => m.renderMemory),
  events: () => import("./modules/events").then((m) => m.renderEvents),
  cron: () => import("./modules/cron").then((m) => m.renderCron),
  sandbox: () => import("./modules/sandbox").then((m) => m.renderSandbox),
  mcp: () => import("./modules/mcp").then((m) => m.renderMcp),
  proposals: () => import("./modules/proposals").then((m) => m.renderProposal),
  diag: () => import("./modules/diag").then((m) => m.renderDiag),
};

const rendererCache = new Map<string, Promise<ModuleRenderer>>();
let modulesCssPromise: Promise<void> | null = null;

/** Ensure the external immutable module stylesheet is loaded before rendering any module stage. */
export function ensureModuleAssetsLoaded(): Promise<void> {
  if (modulesCssPromise) return modulesCssPromise;
  if (typeof document === "undefined" || !document.head) return Promise.resolve();
  const href = document.querySelector('meta[name="admin-modules-css"]')?.getAttribute("content")?.trim();
  if (!href || href === "__ADMIN_MODULES_CSS__") return Promise.resolve();
  const existing = document.head.querySelector('link[rel="stylesheet"][data-admin-modules-css]') as HTMLLinkElement | null;
  if (existing?.sheet) return Promise.resolve();

  const link = existing ?? document.createElement("link");
  if (!existing) {
    link.rel = "stylesheet";
    link.href = href;
    link.setAttribute("data-admin-modules-css", "1");
  }

  modulesCssPromise = new Promise<void>((resolve) => {
    if (link.sheet) {
      resolve();
      return;
    }
    const finish = (ok: boolean) => {
      link.removeEventListener("load", onLoad);
      link.removeEventListener("error", onError);
      if (!ok) {
        modulesCssPromise = null;
        if (!existing) link.remove();
      }
      resolve();
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    link.addEventListener("load", onLoad, { once: true });
    link.addEventListener("error", onError, { once: true });
    if (!existing) {
      // Insert before critical inline <style> to preserve original @import cascade order.
      const inlineStyle = document.head.querySelector("style");
      if (inlineStyle) document.head.insertBefore(link, inlineStyle);
      else document.head.appendChild(link);
    }
  });
  return modulesCssPromise;
}

function loadRendererChunk(id: string): Promise<ModuleRenderer> {
  const key = id in moduleLoaders ? id : "diag";
  let pending = rendererCache.get(key);
  if (!pending) {
    const loader = moduleLoaders[key]!;
    pending = loader().catch((err) => {
      rendererCache.delete(key);
      throw err;
    });
    rendererCache.set(key, pending);
  }
  return pending;
}

/** Speculatively prefetch both the module JS chunk and the shared module stylesheet. */
export function prefetchModule(id: string): void {
  void ensureModuleAssetsLoaded();
  void loadRendererChunk(id).catch(() => {});
}

export async function loadModuleRenderer(id: string): Promise<ModuleRenderer> {
  const [, renderer] = await Promise.all([
    ensureModuleAssetsLoaded(),
    loadRendererChunk(id),
  ]);
  return renderer;
}
