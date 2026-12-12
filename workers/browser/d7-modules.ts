import type { D7State } from "./d7-state";
import type { ModCtx, ModuleCommandMutator } from "./modules/shared";

export {
  MODULE_SUBTABS,
  PAGE_SIZE,
  type JouleChipSpec,
  type ModCtx,
  type ModuleCommandMutator,
  buildTurnOtlpJson,
  downloadBlob,
  escapeHtml,
  fmtSec,
  hwMeterHTML,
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

export function loadModuleRenderer(id: string): Promise<ModuleRenderer> {
  const loader = moduleLoaders[id] ?? moduleLoaders.diag!;
  return loader();
}
