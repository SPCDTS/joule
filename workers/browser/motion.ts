import { $ } from "./dom";

const reduce = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const activeCounts = new WeakMap<HTMLElement, number>();
let countGen = 0;
const RIPPLE_TARGET = ".btn,.nav-btn,.chip,.subtab,.theme-btn,.request-link,.chat-thread";
const SPOT_TARGET = ".card,.source,.cua-card,.chart-panel,.model-panel,.metrics>div";
let initialized = false;

export const motionOk = () =>
  typeof document.body.animate === "function" && !reduce?.matches && !document.body.classList.contains("calm");

/** Smoothly animate a numeric metric toward its target formatted string. */
export function countUp(el: HTMLElement, to: number, format: (n: number) => string): void {
  const prevRaf = activeCounts.get(el);
  if (prevRaf !== undefined) {
    cancelAnimationFrame(prevRaf);
    activeCounts.delete(el);
  }
  if (!motionOk() || !Number.isFinite(to)) {
    delete el.dataset.fxGen;
    el.textContent = format(to);
    el.dataset.fxValue = String(to);
    return;
  }
  const prev = Number(el.dataset.fxValue);
  const startVal = Number.isFinite(prev) ? prev : 0;
  if (startVal === to) {
    delete el.dataset.fxGen;
    el.textContent = format(to);
    el.dataset.fxValue = String(to);
    return;
  }
  const gen = String(++countGen);
  el.dataset.fxGen = gen;
  const start = performance.now();
  const dur = 700;
  const tick = (now: number) => {
    if (el.dataset.fxGen !== gen) {
      activeCounts.delete(el);
      return;
    }
    if (!motionOk()) {
      activeCounts.delete(el);
      delete el.dataset.fxGen;
      el.textContent = format(to);
      el.dataset.fxValue = String(to);
      return;
    }
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    const val = Math.round(startVal + (to - startVal) * eased);
    el.textContent = format(p >= 1 ? to : val);
    if (p < 1) {
      activeCounts.set(el, requestAnimationFrame(tick));
    } else {
      activeCounts.delete(el);
      delete el.dataset.fxGen;
      el.dataset.fxValue = String(to);
    }
  };
  activeCounts.set(el, requestAnimationFrame(tick));
}

/** Retrigger a brief highlight flash on a status or timestamp element. */
export function flash(el: HTMLElement): void {
  el.classList.remove("fx-flash");
  if (!motionOk()) return;
  void el.offsetWidth;
  el.classList.add("fx-flash");
}

/** Run a theme/DOM switch wrapped in a circular View Transition when supported. */
export function withViewTransition(x: number, y: number, update: () => void): void {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (typeof doc.startViewTransition === "function" && motionOk()) {
    const root = document.documentElement;
    root.style.setProperty("--fx-vt-x", `${Math.round(x)}px`);
    root.style.setProperty("--fx-vt-y", `${Math.round(y)}px`);
    doc.startViewTransition(update);
    return;
  }
  update();
}

/** Bind FX toggle persistence, click ripples, and card cursor spotlight once. */
export function initMotion(): void {
  if (initialized) return;
  initialized = true;

  try {
    if (sessionStorage.getItem("joule-admin-motion") === "off") document.body.classList.add("calm");
  } catch { /* ignore sessionStorage restrictions */ }

  const toggleBtn = $("motion-toggle");
  const syncToggle = () => {
    toggleBtn.setAttribute("aria-pressed", document.body.classList.contains("calm") ? "false" : "true");
  };
  syncToggle();
  toggleBtn.addEventListener("click", () => {
    document.body.classList.toggle("calm");
    syncToggle();
    try {
      if (document.body.classList.contains("calm")) sessionStorage.setItem("joule-admin-motion", "off");
      else sessionStorage.removeItem("joule-admin-motion");
    } catch { /* ignore sessionStorage restrictions */ }
  });

  document.addEventListener("pointerdown", e => {
    if (!motionOk() || !(e.target instanceof Element)) return;
    const host = e.target.closest<HTMLElement>(RIPPLE_TARGET);
    if (!host || (host as HTMLButtonElement).disabled) return;
    const rect = host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dot = document.createElement("span");
    dot.className = "fx-ripple-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.style.setProperty("--x", `${Math.round(e.clientX - rect.left)}px`);
    dot.style.setProperty("--y", `${Math.round(e.clientY - rect.top)}px`);
    host.append(dot);
    const cleanup = () => {
      clearTimeout(timer);
      dot.remove();
    };
    const timer = setTimeout(cleanup, 800);
    if (typeof (timer as unknown as { unref?: () => void }).unref === "function") (timer as unknown as { unref: () => void }).unref();
    dot.addEventListener("animationend", cleanup, { once: true });
  }, true);

  let spotRaf = 0;
  let spotHost: HTMLElement | null = null;
  let spotX = 0;
  let spotY = 0;
  document.addEventListener("pointermove", e => {
    if (e.pointerType !== "mouse" || !motionOk() || !(e.target instanceof Element)) return;
    const host = e.target.closest<HTMLElement>(SPOT_TARGET);
    if (!host) return;
    const rect = host.getBoundingClientRect();
    spotHost = host;
    spotX = Math.round(e.clientX - rect.left);
    spotY = Math.round(e.clientY - rect.top);
    if (!spotRaf) {
      spotRaf = requestAnimationFrame(() => {
        spotRaf = 0;
        if (spotHost) {
          spotHost.style.setProperty("--fx-x", `${spotX}px`);
          spotHost.style.setProperty("--fx-y", `${spotY}px`);
        }
      });
    }
  }, { passive: true });
}
