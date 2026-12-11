const reduce = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const activeCounts = new WeakMap<HTMLElement, number>();
let countGen = 0;

export const motionOk = () =>
  typeof document.body.animate === "function" && !reduce?.matches;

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

let swapGen = 0;

/** Run a theme switch wrapped in a circular View Transition when supported. */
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

/** Morph between console views using View Transitions on the main pane and nav glow. */
export function swapView(update: () => void): Promise<void> {
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { updateCallbackDone: Promise<void>; finished: Promise<void> };
  };
  if (typeof doc.startViewTransition !== "function" || !motionOk()) {
    update();
    return Promise.resolve();
  }
  const id = ++swapGen;
  const root = document.documentElement;
  root.classList.add("fx-swap");
  const t = doc.startViewTransition(update);
  void t.finished.finally(() => {
    if (id === swapGen) root.classList.remove("fx-swap");
  });
  return t.updateCallbackDone;
}
