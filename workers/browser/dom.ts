export type Child = Node | string | number | null | undefined;

export function $(id: string): HTMLElement {
  const node = document.querySelector("#" + CSS.escape(id));
  const isSvg = (typeof SVGSVGElement !== "undefined" && node instanceof SVGSVGElement)
    || (node !== null && typeof node === "object" && "localName" in node && (node as Element).localName === "svg");
  if (!(node instanceof HTMLElement || isSvg)) throw new Error("missing_admin_element: " + id);
  return node as HTMLElement;
}

export const inp = (id: string) => $(id) as HTMLInputElement;
export const sel = (id: string) => $(id) as HTMLSelectElement;
export const area = (id: string) => $(id) as HTMLTextAreaElement;
export const btn = (id: string) => $(id) as HTMLButtonElement;
export const dlg = (id: string) => $(id) as HTMLDialogElement;
export const frm = (id: string) => $(id) as HTMLFormElement;
export const det = (id: string) => $(id) as HTMLDetailsElement;

export function input(id: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const node = $(id);
  if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement) return node;
  throw new Error("invalid_admin_input: " + id);
}

type Props = {
  text?: unknown;
  className?: string;
  onclick?: (event: MouseEvent) => unknown;
  onchange?: (event: Event) => unknown;
  oninput?: (event: Event) => unknown;
  ontoggle?: (event: Event) => unknown;
  [attribute: string]: unknown;
};

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, children: readonly Child[] = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { onclick, onchange, oninput, ontoggle, ...attrs } = props;
  if (onclick) node.addEventListener("click", event => { if (event instanceof MouseEvent) onclick(event); });
  if (onchange) node.addEventListener("change", onchange);
  if (oninput) node.addEventListener("input", oninput);
  if (ontoggle) node.addEventListener("toggle", ontoggle);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key === "className") node.className = String(value);
    else node.setAttribute(key, String(value));
  }
  for (const child of children) if (child !== null && child !== undefined) node.append(typeof child === "number" ? String(child) : child);
  return node;
}

export const clear = (node: Element) => node.replaceChildren();
export const pill = (text: unknown, tone: string) => el("span", { className: "pill " + tone, text });

export function svgEl<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number | null | undefined> = {}, content?: string | readonly (Node | string | null | undefined)[]) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  if (typeof content === "string") node.textContent = content;
  else if (Array.isArray(content)) for (const child of content) if (child != null) node.append(child);
  return node;
}
