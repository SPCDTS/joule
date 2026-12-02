import type { UiTabsElement } from "@ui-sdk/web";
import { $, loadEvents, loadMemory, loadModel, loadSchedules, loadSettings, loadSkills, loadSources } from "./app";
import { loadMcpServers } from "./mcp-servers";
import { loadCuaGrants } from "./cua-grants";
import { loadSkillRuntime } from "./skill-runtime";
import { loadAccess, loadAccessPersona } from "./access";

export const managementPages: Record<string, HTMLElement> = Object.create(null);

function loadAccessSubtab(value: string | null) {
  if (value === "access-cua-tab") void loadCuaGrants();
  if (value === "access-skills-tab") void loadSkillRuntime();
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
  if (view === "access" && current) loadAccessSubtab((current as UiTabsElement).value);
}

export function loadManagement(view: string) {
  if (view === "models") return Promise.all([loadSettings(), loadModel(), loadMcpServers()]);
  if (view === "memory") return Promise.all([loadMemory(), loadSkills(), loadAccessPersona()]);
  if (view === "operations") return Promise.all([loadEvents(), loadSchedules(), loadSources()]);
  if (view === "access") return loadAccess();
  return Promise.resolve();
}

export function initManagement() {
  for (const page of $("view-manage").querySelectorAll<HTMLElement>("[data-management]")) {
    managementPages[page.dataset.management!] = page;
  }
  const access = managementPages.access as UiTabsElement;
  access.addEventListener("valuechange", event => {
    if (!access.hidden) loadAccessSubtab(event.detail.value);
  });
}
