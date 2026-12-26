import { JOULE_PIXELS } from "./joule-pixels";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

/* Sticky Navbar, Theme Persistence & ScrollSpy */
const nav = $("top-nav");
const themeBtn = $<HTMLButtonElement>("theme-toggle");
const themeLabel = $("theme-label");
const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>(".nav-links a[data-nav]"));

function applyTheme(dark: boolean, persist: boolean) {
  document.body.classList.toggle("dark", dark);
  themeLabel.textContent = dark ? "LIGHT" : "DARK";
  if (persist) {
    try {
      window.sessionStorage.setItem("joule-landing-theme", dark ? "dark" : "light");
    } catch {
      /* ignore sessionStorage restrictions */
    }
  }
}

let savedTheme: string | null = null;
try {
  savedTheme = window.sessionStorage.getItem("joule-landing-theme");
} catch {
  savedTheme = null;
}

const initialDark =
  savedTheme === "dark"
    ? true
    : savedTheme === "light"
      ? false
      : !window.matchMedia("(prefers-color-scheme: light)").matches;

applyTheme(initialDark, false);

function syncScroll() {
  nav.classList.toggle("scrolled", window.scrollY > 8);
  if (window.scrollY < 180) {
    for (const link of navLinks) link.classList.remove("active");
  }
}

window.addEventListener("scroll", syncScroll, { passive: true });
syncScroll();

const spyChapters = Array.from(document.querySelectorAll<HTMLElement>("main section.chap[id]"));
if ("IntersectionObserver" in window && navLinks.length > 0) {
  const spyIo = new IntersectionObserver(
    entries => {
      if (window.scrollY < 180) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = entry.target.id;
        for (const link of navLinks) {
          link.classList.toggle("active", link.dataset.nav === id);
        }
      }
    },
    { rootMargin: "-22% 0px -62% 0px", threshold: 0 },
  );
  for (const s of spyChapters) spyIo.observe(s);
}

/* Interactive Colored Pixel-Matrix Joule Canvas (with visibility/offscreen pause) */
const reducedMotionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");
let reducedMotion = reducedMotionMedia.matches;

const jouleCanvas = $<HTMLCanvasElement>("joule-canvas");

type PixelCell = {
  gx: number;
  gy: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  g: number;
  b: number;
  darkR: number;
  darkG: number;
  darkB: number;
  lightFill: string;
  darkFill: string;
  isCore: boolean;
  isCyan: boolean;
};

const PIXEL_COLS = 104;
const PIXEL_ROWS = 70;
const CELL_STEP = 6.5;
const LOGICAL_W = PIXEL_COLS * CELL_STEP;
const LOGICAL_H = PIXEL_ROWS * CELL_STEP;

let redrawCanvasSingleFrame: (() => void) | undefined;
let syncCanvasMotion: (() => void) | undefined;

function buildPixelGrid(): PixelCell[] {
  return JOULE_PIXELS.map(([gx, gy, r, g, b]) => {
    const isCore = r > 175 && g > 165 && b < 115;
    const isCyan = b > r + 24 && g > r + 16;
    let darkR = r;
    let darkG = g;
    let darkB = b;
    if (!isCyan) {
      const maxC = Math.max(r, g, b);
      if (maxC <= 32) {
        darkR = 34; darkG = 42; darkB = 54;
      } else if (maxC < 150) {
        darkR = Math.min(255, Math.round(Math.pow(r / 255, 0.74) * 235 + 18));
        darkG = Math.min(255, Math.round(Math.pow(g / 255, 0.74) * 235 + 18));
        darkB = Math.min(255, Math.round(Math.pow(b / 255, 0.74) * 235 + 18));
      }
    }
    return {
      gx,
      gy,
      x: gx * CELL_STEP,
      y: gy * CELL_STEP,
      vx: 0,
      vy: 0,
      r,
      g,
      b,
      darkR,
      darkG,
      darkB,
      lightFill: `rgb(${r},${g},${b})`,
      darkFill: `rgb(${darkR},${darkG},${darkB})`,
      isCore,
      isCyan,
    };
  });
}

function startPixelEngine(cells: PixelCell[]) {
  const ctx = jouleCanvas.getContext("2d");
  if (!ctx || cells.length === 0) return;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  jouleCanvas.width = LOGICAL_W * dpr;
  jouleCanvas.height = LOGICAL_H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const step = CELL_STEP;
  const block = Math.max(2, step - 1.0);
  let pointerX = -9999;
  let pointerY = -9999;
  let pointerActive = false;
  let pulseTime = -9999;
  let pulseX = LOGICAL_W * 0.5;
  let pulseY = LOGICAL_H * 0.5;
  let rafId: number | undefined;
  let heroVisible = true;
  let pageVisible = !document.hidden;
  let springActive = false;
  let lastRenderAt = -9999;

  const renderFrame = (now: number) => {
    const isDark = document.body.classList.contains("dark");
    const drawBlock = isDark ? Math.max(2, step - 0.65) : block;
    const accentColor = isDark ? "#6fe0a0" : "#0d7148";
    const t = reducedMotion ? 0 : now;
    const sweep = ((t * 0.048) % (PIXEL_COLS + PIXEL_ROWS + 40)) - 20;
    const pulseElapsed = now - pulseTime;
    const pulseRadius = !reducedMotion && pulseElapsed >= 0 && pulseElapsed < 800 ? pulseElapsed * 0.68 : -1;
    const pulseDecay = pulseRadius > 0 ? 1 - pulseElapsed / 800 : 0;
    const pulseMin = Math.max(0, pulseRadius - 38);
    const pulseMax = pulseRadius + 38;
    const pulseMinSq = pulseMin * pulseMin;
    const pulseMaxSq = pulseMax * pulseMax;
    const hoverRadSq = 88 * 88;
    const halfBlock = block * 0.5;
    const coreGlow = reducedMotion ? 0 : Math.round((Math.sin(t * 0.005) * 0.5 + 0.5) * 34);
    let lastFill = "";
    let nextSpringActive = false;

    ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      const sway = reducedMotion ? 0 : Math.sin(t * 0.0024 + c.gx * 0.1 + c.gy * 0.06) * 1.1;
      const homeX = c.gx * step;
      const homeY = c.gy * step;

      let fx = 0;
      let fy = 0;
      let hoverFactor = 0;
      const cx = c.x + halfBlock;
      const cy = c.y + sway + halfBlock;
      if (pointerActive && !reducedMotion) {
        const dx = cx - pointerX;
        const dy = cy - pointerY;
        const distSq = dx * dx + dy * dy;
        if (distSq < hoverRadSq && distSq > 0.0001) {
          const dist = Math.sqrt(distSq);
          const force = (1 - dist / 88) * 4.8;
          fx += (dx / dist) * force - (dy / dist) * force * 0.35;
          fy += (dy / dist) * force + (dx / dist) * force * 0.35;
          hoverFactor = 1 - dist / 88;
        }
      }

      let shockFactor = 0;
      if (pulseRadius > 0) {
        const sdx = cx - pulseX;
        const sdy = cy - pulseY;
        const sdistSq = sdx * sdx + sdy * sdy;
        if (sdistSq >= pulseMinSq && sdistSq <= pulseMaxSq && sdistSq > 0.0001) {
          const sdist = Math.sqrt(sdistSq);
          const band = Math.abs(sdist - pulseRadius);
          if (band < 38) {
            const wave = (1 - band / 38) * pulseDecay;
            fx += (sdx / sdist) * wave * 8.8;
            fy += (sdy / sdist) * wave * 8.8;
            shockFactor = wave;
          }
        }
      }

      if (reducedMotion) {
        c.x = homeX;
        c.y = homeY;
        c.vx = 0;
        c.vy = 0;
      } else {
        c.vx = (c.vx + (homeX - c.x) * 0.14 + fx) * 0.74;
        c.vy = (c.vy + (homeY - c.y) * 0.14 + fy) * 0.74;
        c.x += c.vx;
        c.y += c.vy;
        if (Math.abs(c.vx) + Math.abs(c.vy) > 0.04) nextSpringActive = true;
      }

      const boost = Math.max(hoverFactor * 75, shockFactor * 110);
      let cyanLift = 0;
      if (c.isCyan && !reducedMotion) {
        const glint = Math.max(0, 1 - Math.abs(c.gx + c.gy - sweep) / 8);
        if (glint > 0.1) cyanLift = Math.round(glint * 46);
      }

      let fill: string;
      if (boost <= 1 && cyanLift === 0 && (!c.isCore || coreGlow === 0)) {
        fill = isDark ? c.darkFill : c.lightFill;
      } else {
        let rr = isDark ? c.darkR : c.r;
        let gg = isDark ? c.darkG : c.g;
        let bb = isDark ? c.darkB : c.b;
        if (c.isCore && coreGlow > 0) {
          rr = Math.min(255, rr + coreGlow);
          gg = Math.min(255, gg + coreGlow);
        } else if (cyanLift > 0) {
          gg = Math.min(255, gg + cyanLift);
          bb = Math.min(255, bb + cyanLift);
        }
        if (boost > 1) {
          rr = Math.min(255, Math.round(rr + boost));
          gg = Math.min(255, Math.round(gg + boost));
          bb = Math.min(255, Math.round(bb + boost));
        }
        fill = `rgb(${rr},${gg},${bb})`;
      }

      if (fill !== lastFill) {
        ctx.fillStyle = fill;
        lastFill = fill;
      }
      ctx.fillRect(c.x, c.y + sway, drawBlock, drawBlock);
    }

    springActive = nextSpringActive;
    lastRenderAt = now;

    if (pointerActive && !reducedMotion) {
      ctx.save();
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(pointerX, pointerY, 46, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(pointerX - 7, pointerY);
      ctx.lineTo(pointerX + 7, pointerY);
      ctx.moveTo(pointerX, pointerY - 7);
      ctx.lineTo(pointerX, pointerY + 7);
      ctx.stroke();
      ctx.restore();
    }
  };

  const loop = (now: number) => {
    const pulseActive = !reducedMotion && now - pulseTime >= 0 && now - pulseTime < 850;
    if (pointerActive || pulseActive || springActive || now - lastRenderAt >= 32) {
      renderFrame(now);
    }
    if (!reducedMotion && heroVisible && pageVisible) {
      rafId = window.requestAnimationFrame(loop);
    } else {
      rafId = undefined;
    }
  };

  const syncLoop = () => {
    if (reducedMotion) {
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      renderFrame(performance.now());
      return;
    }
    if (heroVisible && pageVisible) {
      if (rafId === undefined) rafId = window.requestAnimationFrame(loop);
    } else if (rafId !== undefined) {
      window.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  redrawCanvasSingleFrame = () => renderFrame(performance.now());
  syncCanvasMotion = syncLoop;

  const updatePointer = (e: PointerEvent) => {
    const rect = jouleCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointerX = ((e.clientX - rect.left) / rect.width) * LOGICAL_W;
    pointerY = ((e.clientY - rect.top) / rect.height) * LOGICAL_H;
    pointerActive = true;
  };

  jouleCanvas.addEventListener("pointermove", updatePointer);
  jouleCanvas.addEventListener("pointerenter", updatePointer);
  jouleCanvas.addEventListener("pointerleave", () => {
    pointerActive = false;
    pointerX = -9999;
    pointerY = -9999;
    lastRenderAt = -9999;
  });
  jouleCanvas.addEventListener("pointerdown", e => {
    updatePointer(e);
    pulseTime = performance.now();
    pulseX = pointerX;
    pulseY = pointerY;
  });

  if ("IntersectionObserver" in window) {
    const heroIo = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          heroVisible = entry.isIntersecting;
        }
        syncLoop();
      },
      { threshold: 0.02 },
    );
    heroIo.observe(jouleCanvas);
  }

  document.addEventListener("visibilitychange", () => {
    pageVisible = !document.hidden;
    syncLoop();
  });

  syncLoop();
}

const initJoule = () => {
  const cells = buildPixelGrid();
  if (cells.length > 0) startPixelEngine(cells);
};
initJoule();

themeBtn.addEventListener("click", () => {
  const dark = !document.body.classList.contains("dark");
  applyTheme(dark, true);
  redrawCanvasSingleFrame?.();
});

/* Scroll Reveal for Chapters */
const chapters = Array.from(document.querySelectorAll<HTMLElement>("main section.chap"));
if ("IntersectionObserver" in window) {
  for (const s of chapters) s.classList.add("reveal");
  const io = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("in");
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.08 },
  );
  for (const s of chapters) io.observe(s);
}

const animatedSvgs = Array.from(document.querySelectorAll<SVGSVGElement>("svg")).filter(
  svg => svg.querySelector("animate, animateMotion, animateTransform") !== null,
);
const intersectingSvgs = new Set<SVGSVGElement>();

for (const svg of animatedSvgs) {
  svg.pauseAnimations?.();
}

function syncSvgAnimations() {
  const canAnimate = !document.hidden && !reducedMotion;
  for (const svg of animatedSvgs) {
    if (canAnimate && intersectingSvgs.has(svg)) {
      if (svg.animationsPaused?.() !== false) svg.unpauseAnimations?.();
    } else {
      if (svg.animationsPaused?.() !== true) svg.pauseAnimations?.();
    }
  }
}

if ("IntersectionObserver" in window && animatedSvgs.length > 0) {
  const svgIo = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const svg = entry.target as SVGSVGElement;
      if (entry.isIntersecting) {
        intersectingSvgs.add(svg);
      } else {
        intersectingSvgs.delete(svg);
      }
    }
    syncSvgAnimations();
  });
  for (const svg of animatedSvgs) svgIo.observe(svg);
}

document.addEventListener("visibilitychange", syncSvgAnimations);
reducedMotionMedia.addEventListener?.("change", () => {
  reducedMotion = reducedMotionMedia.matches;
  syncCanvasMotion?.();
  syncSvgAnimations();
});
