import { el } from "./dom";

let initialized = false;

type ControlElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function isControlElement(node: Element): node is ControlElement {
  return node.localName === "input" || node.localName === "select" || node.localName === "textarea";
}

function isFilterActive(node: ControlElement): boolean {
  if (node.localName === "input") {
    const input = node as HTMLInputElement;
    if (input.type === "hidden" || input.type === "submit" || input.type === "button" || input.type === "reset") return false;
    if (input.type === "checkbox" || input.type === "radio") return Boolean(input.checked) !== Boolean(input.defaultChecked);
    const cur = (input.value ?? "").trim();
    const def = (input.defaultValue ?? input.getAttribute("value") ?? "").trim();
    return cur !== def;
  }
  if (node.localName === "select") {
    const select = node as HTMLSelectElement;
    const def = [...select.options].find(o => o.defaultSelected)?.value ?? select.options[0]?.value ?? "";
    return (select.value ?? "") !== def;
  }
  const cur = (node.value ?? "").trim();
  const def = ((node as HTMLTextAreaElement).defaultValue ?? node.textContent ?? "").trim();
  return cur !== def;
}

export function syncFilterBadges(root: ParentNode = document): void {
  for (const toggle of root.querySelectorAll<HTMLButtonElement>("[data-filter-toggle]")) {
    const targetId = toggle.dataset.filterToggle;
    if (!targetId) continue;
    const panel = document.getElementById(targetId);
    if (panel) toggle.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
    const badge = toggle.querySelector<HTMLElement>(".icon-badge");
    if (!badge || !panel) continue;
    let active = 0;
    for (const node of panel.querySelectorAll("input, select, textarea")) {
      if (isControlElement(node) && isFilterActive(node)) active++;
    }
    badge.hidden = active === 0;
    badge.textContent = active > 0 ? String(active) : "";
  }
}

function fieldLabelText(field: HTMLElement, sheet: HTMLDetailsElement): string {
  if (field.id) {
    const explicit = sheet.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(field.id)}"]`);
    if (explicit?.textContent) return explicit.textContent.trim();
  }
  const near = field.closest(".field")?.querySelector("label");
  if (near?.textContent) return near.textContent.trim();
  const wrap = field.closest("label");
  if (wrap?.textContent) return wrap.textContent.trim();
  return field.getAttribute("aria-label")?.trim() || field.id || "";
}

function fieldDisplayValue(field: ControlElement): string {
  if (field.localName === "select") {
    const select = field as HTMLSelectElement;
    const opt = [...select.options].find(o => o.value === select.value) ?? select.options[select.selectedIndex];
    const text = (opt?.textContent ?? "").trim() || (select.value ?? "").trim();
    return text || "未设置";
  }
  if (field.localName === "input") {
    const input = field as HTMLInputElement;
    if (input.type === "checkbox" || input.type === "radio") return input.checked ? "已启用" : "未启用";
    if (input.type === "password") {
      if ((input.value ?? "").trim()) return "已配置";
      return (input.placeholder ?? "").includes("已") ? "已保留" : "未设置";
    }
  }
  const compact = (field.value ?? "").trim().replace(/\s+/g, " ");
  if (!compact) return "未设置";
  return compact.length > 64 ? compact.slice(0, 64) + "…" : compact;
}

function findFoldParts(fold: Element): { preview: HTMLElement | null; sheet: HTMLDetailsElement | null } {
  let preview: HTMLElement | null = null;
  let sheet: HTMLDetailsElement | null = null;
  for (const child of fold.children) {
    if (!preview && child.localName === "dl" && child.classList.contains("fold-preview")) preview = child as HTMLElement;
    else if (!sheet && child.localName === "details" && child.classList.contains("fold-sheet")) sheet = child as HTMLDetailsElement;
  }
  return { preview, sheet };
}

export function renderPreview(fold: Element): void {
  const { preview, sheet } = findFoldParts(fold);
  if (!preview || !sheet) return;
  preview.hidden = Boolean(sheet.open);
  const rows: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  for (const node of sheet.querySelectorAll("input, select, textarea")) {
    if (!isControlElement(node) || seen.has(node)) continue;
    if (node.closest("details") !== sheet) continue;
    if (node.localName === "input") {
      const t = (node as HTMLInputElement).type;
      if (t === "hidden" || t === "submit" || t === "button" || t === "reset") continue;
    }
    seen.add(node);
    const label = fieldLabelText(node, sheet);
    if (!label) continue;
    rows.push(el("div", { className: "fold-row" }, [
      el("dt", { text: label }),
      el("dd", { text: fieldDisplayValue(node) }),
    ]));
  }
  preview.replaceChildren(...rows);
}

export function syncDisclosure(root: ParentNode = document): void {
  syncFilterBadges(root);
  for (const fold of root.querySelectorAll(".edit-fold")) renderPreview(fold);
}

export function initDisclosure(): void {
  if (initialized) return;
  initialized = true;

  document.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const toggle = target.closest<HTMLButtonElement>("[data-filter-toggle]");
    if (!toggle) return;
    const panelId = toggle.dataset.filterToggle;
    if (!panelId) return;
    const panel = document.getElementById(panelId);
    if (!panel) return;
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", panel.hidden ? "false" : "true");
  });

  document.addEventListener("toggle", event => {
    const target = event.target;
    if (!(target instanceof Element) || target.localName !== "details" || !target.classList.contains("fold-sheet")) return;
    const fold = target.parentElement;
    if (fold?.classList.contains("edit-fold")) renderPreview(fold);
  }, true);

  const onFieldChange = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const fold = target.closest(".edit-fold");
    if (fold) renderPreview(fold);
    if (target.closest(".filter-panel")) syncFilterBadges();
  };
  document.addEventListener("input", onFieldChange);
  document.addEventListener("change", onFieldChange);

  syncDisclosure();
}
