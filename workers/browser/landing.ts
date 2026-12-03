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
  isCore: boolean;
  isCyan: boolean;
};

const PIXEL_COLS = 104;
const PIXEL_ROWS = 70;
const CELL_STEP = 6.5;
const LOGICAL_W = PIXEL_COLS * CELL_STEP;
const LOGICAL_H = PIXEL_ROWS * CELL_STEP;

let redrawCanvasSingleFrame: (() => void) | undefined;

function buildPixelGrid(): PixelCell[] {
  return JOULE_PIXELS.map(([gx, gy, r, g, b]) => ({
    gx,
    gy,
    x: gx * CELL_STEP,
    y: gy * CELL_STEP,
    vx: 0,
    vy: 0,
    r,
    g,
    b,
    isCore: r > 175 && g > 165 && b < 115,
    isCyan: b > r + 24 && g > r + 16,
  }));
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
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let rafId: number | undefined;
  let heroVisible = true;
  let pageVisible = !document.hidden;

  const renderFrame = (now: number) => {
    const isDark = document.body.classList.contains("dark");
    const drawBlock = isDark ? Math.max(2, step - 0.65) : block;
    const accentColor = isDark ? "#6fe0a0" : "#0d7148";
    const t = reducedMotion ? 0 : now;
    const sweep = ((t * 0.048) % (PIXEL_COLS + PIXEL_ROWS + 40)) - 20;
    const pulseElapsed = now - pulseTime;
    const pulseRadius = !reducedMotion && pulseElapsed >= 0 && pulseElapsed < 800 ? pulseElapsed * 0.68 : -1;

    ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      const sway = reducedMotion ? 0 : Math.sin(t * 0.0024 + c.gx * 0.1 + c.gy * 0.06) * 1.1;
      const homeX = c.gx * step;
      const homeY = c.gy * step + sway;

      let fx = 0;
      let fy = 0;
      let hoverFactor = 0;
      if (pointerActive && !reducedMotion) {
        const cx = c.x + block * 0.5;
        const cy = c.y + block * 0.5;
        const dx = cx - pointerX;
        const dy = cy - pointerY;
        const dist = Math.hypot(dx, dy);
        if (dist < 88 && dist > 0.01) {
          const force = (1 - dist / 88) * 4.8;
          fx += (dx / dist) * force - (dy / dist) * force * 0.35;
          fy += (dy / dist) * force + (dx / dist) * force * 0.35;
          hoverFactor = 1 - dist / 88;
        }
      }

      let shockFactor = 0;
      if (pulseRadius > 0) {
        const cx = c.x + block * 0.5;
        const cy = c.y + block * 0.5;
        const sdx = cx - pulseX;
        const sdy = cy - pulseY;
        const sdist = Math.hypot(sdx, sdy);
        const band = Math.abs(sdist - pulseRadius);
        if (band < 38 && sdist > 0.01) {
          const wave = (1 - band / 38) * (1 - pulseElapsed / 800);
          fx += (sdx / sdist) * wave * 8.8;
          fy += (sdy / sdist) * wave * 8.8;
          shockFactor = wave;
        }
      }

      if (reducedMotion) {
        c.x = homeX;
        c.y = homeY;
      } else {
        c.vx = (c.vx + (homeX - c.x) * 0.14 + fx) * 0.74;
        c.vy = (c.vy + (homeY - c.y) * 0.14 + fy) * 0.74;
        c.x += c.vx;
        c.y += c.vy;
      }

      let rr = c.r;
      let gg = c.g;
      let bb = c.b;

      if (isDark && !c.isCyan) {
        const maxC = Math.max(rr, gg, bb);
        if (maxC <= 32) {
          rr = 34; gg = 42; bb = 54;
        } else if (maxC < 150) {
          rr = Math.min(255, Math.round(Math.pow(rr / 255, 0.74) * 235 + 18));
          gg = Math.min(255, Math.round(Math.pow(gg / 255, 0.74) * 235 + 18));
          bb = Math.min(255, Math.round(Math.pow(bb / 255, 0.74) * 235 + 18));
        }
      }

      if (c.isCore && !reducedMotion) {
        const glow = Math.round((Math.sin(t * 0.005) * 0.5 + 0.5) * 34);
        rr = Math.min(255, rr + glow);
        gg = Math.min(255, gg + glow);
      } else if (c.isCyan && !reducedMotion) {
        const glint = Math.max(0, 1 - Math.abs(c.gx + c.gy - sweep) / 8);
        if (glint > 0.1) {
          const lift = Math.round(glint * 46);
          gg = Math.min(255, gg + lift);
          bb = Math.min(255, bb + lift);
        }
      }

      const boost = Math.max(hoverFactor * 75, shockFactor * 110);
      if (boost > 1) {
        rr = Math.min(255, Math.round(rr + boost));
        gg = Math.min(255, Math.round(gg + boost));
        bb = Math.min(255, Math.round(bb + boost));
      }

      ctx.fillStyle = `rgb(${rr},${gg},${bb})`;
      ctx.fillRect(c.x, c.y, drawBlock, drawBlock);
    }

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
    renderFrame(now);
    if (!reducedMotion && heroVisible && pageVisible) {
      rafId = window.requestAnimationFrame(loop);
    } else {
      rafId = undefined;
    }
  };

  const syncLoop = () => {
    if (reducedMotion) {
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
