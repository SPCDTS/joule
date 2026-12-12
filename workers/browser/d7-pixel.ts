import { JOULE_PIXELS } from "../../site/joule-pixels";

const PIXEL_COLS = 104;
const PIXEL_ROWS = 70;
const CELL_STEP = 6.5;
const LOGICAL_W = PIXEL_COLS * CELL_STEP;
const LOGICAL_H = PIXEL_ROWS * CELL_STEP;

interface PixelCell {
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
}

export interface JoulePixelHandle {
  redraw(): void;
  dispose(): void;
}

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
        darkR = 34;
        darkG = 42;
        darkB = 54;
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

function startPixelEngine(canvas: HTMLCanvasElement, cells: PixelCell[]): JoulePixelHandle {
  const ctx = canvas.getContext("2d");
  if (!ctx || cells.length === 0) return { redraw() {}, dispose() {} };
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = LOGICAL_W * dpr;
  canvas.height = LOGICAL_H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const step = CELL_STEP;
  const block = Math.max(2, step - 1);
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
  let disposed = false;

  const renderFrame = (now: number) => {
    const isDark = document.body.classList.contains("dark");
    const isEnergized = document.body.classList.contains("in-module");
    const drawBlock = isDark ? Math.max(2, step - (isEnergized ? 0.18 : 0.65)) : block;
    const accentColor = isDark ? "#07bbd1" : "#0d7148";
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
    const energizedLift = isEnergized ? 26 : 0;
    const coreGlow = isEnergized
      ? (reducedMotion ? 42 : 28 + Math.round((Math.sin(t * 6e-3) * 0.5 + 0.5) * 34))
      : (reducedMotion ? 0 : Math.round((Math.sin(t * 5e-3) * 0.5 + 0.5) * 34));
    let lastFill = "";
    ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      const sway = reducedMotion ? 0 : Math.sin(t * 24e-4 + c.gx * 0.1 + c.gy * 0.06) * 1.1;
      const homeX = c.gx * step;
      const homeY = c.gy * step + sway;
      let fx = 0;
      let fy = 0;
      let hoverFactor = 0;
      const cx = c.x + halfBlock;
      const cy = c.y + halfBlock;
      if (pointerActive && !reducedMotion) {
        const dx = cx - pointerX;
        const dy = cy - pointerY;
        const distSq = dx * dx + dy * dy;
        if (distSq < hoverRadSq && distSq > 1e-4) {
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
        if (sdistSq >= pulseMinSq && sdistSq <= pulseMaxSq && sdistSq > 1e-4) {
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
      } else {
        c.vx = (c.vx + (homeX - c.x) * 0.14 + fx) * 0.74;
        c.vy = (c.vy + (homeY - c.y) * 0.14 + fy) * 0.74;
        c.x += c.vx;
        c.y += c.vy;
      }
      const boost = Math.max(hoverFactor * 75, shockFactor * 110);
      let cyanLift = 0;
      if (c.isCyan && !reducedMotion) {
        const glint = Math.max(0, 1 - Math.abs(c.gx + c.gy - sweep) / 8);
        if (glint > 0.1) cyanLift = Math.round(glint * 46);
      }
      let fill: string;
      if (!isEnergized && boost <= 1 && cyanLift === 0 && (!c.isCore || coreGlow === 0)) {
        fill = isDark ? c.darkFill : c.lightFill;
      } else {
        let rr = isDark ? c.darkR : c.r;
        let gg = isDark ? c.darkG : c.g;
        let bb = isDark ? c.darkB : c.b;
        if (energizedLift > 0) {
          rr = Math.min(255, rr + energizedLift);
          gg = Math.min(255, gg + energizedLift + (c.isCyan ? 16 : 0));
          bb = Math.min(255, bb + energizedLift + (c.isCyan ? 22 : 0));
        }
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
    if (disposed) return;
    renderFrame(now);
    if (!reducedMotion && heroVisible && pageVisible) {
      rafId = window.requestAnimationFrame(loop);
    } else {
      rafId = undefined;
    }
  };

  const syncLoop = () => {
    if (disposed) return;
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

  const updatePointer = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointerX = ((e.clientX - rect.left) / rect.width) * LOGICAL_W;
    pointerY = ((e.clientY - rect.top) / rect.height) * LOGICAL_H;
    pointerActive = true;
  };
  const onPointerLeave = () => {
    pointerActive = false;
    pointerX = -9999;
    pointerY = -9999;
  };
  const onPointerDown = (e: PointerEvent) => {
    updatePointer(e);
    pulseTime = performance.now();
    pulseX = pointerX;
    pulseY = pointerY;
  };
  const onVisibilityChange = () => {
    pageVisible = !document.hidden;
    syncLoop();
  };
  canvas.addEventListener("pointermove", updatePointer);
  canvas.addEventListener("pointerenter", updatePointer);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  let heroIo: IntersectionObserver | undefined;
  if ("IntersectionObserver" in window) {
    heroIo = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) heroVisible = entry.isIntersecting;
        syncLoop();
      },
      { threshold: 0.02 }
    );
    heroIo.observe(canvas);
  }
  syncLoop();
  return {
    redraw: () => {
      if (!disposed) renderFrame(performance.now());
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      canvas.removeEventListener("pointermove", updatePointer);
      canvas.removeEventListener("pointerenter", updatePointer);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      heroIo?.disconnect();
    },
  };
}

export function mountJoulePixels(canvas: HTMLCanvasElement): JoulePixelHandle {
  const cells = buildPixelGrid();
  if (cells.length === 0) return { redraw() {}, dispose() {} };
  return startPixelEngine(canvas, cells);
}
