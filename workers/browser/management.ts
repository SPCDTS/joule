import type { UiTabsElement } from "@ui-sdk/web";
import { $, fail, loadEvents, loadHealth, loadMemory, loadModel, loadSchedules, loadSettings, loadSkills, loadSources } from "./app";
import { refreshPermissionView } from "./permissions";
import { initMail, loadMail } from "./mail";
import { loadMcpServers } from "./mcp-servers";
import { mcpUiThreads } from "./mcp";
import { loadCuaGrants } from "./cua-grants";
import { loadSkillRuntime } from "./skill-runtime";
import { loadWorkspace } from "./workspace";
import { loadAccess, loadAccessAlerts, loadAccessDeliveries, loadAccessPersona, loadDiagLogs } from "./access";

export const managementPages: Record<string, HTMLElement> = Object.create(null);

function loadModelsSubtab(value: string | null) {
  if (value === "models-mcp") void mcpUiThreads();
  if (value === "models-cua") void loadCuaGrants();
}

function loadMemorySubtab(value: string | null) {
  if (value === "memory-skills") void loadSkillRuntime();
}

function loadAccessSubtab(value: string | null) {
  if (value === "access-grants-tab") void refreshPermissionView();
  if (value === "access-logs-tab") {
    void loadAccessAlerts().catch(fail);
    void loadAccessDeliveries().catch(fail);
  }
  if (value === "access-diag-tab") {
    void loadHealth().catch(fail);
    void loadDiagLogs(true).catch(fail);
  }
}

export function selectManagementSubtab(view: string, subtab: string) {
  const tabs = managementPages[view];
  if (tabs?.localName !== "ui-tabs" || !tabs.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`)) return false;
  const control = tabs as UiTabsElement;
  return control.value !== subtab && control.api.select(subtab);
}

export function showManagement(view: string, subtab?: string) {
  const current = managementPages[view];
  $("view-manage").hidden = !current;
  for (const page of Object.values(managementPages)) page.hidden = page !== current;
  if (subtab && selectManagementSubtab(view, subtab)) return;
  if (view === "models" && current) loadModelsSubtab((current as UiTabsElement).value);
  if (view === "memory" && current) loadMemorySubtab((current as UiTabsElement).value);
  if (view === "access" && current) loadAccessSubtab((current as UiTabsElement).value);
}

export function loadManagement(view: string) {
  if (view === "models") return Promise.all([loadSettings(), loadModel(), loadMcpServers()]);
  if (view === "memory") return Promise.all([loadMemory(), loadSkills(), loadAccessPersona()]);
  if (view === "operations") return Promise.all([loadEvents(), loadSchedules(), loadSources(),
    (managementPages.operations as UiTabsElement).value === "ops-mail" && loadMail()]);
  if (view === "access") return loadAccess();
  if (view === "workspace") return loadWorkspace();
  return Promise.resolve();
}

export function initManagement() {
  for (const page of $("view-manage").querySelectorAll<HTMLElement>("[data-management]")) {
    managementPages[page.dataset.management!] = page;
  }
  initMail();
  const models = managementPages.models as UiTabsElement;
  models.addEventListener("valuechange", event => {
    if (!models.hidden) loadModelsSubtab(event.detail.value);
  });
  const memory = managementPages.memory as UiTabsElement;
  memory.addEventListener("valuechange", event => {
    if (!memory.hidden) loadMemorySubtab(event.detail.value);
  });
  const operations = managementPages.operations as UiTabsElement;
  operations.addEventListener("valuechange", event => {
    if (!operations.hidden && event.detail.value === "ops-mail") void loadMail();
  });
  const access = managementPages.access as UiTabsElement;
  access.addEventListener("valuechange", event => {
    if (!access.hidden) loadAccessSubtab(event.detail.value);
  });
}
