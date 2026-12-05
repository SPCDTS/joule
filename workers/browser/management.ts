import type { UiTabsElement } from "@ui-sdk/web";
import { $, fail, loadEvents, loadHealth, loadModel, loadOverview, loadSchedules, loadSettings, loadSkills, loadSources } from "./app";
import { cs } from "./console";
import { ensureAccess, ensureMemory, ensureModels, ensureOperations, ensureWorkspace } from "./lazy";

export const managementPages: Record<string, HTMLElement> = Object.create(null);
const pendingSubtabs: Record<string, string> = Object.create(null);
const loadingViews = new Set<string>();
const suppressedSubtabs: Record<string, string> = Object.create(null);

function activeSubtab(view: string, fallback: string): string {
  const pending = pendingSubtabs[view];
  if (pending) return pending;
  const control = managementPages[view] as (Partial<UiTabsElement> & { getAttribute?(name: string): string | null }) | undefined;
  return control?.value || control?.getAttribute?.("default-value") || fallback;
}

function applySubtabSilently(view: string, subtab: string): boolean {
  const control = managementPages[view] as Partial<UiTabsElement> | undefined;
  if (!control?.api) return false;
  if (control.value === subtab) return true;
  // ui-tabs dispatches valuechange on a microtask via afterBind, so track the suppressed value across ticks.
  suppressedSubtabs[view] = subtab;
  const changed = control.api.select(subtab);
  if (!changed && suppressedSubtabs[view] === subtab) delete suppressedSubtabs[view];
  return changed;
}

function shouldLoadOnValueChange(view: string, nextValue: string | null): boolean {
  const page = managementPages[view];
  if (!page || page.hidden) return false;
  if (nextValue && suppressedSubtabs[view] === nextValue) {
    delete suppressedSubtabs[view];
    return false;
  }
  return !loadingViews.has(view);
}

function ensureManagementView(view: string): Promise<void> {
  if (view === "models") return ensureModels();
  if (view === "memory") return ensureMemory();
  if (view === "operations") return ensureOperations();
  if (view === "access") return ensureAccess();
  if (view === "workspace") return ensureWorkspace();
  return Promise.resolve();
}

function loadModelsSubtab(value: string | null): Promise<unknown> {
  if (value === "models-mcp") {
    return ensureModels().then(() => Promise.all([
      import("./mcp-servers").then(m => m.loadMcpServers()),
      import("./mcp").then(m => m.mcpUiThreads()),
    ]));
  }
  if (value === "models-cua") {
    return ensureModels().then(() => import("./cua-grants").then(m => m.loadCuaGrants()));
  }
  if (value === "models-qq") {
    return loadSettings();
  }
  return loadModel();
}

function loadMemorySubtab(value: string | null): Promise<unknown> {
  if (value === "memory-threads") return loadOverview();
  if (value === "memory-skills") {
    return ensureMemory().then(() => Promise.all([
      loadSkills(),
      import("./skill-runtime").then(m => m.loadSkillRuntime()),
    ]));
  }
  if (value === "memory-persona") {
    return ensureMemory().then(() => import("./access").then(m => m.loadAccessPersona()));
  }
  return ensureMemory().then(() => import("./memory").then(m => m.loadMemory()));
}

function loadOperationsSubtab(value: string | null): Promise<unknown> {
  if (value === "ops-sources") return ensureOperations().then(() => loadSources());
  if (value === "ops-mail") return ensureOperations().then(() => import("./mail").then(m => m.loadMail()));
  if (value === "ops-events") return loadEvents();
  return loadSchedules();
}

function loadAccessSubtab(value: string | null): Promise<unknown> {
  if (value === "access-ops-tab") {
    return ensureAccess().then(() => import("./access").then(m => m.loadAccessOps()));
  }
  if (value === "access-logs-tab") {
    return ensureAccess().then(() => import("./access").then(m => Promise.all([m.loadAccessAlerts(true), m.loadAccessDeliveries(true)])));
  }
  if (value === "access-diag-tab") {
    return ensureAccess().then(() => Promise.all([loadHealth(), import("./access").then(m => m.loadDiagLogs(true))]));
  }
  return ensureAccess().then(() => import("./permissions").then(m => m.loadAccessGrants()));
}

export function selectManagementSubtab(view: string, subtab: string) {
  const tabs = managementPages[view];
  if (!tabs || !tabs.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`)) return false;
  pendingSubtabs[view] = subtab;
  const control = tabs as Partial<UiTabsElement>;
  if (!control.api) {
    if (!tabs.hidden) {
      void ensureManagementView(view).then(() => {
        if (pendingSubtabs[view] === subtab && !tabs.hidden) selectManagementSubtab(view, subtab);
      });
    }
    return false;
  }
  delete pendingSubtabs[view];
  if (tabs.hidden || loadingViews.has(view)) return applySubtabSilently(view, subtab);
  return control.value !== subtab && control.api.select(subtab);
}

export function showManagement(view: string, subtab?: string) {
  const current = managementPages[view];
  $("view-manage").hidden = !current;
  for (const page of Object.values(managementPages)) page.hidden = page !== current;
  if (subtab && current?.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`)) {
    pendingSubtabs[view] = subtab;
    if (applySubtabSilently(view, subtab)) delete pendingSubtabs[view];
  }
}

export async function loadManagement(view: string) {
  loadingViews.add(view);
  try {
    await ensureManagementView(view);
    if (cs.view !== view) return;
    const pending = pendingSubtabs[view];
    if (pending) {
      delete pendingSubtabs[view];
      applySubtabSilently(view, pending);
    }
  } finally {
    loadingViews.delete(view);
  }
  if (view === "models") return loadModelsSubtab(activeSubtab(view, "models-core"));
  if (view === "memory") return loadMemorySubtab(activeSubtab(view, "memory-entries"));
  if (view === "operations") return loadOperationsSubtab(activeSubtab(view, "ops-schedules"));
  if (view === "access") return loadAccessSubtab(activeSubtab(view, "access-grants-tab"));
  if (view === "workspace") return import("./workspace").then(m => m.loadWorkspace());
}

export function initManagement() {
  for (const page of $("view-manage").querySelectorAll<HTMLElement>("[data-management]")) {
    managementPages[page.dataset.management!] = page;
  }
  const models = managementPages.models as UiTabsElement;
  models.addEventListener("valuechange", event => {
    if (shouldLoadOnValueChange("models", event.detail.value)) void loadModelsSubtab(event.detail.value).catch(fail);
  });
  const memory = managementPages.memory as UiTabsElement;
  memory.addEventListener("valuechange", event => {
    if (shouldLoadOnValueChange("memory", event.detail.value)) void loadMemorySubtab(event.detail.value).catch(fail);
  });
  const operations = managementPages.operations as UiTabsElement;
  operations.addEventListener("valuechange", event => {
    if (shouldLoadOnValueChange("operations", event.detail.value)) void loadOperationsSubtab(event.detail.value).catch(fail);
  });
  const access = managementPages.access as UiTabsElement;
  access.addEventListener("valuechange", event => {
    if (shouldLoadOnValueChange("access", event.detail.value)) void loadAccessSubtab(event.detail.value).catch(fail);
  });
}
