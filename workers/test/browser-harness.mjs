import { build, buildSync } from "esbuild";
import { runInThisContext } from "node:vm";
import { parseHTML } from "linkedom";
import { fileURLToPath } from "node:url";

const WORKERS_DIR = fileURLToPath(new URL("..", import.meta.url));
const DOM_GLOBALS = [
  "document", "HTMLElement", "HTMLInputElement", "HTMLButtonElement",
  "HTMLSelectElement", "HTMLTextAreaElement", "HTMLTableCellElement",
  "SVGSVGElement", "Event", "Element", "Node", "CustomEvent", "ShadowRoot", "Document", "MutationObserver",
  "HTMLFieldSetElement", "HTMLFormElement", "HTMLAnchorElement", "customElements",
];

let sdkScript;

export function mountDom(html = "<!doctype html><html><body></body></html>", { token, sdk = true } = {}) {
  const { window } = parseHTML(html);
  for (const key of DOM_GLOBALS) {
    if (window[key] !== undefined) globalThis[key] = window[key];
  }
  globalThis.window = window;
  globalThis.MouseEvent = window.Event;
  globalThis.CSS = { escape: value => value };
  globalThis.location ??= { hash: "", pathname: "/admin", search: "", origin: "https://test", host: "test", href: "https://test/admin", assign() {} };

  Object.defineProperty(window.HTMLInputElement.prototype, "checked", {
    configurable: true,
    get() { return this.hasAttribute("checked"); },
    set(value) { if (value) this.setAttribute("checked", ""); else this.removeAttribute("checked"); },
  });
  Object.defineProperty(window.HTMLSelectElement.prototype, "value", {
    configurable: true,
    get() { return [...this.options].find(o => o.hasAttribute("selected"))?.value ?? this.options[0]?.value ?? ""; },
    set(value) {
      for (const o of this.options) {
        if (o.value === value) o.setAttribute("selected", "");
        else o.removeAttribute("selected");
      }
    },
  });
  window.Element.prototype.scrollIntoView ??= () => {};
  for (const dialog of window.document.querySelectorAll("dialog")) {
    dialog.showModal = function () { this.open = true; };
    dialog.close = function () { this.open = false; };
  }
  for (const form of window.document.querySelectorAll("form")) {
    form.reset ??= function () {
      for (const field of this.querySelectorAll("input, textarea")) field.value = "";
    };
  }

  if (window.document.querySelector("ui-button")) {
    globalThis.matchMedia = query => ({ media: query, matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} });
    globalThis.getComputedStyle = () => ({ direction: "ltr", getPropertyValue: () => "" });
    window.Element.prototype.getAnimations = () => [];
    globalThis.requestAnimationFrame = callback => setTimeout(callback, 0);
    globalThis.cancelAnimationFrame = clearTimeout;
    // 每个 linkedom 文档有自己的 customElements 注册表，同一份打包结果需要重新执行。
    if (sdk) {
      sdkScript ??= buildSync({ absWorkingDir: WORKERS_DIR, entryPoints: ["browser/ui-sdk.ts"], bundle: true,
        format: "iife", platform: "browser", write: false }).outputFiles[0].text;
      runInThisContext(sdkScript, { filename: "admin-ui-sdk.test.js" });
    }
  }
  const storage = new Map(token ? [["joule-admin-token", token]] : []);
  globalThis.sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  };

  const settle = async (ticks = 10) => {
    for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const click = async (node, ticks = 10) => {
    node.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
    await settle(ticks);
  };
  return { window, document: window.document, storage, settle, click };
}

/**
 * 用 esbuild 打包浏览器模块，按 specifier 将指定依赖替换为测试桩后以 ESM 导入。
 */
export async function bundleModule(entry, mocks = {}) {
  const entries = Object.entries(mocks);
  const plugins = entries.length ? [{
    name: "browser-test-boundaries",
    setup(b) {
      for (const [specifier, contents] of entries) {
        const filter = new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
        const namespace = `test-mock:${specifier}`;
        b.onResolve({ filter }, args => ({ path: args.path, namespace }));
        b.onLoad({ filter: /.*/, namespace }, () => ({ contents, resolveDir: WORKERS_DIR }));
      }
    },
  }] : [];
  const target = typeof entry === "string"
    ? { entryPoints: [entry] }
    : { stdin: { contents: entry.contents, resolveDir: WORKERS_DIR } };
  const result = await build({
    absWorkingDir: WORKERS_DIR,
    ...target,
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins,
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
}
