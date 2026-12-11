type ControlElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

let initialized = false;
let activeForm: HTMLElement | null = null;
const baselines = new WeakMap<Element, string>();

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

function controlsOf(form: Element): ControlElement[] {
  const list: ControlElement[] = [];
  for (const node of form.querySelectorAll("input, select, textarea")) {
    if (!isControlElement(node)) continue;
    if (node.localName === "input") {
      const t = (node as HTMLInputElement).type;
      if (t === "hidden" || t === "submit" || t === "button" || t === "reset" || t === "file") continue;
    }
    if ((node as HTMLInputElement | HTMLTextAreaElement).readOnly) continue;
    const details = node.closest("details");
    if (details && form.contains(details)) continue;
    list.push(node);
  }
  return list;
}

function valueOf(control: ControlElement): string {
  if (control.localName === "input") {
    const t = (control as HTMLInputElement).type;
    if (t === "checkbox" || t === "radio") return String(Boolean((control as HTMLInputElement).checked));
  }
  return control.value ?? "";
}

function snapshot(form: HTMLElement): void {
  for (const control of controlsOf(form)) {
    baselines.set(control, valueOf(control));
    delete control.dataset.dirty;
  }
  form.dataset.synced = "1";
}

function hideDock(): void {
  const dock = document.getElementById("edit-dock");
  if (dock) dock.hidden = true;
}

function updateDock(form: HTMLElement): void {
  const dock = document.getElementById("edit-dock");
  const countEl = document.getElementById("edit-dock-count");
  if (!dock || !countEl) return;
  let dirty = 0;
  for (const control of controlsOf(form)) {
    if (!baselines.has(control)) baselines.set(control, valueOf(control));
    const isDirty = valueOf(control) !== baselines.get(control);
    if (isDirty) {
      control.dataset.dirty = "1";
      dirty++;
    } else {
      delete control.dataset.dirty;
    }
  }
  if (dirty > 0) {
    activeForm = form;
    countEl.textContent = `${dirty} 处修改未保存`;
    dock.hidden = false;
  } else {
    dock.hidden = true;
  }
}

function undo(): void {
  if (!activeForm) { hideDock(); return; }
  for (const control of controlsOf(activeForm)) {
    const base = baselines.get(control);
    if (base === undefined) continue;
    if (control.localName === "input" && ((control as HTMLInputElement).type === "checkbox" || (control as HTMLInputElement).type === "radio")) {
      (control as HTMLInputElement).checked = base === "true";
    } else {
      control.value = base;
    }
    delete control.dataset.dirty;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  }
  hideDock();
}

function save(): void {
  if (!activeForm) return;
  const saveId = activeForm.dataset.save;
  if (!saveId) return;
  const button = document.getElementById(saveId) as HTMLButtonElement | null;
  if (!button || button.disabled) return;
  if (button.type === "submit" && button.form) button.form.requestSubmit(button);
  else button.click();
  snapshot(activeForm);
  hideDock();
}

export function syncDisclosure(root: ParentNode = document): void {
  syncFilterBadges(root);
  for (const form of root.querySelectorAll<HTMLElement>(".kv-form")) snapshot(form);
  if (activeForm && (root === document || (root as Element).contains?.(activeForm))) hideDock();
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

  document.addEventListener("focusin", event => {
    const target = event.target;
    if (!(target instanceof Element) || !isControlElement(target)) return;
    const form = target.closest<HTMLElement>(".kv-form");
    if (!form) return;
    if (!baselines.has(target) && controlsOf(form).includes(target)) {
      baselines.set(target, valueOf(target));
    }
  }, true);

  const onFieldChange = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(".filter-panel")) syncFilterBadges();
    const form = target.closest<HTMLElement>(".kv-form");
    if (form && isControlElement(target) && controlsOf(form).includes(target)) {
      updateDock(form);
    }
  };
  document.addEventListener("input", onFieldChange);
  document.addEventListener("change", onFieldChange);

  document.getElementById("edit-dock-undo")?.addEventListener("click", undo);
  document.getElementById("edit-dock-save")?.addEventListener("click", save);

  document.addEventListener("keydown", event => {
    const dock = document.getElementById("edit-dock");
    if (!dock || dock.hidden) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      save();
      return;
    }
    if (event.key === "Escape" && activeForm && activeForm.contains(document.activeElement)) {
      event.preventDefault();
      undo();
    }
  });

  syncDisclosure();
}
