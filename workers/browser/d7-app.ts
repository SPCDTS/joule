import { isCommit, type AdminSession } from "./api";
import {
  alignChatStreamAfterResize,
  ensureModuleAssetsLoaded,
  escapeHtml,
  fmtSec,
  loadModuleRenderer,
  MODULE_SUBTABS,
  pinChatStreamToBottom,
  prefetchModule,
  setHtml,
  type ModCtx,
  type ModuleCommandMutator,
  type ModuleRenderer,
} from "./d7-modules";
import type { JoulePixelHandle } from "./d7-pixel";
import { CHAT_16, createInitialState } from "./d7-state";
import { createD7Sync, type D7SyncController } from "./d7-sync";

type Rgb = readonly [number, number, number];
type HealthTone = "ready" | "unconfigured" | "degraded";
type DockPort = "top-left" | "top-right" | "bottom-left" | "bottom-right" | "bottom-center" | "left-center" | "right-center";

const isScrollableOverflow = (value: string): boolean => value === "auto" || value === "scroll" || value === "overlay";

interface Point {
  x: number;
  y: number;
}

interface PolylineSampler {
  pts: Point[];
  total: number;
  atDist(dist: number): Point;
}

export interface ScreenRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PortalSvgPool {
  glow: SVGPathElement;
  path: SVGPathElement;
  padStart: SVGRectElement;
  padEnd: SVGRectElement;
  vias: SVGRectElement[];
  visible: boolean;
  tone: string;
  d: string;
}

export function rectFromCenter(cx: number, cy: number, width: number, height: number): ScreenRect {
  const hw = width * 0.5;
  const hh = height * 0.5;
  return { left: cx - hw, right: cx + hw, top: cy - hh, bottom: cy + hh, width, height };
}

export function computeJouleDockBadgePlacement(
  jRect: ScreenRect,
  badgeW: number,
  badgeH: number,
  activeModule: string,
  port: DockPort,
  viewW: number,
  viewH: number,
): Point {
  const jcy = jRect.top + jRect.height * 0.5;
  let bx: number;
  if (activeModule === "chat" && port === "top-right") {
    bx = Math.max(2, Math.round(jRect.left - badgeW - 2));
  } else if (port.includes("left")) {
    bx = Math.max(2, Math.round(jRect.left - badgeW + 2));
  } else if (port.includes("right")) {
    bx = Math.min(viewW - badgeW - 2, Math.round(jRect.right - 2));
  } else {
    bx = Math.min(viewW - badgeW - 4, Math.round(jRect.right + 2));
  }
  const by = Math.round(Math.max(4, Math.min(viewH - badgeH - 4, jcy - badgeH * 0.5)));
  return { x: bx, y: by };
}

export function hidePortalSvgPool(svg: SVGSVGElement, pool: PortalSvgPool | null): void {
  if (pool) {
    if (pool.visible) {
      svg.style.opacity = "0";
      pool.visible = false;
    }
  } else if (svg.style.opacity !== "0") {
    svg.style.opacity = "0";
  }
}

export function syncPortalSvgPool(
  svg: SVGSVGElement,
  pool: PortalSvgPool | null,
  pts: Point[],
  d: string,
  toneCls: string,
  createSvgEl: <K extends "path" | "rect">(tag: K) => SVGElementTagNameMap[K],
): PortalSvgPool {
  let cur = pool;
  if (!cur) {
    const glow = createSvgEl("path");
    glow.setAttribute("class", "tether-glow");
    const path = createSvgEl("path");
    path.setAttribute("class", "tether-path");
    const via0 = createSvgEl("rect");
    via0.setAttribute("width", "3");
    via0.setAttribute("height", "3");
    via0.setAttribute("class", "tether-via");
    via0.style.display = "none";
    const via1 = createSvgEl("rect");
    via1.setAttribute("width", "3");
    via1.setAttribute("height", "3");
    via1.setAttribute("class", "tether-via");
    via1.style.display = "none";
    const padStart = createSvgEl("rect");
    padStart.setAttribute("width", "5");
    padStart.setAttribute("height", "5");
    padStart.setAttribute("class", "tether-pad");
    const padEnd = createSvgEl("rect");
    padEnd.setAttribute("width", "5");
    padEnd.setAttribute("height", "5");
    padEnd.setAttribute("class", "tether-pad");
    svg.replaceChildren(glow, path, via0, via1, padStart, padEnd);
    cur = { glow, path, padStart, padEnd, vias: [via0, via1], visible: false, tone: "", d: "" };
  }
  if (!cur.visible) {
    svg.style.opacity = "1";
    cur.visible = true;
  }
  const viaCount = Math.max(0, pts.length - 2);
  while (cur.vias.length < viaCount) {
    const via = createSvgEl("rect");
    via.setAttribute("width", "3");
    via.setAttribute("height", "3");
    via.setAttribute("class", cur.tone ? `tether-via ${cur.tone}` : "tether-via");
    svg.insertBefore(via, cur.padStart);
    cur.vias.push(via);
  }
  if (cur.tone !== toneCls) {
    const applyTone = (el: SVGElement, baseCls: string) => {
      el.setAttribute("class", toneCls ? `${baseCls} ${toneCls}` : baseCls);
    };
    applyTone(cur.glow, "tether-glow");
    applyTone(cur.path, "tether-path");
    applyTone(cur.padStart, "tether-pad");
    applyTone(cur.padEnd, "tether-pad");
    for (let i = 0; i < cur.vias.length; i++) applyTone(cur.vias[i]!, "tether-via");
    cur.tone = toneCls;
  }
  if (cur.d !== d) {
    cur.glow.setAttribute("d", d);
    cur.path.setAttribute("d", d);
    cur.d = d;
  }
  for (let i = 0; i < cur.vias.length; i++) {
    const via = cur.vias[i]!;
    if (i < viaCount) {
      const pt = pts[i + 1]!;
      if (via.style.display === "none") via.style.display = "";
      via.setAttribute("x", (pt.x - 1.5).toFixed(1));
      via.setAttribute("y", (pt.y - 1.5).toFixed(1));
    } else if (via.style.display !== "none") {
      via.style.display = "none";
    }
  }
  const pStart = pts[0]!;
  const pEnd = pts[pts.length - 1]!;
  cur.padStart.setAttribute("x", (pStart.x - 2.5).toFixed(1));
  cur.padStart.setAttribute("y", (pStart.y - 2.5).toFixed(1));
  cur.padEnd.setAttribute("x", (pEnd.x - 2.5).toFixed(1));
  cur.padEnd.setAttribute("y", (pEnd.y - 2.5).toFixed(1));
  return cur;
}

interface EdgeRecord {
  id: string;
  group: SVGGElement;
  base: SVGPathElement;
  glow: SVGPathElement;
  vias: SVGGElement;
  socketCore: SVGRectElement;
  socketNode: SVGRectElement;
  sampler: PolylineSampler | null;
  totalLen: number;
  objW: number;
  objOffsetY: number;
  brightTimer: number;
  sweepT: number;
}

interface AmbientSpark {
  wx: number;
  wy: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface Shockwave {
  wx: number;
  wy: number;
  life: number;
  maxLife: number;
  maxRadius: number;
  color: string;
}

interface RequestPulse {
  nodeId: string;
  elapsed: number;
  duration: number;
  dir: "toNode" | "toCore";
  color: string;
  fizzleAt: number | null;
  onArrive: (() => void) | null;
}

interface PortalPulse {
  elapsed: number;
  duration: number;
  dir: "toPortal" | "toStage";
  color: string;
  onArrive: (() => void) | null;
}

interface MorphParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  tx: number;
  ty: number;
  r: number;
  g: number;
  b: number;
  size: number;
  delay: number;
  stiffness: number;
  damping: number;
}

interface BurstParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  r: number;
  g: number;
  b: number;
  size: number;
}

interface SpringCounter {
  el: HTMLElement;
  val: number;
  vel: number;
  target: number;
  elapsed: number;
  format: (v: number) => string;
}

interface StageRigMetrics {
  id: string;
  shiftY: number;
  restStageCenter: Point;
  restPortCenter: Point;
  restPortSize: { width: number; height: number };
  restPortOffset: Point;
  hubStartScreen: Point;
  settled: boolean;
}

interface MobileHubSnapshot {
  id: string;
  joule: { x: number; y: number; scale: number };
  icon: Point;
  vx: number;
  vy: number;
}

interface RigDockLayout {
  port: DockPort;
  pocket: { notched: boolean; margin: number; pw: number; ph: number; chamfer: number };
  arrow: string;
  targetScale: number;
  iconUx: number;
  iconUy: number;
  ux: number;
  uy: number;
  joule: Point;
  icon: { x: number; y: number; stageX: number; stageY: number; size: number };
  bay: {
    bw: number;
    bh: number;
    indentX: number;
    topBandH: number;
    tailBandH: number;
    footH: number;
    mobHeadH: number;
    mobFootH: number;
    turretW: number;
    turretGap: number;
    hasTailBand: boolean;
  };
}

declare global {
  interface Window {
    __fps?: number;
  }
}

export interface BootD7AppOptions {
  session?: AdminSession;
  justUnlocked?: boolean;
  pixelPromise?: Promise<JoulePixelHandle | null> | null;
}

export function bootD7App(opts: BootD7AppOptions = {}): void {
  const DPR = Math.min(2, window.devicePixelRatio || 1);
  const MAX_AMBIENT_PARTICLES = 260;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reducedMotion = reducedQuery.matches;
  window.__fps = 0;

  /* ---------------- Shared Joule Pixel Palette & 32x32 Sprites ---------------- */
  const SPRITE_SIZE = 32;
  const PAL: Record<string, Rgb | null> = {
    ".": null,
    K: [18, 22, 28],
    O: [34, 42, 54],
    D: [46, 56, 70],
    M: [78, 88, 104],
    S: [136, 148, 170],
    W: [246, 245, 238],
    F: [168, 172, 184],
    C: [7, 187, 209],
    B: [13, 124, 144],
    L: [168, 254, 255],
    G: [38, 214, 232],
    E: [15, 118, 142],
    Y: [252, 223, 0],
    A: [214, 134, 18],
    N: [255, 148, 56],
    P: [198, 52, 138],
    H: [244, 128, 198],
    V: [148, 82, 255],
    R: [255, 90, 54],
    U: [146, 28, 22],
  };

  const SPRITES: Record<string, string[]> = {
    model: [
      "..OO........................OO..",
      ".OSSOO........Y...........OOSSO.",
      ".OSMMMO......YLY.........OMMMSO.",
      ".OSDDDMOO.....L........OOMDDDSO.",
      "..ODDDDMMO....C.......OMMDDDO...",
      "...ODDDDM.L..OCO..L..MDDDDDO....",
      "....OOOO..L.OCCCO.L...OOOOO.....",
      ".........L.OCLLCCO.L............",
      "....L.....OCLLWLLCO.....L.......",
      "..CC.L...OCLWWYWWLCO...L.CC.....",
      "......V.OCLWYYYYYWLCO.V.........",
      ".YY....OCLWYYWWYYWWLCO....YY....",
      ".AA...OCLLWYYWWYYYWWLCO...AA....",
      ".....OCLLWWYYYYYYYYWWLCO........",
      ".....OCBBBBYYYYYYBBBBCCO........",
      "....C.OCBBBBYYYYBBBBCO.C........",
      "....C.OCBBBYYYYYYBBBCO.C........",
      ".....OCBBBBYYYYYYBBBBCCO........",
      ".YY..OCLLWWYYYYYYYYWWLCO..YY....",
      ".AA...OCLLWYYYYYYWWWLCO...AA....",
      ".......OCLWYYYYYYWWLCO..........",
      "......V.OCLWWYYWWWLCO.V.........",
      "..CC.L...OCLLWWLLLCO...L.CC.....",
      ".........L.OCCLLCCO.L...........",
      "....OOOO..L.OCCCO.L...OOOOO.....",
      "...OMDDDM.L..OCO..L..OMDDDSO....",
      "..ODDDDMOO....C.......OOMDDDO...",
      ".OSDDDMOO.....L........OOMDDDSO.",
      ".OSMMMO......YLY.........OMMMSO.",
      ".OSSOO........Y...........OOSSO.",
      "..OO........................OO..",
      "................................",
    ],
    memory: [
      "...............L................",
      "........G.....GYG.....C.........",
      ".......GLG.....G.....CLC........",
      "........G......C......C.........",
      "..........OOOOOOOOOO............",
      "........OOHHHHHHHHHHOO..........",
      ".......OHHWWPPPPPPWWHHO.........",
      "......OHPWWPPPPPPPPWWPHO........",
      "..LL..OHPPPHHPPPPHHPPPHO........",
      ".LLCC.OHPPHHHPKKPHHHPPHO....LL..",
      ".LCCBBOHPPPPPPOOPPPPPPHOBBBCCCL.",
      "OOOCCBBOHPPPPHHPHHPPPPHOBBCCCCO.",
      "..OCCCBBOPPHPPPPPPPPHPOBBCCCOO..",
      "....OCCCBBOPPPPPPPPPOBBCCCOO....",
      ".....OOCCCBBBBBBBBBBCCCOOO......",
      ".......OOOOCCCCCCCCOOOO.........",
      "..........BCCCCCCCCB............",
      "...........BLLCCLLB.............",
      "............BCCCCB..............",
      ".............BBBB...............",
      ".........OOOOOOOOOOOO...........",
      "........OSSSSSSSSSSSSO..........",
      ".......OSMMMMGGGGMMMMDO.........",
      "......OSDDDDDDDDDDDDDDDO........",
      "......OOOOOOOOOOOOOOOOOO........",
      ".......OMMMCCCMMMCCCMMO.........",
      "......OOOOOOOOOOOOOOOOOO........",
      "........OOOOOOOOOOOOOO..........",
      ".......ODDDDDDDDDDDDDDO.........",
      ".......OOOOOOOOOOOOOOOO.........",
      "................................",
      "................................",
    ],
    events: [
      "...................OO....OO.....",
      "..................OSSO..OSSO....",
      "...........LL.....OSWOOOOOWSO...",
      "..........LCC.....OSWWWWWWWWSO..",
      "......LL...CC....OSWCCCCCCWSO...",
      ".....LCC..YY.....OSWWCCCCWWSO...",
      "....LCC...YYW....OSWWWWWWWWSO...",
      "....CC...YWWY.....OOOOOOOOOO....",
      ".........YYW....................",
      "....OO..YY.......CC.............",
      "...OSSO.Y.......LCC.............",
      "..OSMMO........LCC..............",
      "..OSDMOO.......CC...............",
      "..OSDMMMO.......................",
      "..OSDDMMMSO.....................",
      "..OSDDDMMMSOO...................",
      "..OSDDDDMMMMSOO.................",
      "...OSDDDDDMMMMSOO...............",
      "...OOSDDDDDMMMMMOO..............",
      "....OOSDDDDDMMMMMOO.............",
      ".....OOSDDDDDDMMMO..............",
      "......OOSSDDDDDDO...............",
      "........OOSSSSSO................",
      ".........OOOOOOO................",
      "..........OYYO..................",
      ".........ODDDDO.................",
      "........OMMMMMMO................",
      ".......ODDDDDDDDO...............",
      "......OOOOOOOOOOOO..............",
      "................................",
      "................................",
      "................................",
    ],
    cron: [
      "..............CC................",
      ".....OOOOO...CLLC...OOOOO.......",
      "...OOYYYYYOO.C..C.OOYYYYYOO.....",
      "..OYYWWWWYYO..OO..OYYWWWWYYO....",
      "..OYYAAAANNO.OSSO.OYYAAAANNO....",
      "...OOOOOOOO..OSSO..OOOOOOOO.....",
      ".......OOOOOOOOOOOOOO...........",
      ".....OOSSSSSSSSSSSSSSOO.........",
      "....OSSWWWWWWWWWWWWWWSSO........",
      ".OO.OSWWWWWWWKKWWWWWWWSO.OO.....",
      "OSSOOOWWWWWWWKKWWWWWWWOOSSO.....",
      "OSCCSSWWWWWWWKKWWWWWWWSSCCO.....",
      "OSSSSOWWWWWWWKKWWWWWWWOOSSO.....",
      ".OO.OSWWWWWWWGGKKKKWWWSO.OO.....",
      "....OSWWWWWWWGGWWWWWWWSO........",
      ".OO.OSWWWWWWWWWWWWWWWWSO.OO.....",
      "OSSOOOWWWWWWWWWWWWWWWWOOSSO.....",
      "OSCCSSWWWWWWWWWWWWWWWWSSCCO.....",
      "OSSSSOOWWWWWWWWWWWWWWOSSSSO.....",
      ".OO..OOSWWWWWWWWWWWWWSOO.OO.....",
      "......OOMMMMMMMMMMMMOO..........",
      ".......OOOOOOOOOOOOOO...........",
      "......OO............OO..........",
      ".....OYYO..........OYYO.........",
      ".....OAAO..........OAAO.........",
      "......OO............OO..........",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    sandbox: [
      "..............GG................",
      ".......LL....GGGG....YY.........",
      ".....OOOOOOOOOOOOOO..AA.........",
      "....OCCCCCCCCCCCCCCO............",
      "....OCKKKKKKKKKKKKCO............",
      "....OCKGGKKKKKKKKKCO...CC.......",
      "....OCKKKGGKKKKKKKCO..CLLC......",
      "....OCKKKKKGGKKKKKCO...CC.......",
      "....OCKKKGGKKKKKKKCO............",
      "....OCKGGKKKKKKKKKCO............",
      "....OCKKKKKGGGGGGKCO............",
      "....OCKKKKKKKKKKKKCO............",
      "....OCCCCCCCCCCCCCCO............",
      ".....BLLLLLLLLLLLLB.............",
      "......BCCCCCCCCCCB..............",
      ".......BBBBBBBBBB...............",
      "....OOOOOOOOOOOOOOOOOO..........",
      "...OSSSSSSSSSSSSSSSSSSO.........",
      "..OSDDDDDDDDDDDDDDDDDDSO........",
      "..OSOOOOOOOOOOOOOOOOOOSO........",
      "..OSMMMMMMMMMMMMMMMMMMSO........",
      "..OSMMGGMMWWMMCCMMGGMMSO........",
      "..OSMMMMMMMMMMMMMMMMMMSO........",
      "..OSDDDDDDDDDDDDDDDDDDSO........",
      "..OSMMMMMMMMMMMMMMMMMMSO........",
      "..OSDDDDDDDDDDDDDDDDDDSO........",
      "...OOOOOOOOOOOOOOOOOOOO.........",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    mcp: [
      "........YYYY........YYYY........",
      "........YWWY...LL...YWWY........",
      "........YAAY..LCCL..YAAY........",
      "........YAAY.LCWWCL.YAAY........",
      "........YAAY..LCCL..YAAY........",
      "........YAAY...VV...YAAY........",
      "........YAAY...LL...YAAY........",
      "......OOOOOOOOOOOOOOOOOOOO......",
      ".....OSSSSSSSSSSSSSSSSSSSSO.....",
      ".....OSDDDDDDDDDDDDDDDDDDSO.....",
      ".....OSMMOOOOOOOOOOOOOOMMSO.....",
      ".....OSMMOHHHHHHHHHHHHOMMSO.....",
      ".....OSMMOHPPPPPPPPPPHOMMSO.....",
      ".....OSMMOHPPPLLLLPPPHOMMSO.....",
      ".....OSMMOHPPPPPPPPPPPHOMMSO....",
      ".....OSMMOOOOOOOOOOOOOOMMSO.....",
      ".....OSDDDDGGGGGGGGGGDDDDSO.....",
      ".....OSMMMMMMMMMMMMMMMMMMSO.....",
      "......OOOOOOOOOOOOOOOOOOOO......",
      "........OSDDDDDDDDDDDDSO........",
      "........OMMMMMMMMMMMMMMO........",
      ".........ODDDDDDDDDDDDO.........",
      "..........OOOOOOOOOOOO..........",
      ".............OSSSSO.............",
      ".............OMMMMO.............",
      ".............ODDDDO.............",
      ".............OMMMMO.............",
      ".............ODDDDO.............",
      "..............OOOO..............",
      "................................",
      "................................",
      "................................",
    ],
    usage: [
      "................Y...............",
      ".......C.......YLY......G.......",
      "......CLC.......Y......GLG......",
      ".......C.......OOO......G.......",
      "..............OLLLO.............",
      "..............OCLLO.......O.....",
      "........O.....OCCCO......OYO....",
      ".......OYO....OCCCO......OYO....",
      ".......OCO....OPPPO......OGO....",
      "..O....OCO....OHPPO......OGO....",
      ".OGO...OCO....OHPPO......OCO....",
      ".OGO...OCO....OPPPO......OCO....",
      ".OGO...OCC....OCCCO..O...OCO....",
      ".OEO...OCO....OCCCO.OYO..OCO....",
      ".OEO...OCC....OPPPO.OYO..OCO....",
      ".OEO...OCO....OHPPO.OAO..OGO....",
      ".OGO...OCO....OHPPO.OAO..OGO....",
      ".OGO...OBO....OPPPO.OYO..OEO....",
      ".OEO...OBO....OBBBO.OAO..OEO....",
      ".OEO...OBO....OBBBO.OAO..OEO....",
      "OOOOOO.OOO....OOOOO.OOO..OOOO...",
      "OSSSSSSSSSSSSSSSSSSSSSSSSSSSSO..",
      "OSDDDDDDDDDDDDDDDDDDDDDDDDDDSO..",
      "OSMMGGMMWWMMCCMMYYMMGGMMWWMMDO..",
      "ODDDDDDDDDDDDDDDDDDDDDDDDDDDDO..",
      "OOOOOOOOOOOOOOOOOOOOOOOOOOOOOO..",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    proposals: [
      "...............Y................",
      "..............YLY...............",
      ".OOOO..........Y.........OOOO...",
      "OSSSSO....OOOOOOOOOO....OSSSSO..",
      "OSWWWSOO.OSSSSSSSSSSO..OOSWWWSO.",
      "OSWWWWSSOSDDDDDDDDDDSOOSSWWWWSO.",
      "OSMMWWWSOSDMMYYYYMMDSOOSWWWMMSO.",
      ".OSMMMMSOSDMYYAAYYMDSOOSMMMMSO..",
      ".ODMMMMSOSDMYWWWWYMDSOOSMMMMDO..",
      "..ODDMMSOSDMYYYYYYMDSOOSMMMDDO..",
      "...ODMMSOSDMMYYYYMMDSOOSMMDO....",
      "....ODMSOSDDDDDDDDDDSOOSMDO.....",
      ".....OO.OSDMMYYYYMMDSO..OO......",
      "........OSDMYYWWYYMDSO..........",
      "........OSDMYYKKYYMDSO..........",
      "........OSDMMYKKYMMDSO..........",
      ".........OSDDYYYYDDSO...........",
      ".........OSDDDDDDDDSO...........",
      "..........OSDDDDDDSO............",
      "...........OSDDDDSO.............",
      "............OSSSSO..............",
      ".............OOOO...............",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
    qq: [
      "............L...................",
      "...........CLC..................",
      "............O.........OOOOOOOOO.",
      "............O........OWWWWWWWWWO",
      "........OOOOOOOO.....OWWCCCCCCWO",
      "......OODDDDDDDDOO...OWWCCCCCCWO",
      ".....ODDDDDDDDDDDDO..OWWWWWWWWWO",
      "....ODDDKKKKKKKKDDDO.OOOWWWOOOO.",
      "....ODDKCCLLLLCCKDDO..OWO.......",
      "....ODDKCLCCCCLCKDDO............",
      "....ODDDKKKKKKKKDDDO............",
      "....ODDDDDYYYYDDDDDO............",
      ".....ODDDYYAAYYDDDO.............",
      "...OOPPPPPPPPPPPPPPOO...........",
      "..OPPHHHHHHHHHHHHHPPO...........",
      "..OPPODWWWWWWWWWWDOO............",
      ".OSSOODWWWWWWWWWWDOSSO..........",
      ".OSSOODWWWWWWWWWWDOSSO..........",
      ".ODDOODWWWWWWWWWWDOODDO.........",
      "..OO.ODWWWWWWWWWWDO.OO..........",
      ".....ODWWWWWWWWWWDO.............",
      "......ODDDDDDDDDDO..............",
      ".......OOOOOOOOOO...............",
      "......OYYO....OYYO..............",
      "......OAAO....OAAO..............",
      ".......OO......OO...............",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
      "................................",
    ],
  };

  for (const rows of Object.values(SPRITES)) {
    for (let i = 0; i < SPRITE_SIZE; i++) {
      const r = rows[i] ?? "";
      if (r.length < SPRITE_SIZE) rows[i] = r.padEnd(SPRITE_SIZE, ".");
      else if (r.length > SPRITE_SIZE) rows[i] = r.slice(0, SPRITE_SIZE);
    }
  }

  const SHIELD_12 = [
    "..OOOOOOOO..",
    ".OSSSSSSSSO.",
    ".OSGGGGGGSO.",
    ".OSGLLLLGSO.",
    ".OSGGGGGGSO.",
    ".OSGGGGGGSO.",
    ".OSGEGGGESO.",
    "..OSGGGGSO..",
    "..OSGEGGSO..",
    "...OSGGSO...",
    "....OSSO....",
    ".....OO.....",
  ];

  const MODULE_THEMES: Record<string, { accent: string; soft: string; line: string; ink: string }> = {
    hub: { accent: "#07bbd1", soft: "rgba(7, 187, 209, 0.14)", line: "rgba(7, 187, 209, 0.38)", ink: "#06090e" },
    chat: { accent: "#07bbd1", soft: "rgba(7, 187, 209, 0.14)", line: "rgba(7, 187, 209, 0.38)", ink: "#06090e" },
    qq: { accent: "#07bbd1", soft: "rgba(7, 187, 209, 0.14)", line: "rgba(7, 187, 209, 0.38)", ink: "#06090e" },
    model: { accent: "#fcdf00", soft: "rgba(252, 223, 0, 0.14)", line: "rgba(252, 223, 0, 0.4)", ink: "#080a0f" },
    memory: { accent: "#e85da8", soft: "rgba(232, 93, 168, 0.14)", line: "rgba(232, 93, 168, 0.4)", ink: "#08060c" },
    events: { accent: "#38bdf8", soft: "rgba(56, 189, 248, 0.14)", line: "rgba(56, 189, 248, 0.38)", ink: "#06090e" },
    cron: { accent: "#fcdf00", soft: "rgba(252, 223, 0, 0.14)", line: "rgba(252, 223, 0, 0.4)", ink: "#080a0f" },
    sandbox: { accent: "#07bbd1", soft: "rgba(7, 187, 209, 0.14)", line: "rgba(7, 187, 209, 0.38)", ink: "#06090e" },
    mcp: { accent: "#d95bb0", soft: "rgba(217, 91, 176, 0.14)", line: "rgba(217, 91, 176, 0.4)", ink: "#08060c" },
    usage: { accent: "#07bbd1", soft: "rgba(7, 187, 209, 0.14)", line: "rgba(7, 187, 209, 0.38)", ink: "#06090e" },
    proposals: { accent: "#fcdf00", soft: "rgba(252, 223, 0, 0.14)", line: "rgba(252, 223, 0, 0.4)", ink: "#080a0f" },
    diag: { accent: "#38bdf8", soft: "rgba(56, 189, 248, 0.14)", line: "rgba(56, 189, 248, 0.38)", ink: "#06090e" },
  };

  let faultMix = 0;
  let activeModule: string | null = null;
  let diveFocusId: string | null = null;
  let diveClock = 0;
  let diveTarget = 0;
  let cronInterval: ReturnType<typeof setInterval> | null = null;
  let stageSpriteScreenAnchor: Point | null = null;
  let stageRigMetrics: StageRigMetrics | null = null;
  let stageMiniSpriteEl: HTMLElement | null = null;
  let mobileHubSnapshot: MobileHubSnapshot | null = null;
  let dockBadgeSize: { width: number; height: number } | null = null;
  let dockBadgeSizeKey = "";
  const moduleReplies: Record<string, string> = {};

  const state = createInitialState();
  const isFault = () => state.qqHealth === "degraded";

  function getActiveTheme(id = activeModule || "hub") {
    return MODULE_THEMES[id] ?? MODULE_THEMES.hub!;
  }
  function getActiveThemeColor(id = activeModule || "hub"): string {
    return getActiveTheme(id).accent;
  }
  function applyThemeVars(id = activeModule || "hub"): void {
    const t = getActiveTheme(id);
    const s = document.documentElement.style;
    s.setProperty("--accent", t.accent);
    s.setProperty("--accent-soft", t.soft);
    s.setProperty("--accent-line", t.line);
    s.setProperty("--accent-ink", t.ink);
  }

  /* ---------------- Core Joule Pixel Canvas ---------------- */
  const jouleCanvas = document.getElementById("joule-canvas") as HTMLCanvasElement | null;
  let pixelHandle: JoulePixelHandle | null = null;
  if (opts.pixelPromise) {
    void opts.pixelPromise.then((h) => {
      pixelHandle = h;
      pixelHandle?.redraw();
    });
  } else if (jouleCanvas) {
    void import("./d7-pixel").then(({ mountJoulePixels }) => {
      pixelHandle = mountJoulePixels(jouleCanvas);
      pixelHandle.redraw();
    });
  }

  const NODES = [
    { id: "qq", x: -370, y: -205, title: "IM" },
    { id: "model", x: 0, y: -285, title: "模型" },
    { id: "memory", x: 370, y: -205, title: "记忆" },
    { id: "events", x: 470, y: -10, title: "事件源" },
    { id: "cron", x: 400, y: 195, title: "定时任务" },
    { id: "sandbox", x: 185, y: 295, title: "沙箱" },
    { id: "mcp", x: -185, y: 295, title: "MCP" },
    { id: "usage", x: -400, y: 195, title: "用量" },
    { id: "proposals", x: -470, y: -10, title: "提案" },
  ];

  const PANELS = [
    { id: "chat", name: "对话", glyph: "▸", desc: "与 Joule 对话", keywords: "chat conversation thread subagent trace" },
    { id: "qq", name: "IM", glyph: "▓", desc: "IM 通道", keywords: "im qq onebot napcat bridge circuit group" },
    { id: "usage", name: "用量", glyph: "▮", desc: "用量", keywords: "usage ledger token cost otlp" },
    { id: "model", name: "模型", glyph: "❖", desc: "模型", keywords: "model llm codex oauth effort" },
    { id: "memory", name: "记忆", glyph: "◈", desc: "记忆", keywords: "memory skill vault mind" },
    { id: "proposals", name: "提案", glyph: "⚑", desc: "提案", keywords: "proposal approval tier2 seal" },
    { id: "events", name: "事件源", glyph: "✉", desc: "事件源", keywords: "events github gmail outlook mail eml" },
    { id: "cron", name: "定时任务", glyph: "◷", desc: "定时任务", keywords: "cron schedule timer wake" },
    { id: "sandbox", name: "沙箱", glyph: "▤", desc: "沙箱", keywords: "sandbox container upload download r2" },
    { id: "mcp", name: "MCP", glyph: "▥", desc: "MCP", keywords: "mcp cua cloudflare vault token" },
    { id: "diag", name: "诊断", glyph: "✚", desc: "诊断", keywords: "diag health policy domain owner external" },
  ];

  /* ---------------- DOM Refs ---------------- */
  const auraCanvas = document.getElementById("aura-canvas") as HTMLCanvasElement;
  const auraCtx = auraCanvas.getContext("2d")!;
  const mapFxCanvas = document.getElementById("map-fx-canvas") as HTMLCanvasElement;
  const mapFxCtx = mapFxCanvas.getContext("2d")!;
  const morphCanvas = document.getElementById("morph-canvas") as HTMLCanvasElement;
  const morphCtx = morphCanvas.getContext("2d")!;
  const coreShieldCanvas = document.getElementById("core-shield-canvas") as HTMLCanvasElement;
  const portalTraceSvg = document.getElementById("portal-trace-svg") as unknown as SVGSVGElement;
  const viewport = document.getElementById("viewport")!;
  const world = document.getElementById("world")!;
  const edgesSvg = document.getElementById("edges-svg") as unknown as SVGSVGElement;
  const nodesLayer = document.getElementById("nodes-layer")!;
  const coreAnchor = document.getElementById("core-anchor")!;
  const jouleWrap = document.getElementById("joule-wrap")!;
  const coreStatusPill = document.getElementById("core-status-pill")!;
  const coreStatusText = document.getElementById("core-status-text")!;
  const isLocalhost = typeof location !== "undefined" && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
  const loginForm = document.getElementById("login-form") as HTMLFormElement;
  const loginToken = document.getElementById("login-token") as HTMLInputElement;
  const loginMessageEl = document.getElementById("login-message")!;
  const commandBox = document.getElementById("command-box") as HTMLFormElement;
  const commandInput = document.getElementById("command-input") as HTMLInputElement;
  const bubbleHost = document.getElementById("bubble-host")!;
  const suggestPop = document.getElementById("suggest-pop")!;
  const moduleBackdrop = document.getElementById("module-backdrop")!;
  const moduleStage = document.getElementById("module-stage")!;
  const jouleDockBadge = document.getElementById("joule-dock-badge") as HTMLButtonElement;
  const jouleDockArrow = document.getElementById("joule-dock-arrow")!;
  const toastEl = document.getElementById("toast")!;
  const statusEl = document.getElementById("status")!;
  const fpsReadout = document.getElementById("fps-readout")!;
  const liveWsPill = document.getElementById("live-ws-pill")!;
  const liveWsText = document.getElementById("live-ws-text")!;
  const envPop = document.getElementById("env-pop")!;
  const btnZoomIn = document.getElementById("btn-zoom-in")!;
  const btnZoomOut = document.getElementById("btn-zoom-out")!;
  const btnPanorama = document.getElementById("btn-panorama")!;
  const commitEl = document.getElementById("commit")!;
  const logoutBtn = document.getElementById("logout") as HTMLButtonElement;

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function showToast(msg: string, isError = false): void {
    toastEl.textContent = msg;
    toastEl.classList.toggle("is-error", isError);
    toastEl.classList.add("show");
    statusEl.textContent = msg;
    statusEl.dataset.tone = isError ? "error" : "ok";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2500);
  }

  const nodeEls = new Map<string, HTMLElement>();

  /* ---------------- Sprite Rendering Helpers ---------------- */
  function getProposalsActionableCount(): number {
    const pendingProps = state.proposals.items.length
      ? state.proposals.items.filter((p) => p.status === "pending").length
      : state.memory.overview.counts.proposalsPending;
    const unreadInbox = state.proposals.inbox.length
      ? state.proposals.inbox.filter((i) => i.status === "unread").length
      : state.memory.overview.counts.inboxUnread;
    return pendingProps + unreadInbox;
  }

  function resolveSpriteColor(id: string, ch: string, faultPhase = 0): Rgb | null {
    let col = PAL[ch] ?? null;
    if (!col) return null;
    if (id === "proposals") {
      const hasPending = getProposalsActionableCount() > 0;
      if (!hasPending) {
        const anyApproved = state.proposals.items.some((p) => p.status === "approved" || p.status === "executed");
        if (anyApproved) {
          if (ch === "Y") col = PAL.G ?? null;
          else if (ch === "A") col = PAL.E ?? null;
        } else {
          if (ch === "Y") col = PAL.R ?? null;
          else if (ch === "A") col = PAL.U ?? null;
        }
      }
    } else if (id === "qq") {
      if (state.qqHealth === "degraded") {
        if (ch === "G" || ch === "L") col = (faultPhase > 0.5 ? PAL.R : PAL.Y) ?? null;
        else if (ch === "C") col = PAL.R ?? null;
        else if (ch === "B") col = PAL.U ?? null;
      } else if (state.qqHealth === "unconfigured") {
        if (ch === "G" || ch === "L" || ch === "C") col = PAL.S ?? null;
        else if (ch === "B") col = PAL.M ?? null;
      }
    }
    return col;
  }

  const smallGridCache = new Map<string, HTMLCanvasElement>();
  const nodeSpriteCache = new Map<string, HTMLCanvasElement>();

  function getCachedGridCanvas(
    cache: Map<string, HTMLCanvasElement>,
    key: string,
    rows: string[],
    size: number,
    blockScale: number,
    colorFn: (ch: string, x: number, y: number) => Rgb | null,
  ): HTMLCanvasElement | null {
    const existing = cache.get(key);
    if (existing) return existing;
    const off = document.createElement("canvas");
    const px = Math.max(1, Math.round(size * DPR));
    off.width = px;
    off.height = px;
    const octx = off.getContext("2d");
    if (!octx) return null;
    const n = rows.length;
    const step = size / n;
    const block = Math.max(1, step - blockScale);
    octx.setTransform(DPR, 0, 0, DPR, 0, 0);
    for (let y = 0; y < n; y++) {
      const row = rows[y]!;
      for (let x = 0; x < row.length; x++) {
        const rgb = colorFn(row[x]!, x, y);
        if (!rgb) continue;
        octx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        octx.fillRect(x * step, y * step, block, block);
      }
    }
    cache.set(key, off);
    return off;
  }

  function renderSmallGrid(
    canvas: HTMLCanvasElement,
    rows: string[],
    size: number,
    colorFn: (ch: string, x: number, y: number) => Rgb | null,
    cacheKey?: string,
  ): void {
    if (cacheKey && canvas.dataset.spriteKey === cacheKey) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const px = Math.max(1, Math.round(size * DPR));
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, size, size);
    if (cacheKey) {
      const off = getCachedGridCanvas(smallGridCache, cacheKey, rows, size, 0.12, colorFn);
      if (off) {
        ctx.drawImage(off, 0, 0, size, size);
        canvas.dataset.spriteKey = cacheKey;
        return;
      }
    }
    const n = rows.length;
    const step = size / n;
    const block = Math.max(1, step - 0.12);
    for (let y = 0; y < n; y++) {
      const row = rows[y]!;
      for (let x = 0; x < row.length; x++) {
        const rgb = colorFn(row[x]!, x, y);
        if (!rgb) continue;
        ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        ctx.fillRect(x * step, y * step, block, block);
      }
    }
  }

  function drawCoreShield(): void {
    const key = `shield:${isFault() ? "f" : "n"}:${DPR}`;
    renderSmallGrid(
      coreShieldCanvas,
      SHIELD_12,
      12,
      (ch) => {
        if (isFault() && (ch === "G" || ch === "L" || ch === "E")) return (ch === "E" ? PAL.U : PAL.R) ?? null;
        return PAL[ch] ?? null;
      },
      key,
    );
  }

  function getNodeSpriteVariant(id: string): string {
    if (id === "proposals") {
      if (getProposalsActionableCount() > 0) return "pending";
      return state.proposals.items.some((p) => p.status === "approved" || p.status === "executed") ? "approved" : "empty";
    }
    if (id === "qq") return state.qqHealth;
    return "std";
  }

  function renderObjectSprite(id: string, glintPhase = -1, faultPhase = 0): void {
    const el = nodeEls.get(id);
    const canvas = el?.querySelector<HTMLCanvasElement>(".obj-sprite");
    const rows = SPRITES[id];
    if (!canvas || !rows) return;
    const size = 88;
    const px = Math.round(size * DPR);
    const isDynamicFault = id === "qq" && state.qqHealth === "degraded" && glintPhase < 0 && faultPhase > 0;
    const cacheKey = `obj:${id}:${getNodeSpriteVariant(id)}:${DPR}`;

    if (glintPhase < 0 && !isDynamicFault && canvas.dataset.spriteKey === cacheKey) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const step = size / SPRITE_SIZE;
    const block = Math.max(1.5, step - 0.28);

    if (!isDynamicFault) {
      const off = getCachedGridCanvas(nodeSpriteCache, cacheKey, rows, size, 0.28, (ch) => resolveSpriteColor(id, ch, 0));
      if (off) {
        ctx.drawImage(off, 0, 0, size, size);
        if (glintPhase < 0) {
          canvas.dataset.spriteKey = cacheKey;
          return;
        }
        canvas.dataset.spriteKey = "";
        const sweepPos = glintPhase * (SPRITE_SIZE * 2);
        for (let y = 0; y < SPRITE_SIZE; y++) {
          const row = rows[y]!;
          for (let x = 0; x < SPRITE_SIZE; x++) {
            const dist = Math.abs(x + y - sweepPos);
            if (dist >= 5) continue;
            const baseRgb = resolveSpriteColor(id, row[x]!, faultPhase);
            if (!baseRgb) continue;
            const boost = Math.round((1 - dist / 5) * 68);
            const r = Math.min(255, baseRgb[0] + boost);
            const g = Math.min(255, baseRgb[1] + boost);
            const b = Math.min(255, baseRgb[2] + boost);
            ctx.fillStyle = `rgb(${r},${g},${b})`;
            ctx.fillRect(x * step, y * step, block, block);
          }
        }
        return;
      }
    }

    canvas.dataset.spriteKey = "";
    const sweepPos = glintPhase >= 0 ? glintPhase * (SPRITE_SIZE * 2) : -99;
    for (let y = 0; y < SPRITE_SIZE; y++) {
      const row = rows[y]!;
      for (let x = 0; x < SPRITE_SIZE; x++) {
        const baseRgb = resolveSpriteColor(id, row[x]!, faultPhase);
        if (!baseRgb) continue;
        let r = baseRgb[0];
        let g = baseRgb[1];
        let b = baseRgb[2];
        if (sweepPos > -20) {
          const dist = Math.abs(x + y - sweepPos);
          if (dist < 5) {
            const boost = Math.round((1 - dist / 5) * 68);
            r = Math.min(255, r + boost);
            g = Math.min(255, g + boost);
            b = Math.min(255, b + boost);
          }
        }
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(x * step, y * step, block, block);
      }
    }
  }

  let hoveredGlint: { id: string; t: number } | null = null;
  function startSpriteGlint(id: string): void {
    if (reducedMotion) return;
    hoveredGlint = { id, t: 0 };
    ensureLoop();
  }

  /* ---------------- Direct Press Squash ---------------- */
  let pressedBtn: HTMLElement | null = null;
  document.addEventListener("pointerdown", (e) => {
    const target = e.target as Element | null;
    const btn = target?.closest<HTMLElement>(".px-btn, .hud-btn, .core-status-pill, .pixel-obj");
    if (!btn || reducedMotion) return;
    pressedBtn = btn;
    btn.style.transition = "transform 0.07s ease";
    btn.style.setProperty("--press-scale", "0.94");
  });
  const releasePressedBtn = () => {
    if (!pressedBtn) return;
    const btn = pressedBtn;
    pressedBtn = null;
    btn.style.transition = "transform 0.28s cubic-bezier(0.22, 1.35, 0.36, 1)";
    btn.style.setProperty("--press-scale", "1");
    setTimeout(() => { if (btn.isConnected) btn.style.transition = ""; }, 300);
  };
  document.addEventListener("pointerup", releasePressedBtn);
  document.addEventListener("pointercancel", releasePressedBtn);

  /* ---------------- Spring Number Counter ---------------- */
  const activeCounters = new Set<SpringCounter>();
  const springMemo = new Map<string, number>();
  function animateSpringNumber(el: Element | null, targetVal: number, formatFn: (v: number) => string = (v) => String(Math.round(v)), startVal: number | null = null): void {
    if (!(el instanceof HTMLElement)) return;
    if (reducedMotion) {
      el.dataset.prevNum = String(targetVal);
      if (el.id) springMemo.set(el.id, targetVal);
      el.textContent = formatFn(targetVal);
      return;
    }
    const memoVal = el.id ? springMemo.get(el.id) : undefined;
    const useMemo = memoVal !== undefined && (startVal === null || startVal === 0);
    const start = useMemo ? memoVal : startVal !== null ? startVal : Number(el.dataset.prevNum ?? 0);
    for (const c of activeCounters) {
      if (c.el === el || (el.id && c.el.id === el.id)) activeCounters.delete(c);
    }
    el.dataset.prevNum = String(targetVal);
    if (el.id) springMemo.set(el.id, targetVal);
    const tol = Math.max(0.45, Math.abs(targetVal) * 0.0005);
    if (Math.abs(targetVal - start) <= tol) {
      el.textContent = formatFn(targetVal);
      return;
    }
    el.textContent = formatFn(start);
    activeCounters.add({ el, val: start, vel: (targetVal - start) * 2.2, target: targetVal, elapsed: 0, format: formatFn });
    ensureLoop();
  }

  /* ---------------- Canvases & Camera ---------------- */
  let viewW = window.innerWidth;
  let viewH = window.innerHeight;
  function syncPooledCanvasSize(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, active: boolean): void {
    const wantW = active ? Math.max(1, Math.round(viewW * DPR)) : 1;
    const wantH = active ? Math.max(1, Math.round(viewH * DPR)) : 1;
    if (canvas.width !== wantW || canvas.height !== wantH) {
      canvas.width = wantW;
      canvas.height = wantH;
    }
    if (active) ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    else ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  function resizeCanvases(): void {
    viewW = window.innerWidth;
    viewH = window.innerHeight;
    auraCanvas.width = Math.max(120, Math.ceil(viewW / 4));
    auraCanvas.height = Math.max(90, Math.ceil(viewH / 4));
    syncPooledCanvasSize(mapFxCanvas, mapFxCtx, hasMapFxWork());
    syncPooledCanvasSize(morphCanvas, morphCtx, hasMorphWork());
  }

  function getOverviewScale(): number {
    return Math.max(0.64, Math.min(0.95, Math.min(viewW / 1240, viewH / 780)));
  }
  const cam = {
    x: 0,
    y: 0,
    scale: getOverviewScale(),
    vx: 0,
    vy: 0,
    vScale: 0,
    tx: 0,
    ty: 0,
    tScale: getOverviewScale(),
    panVx: 0,
    panVy: 0,
    hasMomentum: false,
  };
  let isDraggingCanvas = false;
  let dragStart = { x: 0, y: 0, camX: 0, camY: 0, lastX: 0, lastY: 0, lastT: 0, vx: 0, vy: 0, moved: false };

  function worldToScreen(wx: number, wy: number, useTarget = false): Point {
    const cx = useTarget ? cam.tx : cam.x;
    const cy = useTarget ? cam.ty : cam.y;
    const sc = useTarget ? cam.tScale : cam.scale;
    return { x: viewW * 0.5 + (wx - cx) * sc, y: viewH * 0.5 + (wy - cy) * sc };
  }
  function syncCameraDOM(): void {
    world.style.transform = `translate3d(${(-cam.x * cam.scale).toFixed(2)}px, ${(-cam.y * cam.scale).toFixed(2)}px, 0) scale(${cam.scale.toFixed(4)})`;
    const gs = Math.max(14, Math.round(22 * cam.scale));
    viewport.style.backgroundSize = `${gs}px ${gs}px`;
    viewport.style.backgroundPosition = `${Math.round(viewW * 0.5 - cam.x * cam.scale)}px ${Math.round(viewH * 0.5 - cam.y * cam.scale)}px`;
    const tier = cam.scale < 0.65 ? "far" : cam.scale >= 1.1 ? "near" : "mid";
    if (viewport.dataset.zoomTier !== tier) viewport.dataset.zoomTier = tier;
    syncCoreAndChoreography();
    if (suggestVisible) positionSuggestPop();
    positionChatBubble();
  }
  function syncStaticIfReduced(): void {
    if (!reducedMotion) return;
    faultMix = isFault() ? 1 : 0;
    diveClock = diveTarget;
    syncCameraDOM();
    renderDitherHalo(0, true);
  }

  /* ---------------- Bayer-4x4 Pixel-Dithered Halo ---------------- */
  const BAYER4 = [
    [0 / 16, 8 / 16, 2 / 16, 10 / 16],
    [12 / 16, 4 / 16, 14 / 16, 6 / 16],
    [3 / 16, 11 / 16, 1 / 16, 9 / 16],
    [15 / 16, 7 / 16, 13 / 16, 5 / 16],
  ];
  let haloClock = 0;

  function renderDitherHalo(dt: number, forceStatic = false): void {
    const aw = auraCanvas.width;
    const ah = auraCanvas.height;
    auraCtx.clearRect(0, 0, aw, ah);
    const fMix = faultMix;
    if (!forceStatic) haloClock += dt * (1.2 + fMix * 2.2);
    const hub = getCoreScreenState();
    const hcx = hub.x / 4;
    const hcy = hub.y / 4;
    const outerR = Math.max(28, 88 * hub.scale);
    const pulse = fMix > 0.02 ? 0.85 + 0.15 * Math.sin(haloClock * 4.5) : 1;
    const x0 = Math.max(0, Math.floor(hcx - outerR));
    const x1 = Math.min(aw - 1, Math.ceil(hcx + outerR));
    const y0 = Math.max(0, Math.floor(hcy - outerR));
    const y1 = Math.min(ah - 1, Math.ceil(hcy + outerR));
    const outerRSq = outerR * outerR;

    for (let y = y0; y <= y1; y++) {
      const dy = y - hcy;
      const rowB = BAYER4[y & 3]!;
      for (let x = x0; x <= x1; x++) {
        const dx = x - hcx;
        const dSq = dx * dx + dy * dy;
        if (dSq > outerRSq) continue;
        const norm = 1 - Math.sqrt(dSq) / outerR;
        const density = norm * norm * 0.56 * pulse;
        if (density <= rowB[x & 3]!) continue;
        const isMagentaGlint = (x * 3 + y * 5) % 11 === 0 && fMix < 0.35;
        const isCyanCore = (x + y) % 3 === 0 && fMix < 0.35;
        if (fMix > 0.35) {
          auraCtx.fillStyle = norm > 0.5 ? "rgba(255,90,54,0.16)" : "rgba(252,223,0,0.09)";
        } else if (isMagentaGlint) {
          auraCtx.fillStyle = `rgba(216,72,154,${(0.05 + norm * 0.08).toFixed(3)})`;
        } else if (isCyanCore) {
          auraCtx.fillStyle = `rgba(7,187,209,${(0.06 + norm * 0.095).toFixed(3)})`;
        } else {
          auraCtx.fillStyle = `rgba(28,84,116,${(0.05 + norm * 0.08).toFixed(3)})`;
        }
        auraCtx.fillRect(x, y, 1, 1);
      }
    }
  }

  /* ---------------- 0 / 45 / 90 PCB Traces & Square Packet Trains ---------------- */
  const edgeRecords: EdgeRecord[] = [];
  const ambientSparks: AmbientSpark[] = [];
  const shockwaves: Shockwave[] = [];
  const requestPulses: RequestPulse[] = [];
  const portalPulses: PortalPulse[] = [];
  let portalTraceSampler: PolylineSampler | null = null;
  let portalSvgPool: PortalSvgPool | null = null;
  let qqShakeMag = 0;
  const morphEffects: {
    particles: MorphParticle[];
    elapsed: number;
    revealed: boolean;
    dissolve: number;
    onReveal?: () => void;
    onFinish?: () => void;
  }[] = [];
  const burstParticles: BurstParticle[] = [];

  function hasMapFxWork(): boolean {
    if (reducedMotion || document.hidden) return false;
    return (
      requestPulses.length > 0 ||
      shockwaves.length > 0 ||
      ambientSparks.length > 0 ||
      edgeRecords.some((r) => r.sweepT >= 0)
    );
  }

  function hasMorphWork(): boolean {
    if (reducedMotion || document.hidden) return false;
    return (
      morphEffects.length > 0 ||
      burstParticles.length > 0 ||
      (portalPulses.length > 0 && portalTraceSampler !== null)
    );
  }

  resizeCanvases();

  function getCoreZones() {
    const statusW = coreStatusPill.offsetWidth || 210;
    const statusH = coreStatusPill.offsetHeight || 26;
    const jouleW = 260;
    const jouleH = 175;
    const statusCy = -(jouleH * 0.5 + 6 + statusH * 0.5);
    const activeInput = state.authenticated ? commandInput : loginToken;
    const cmdInputH = activeInput.offsetHeight || 36;
    const cmdTop = jouleH * 0.5 + 4;
    const cmdBottom = cmdTop + cmdInputH + 14;
    return {
      status: { cx: 0, cy: statusCy, hw: statusW * 0.5 + 10, hh: statusH * 0.5 + 10 },
      joule: { cx: 0, cy: 0, rx: jouleW * 0.49, ry: jouleH * 0.49 },
      cmd: { cx: 0, cy: (cmdTop - 6 + cmdBottom) * 0.5, hw: 168, hh: Math.max(14, (cmdBottom - (cmdTop - 6)) * 0.5) },
    };
  }
  function isInBox(px: number, py: number, cx: number, cy: number, hw: number, hh: number): boolean {
    return Math.abs(px - cx) <= hw && Math.abs(py - cy) <= hh;
  }
  function isInsideCoreZone(wx: number, wy: number, zones: ReturnType<typeof getCoreZones>): boolean {
    if (isInBox(wx, wy, zones.status.cx, zones.status.cy, zones.status.hw, zones.status.hh)) return true;
    const jx = (wx - zones.joule.cx) / Math.max(1, zones.joule.rx);
    const jy = (wy - zones.joule.cy) / Math.max(1, zones.joule.ry);
    if (jx * jx + jy * jy <= 1) return true;
    return isInBox(wx, wy, zones.cmd.cx, zones.cmd.cy, zones.cmd.hw, zones.cmd.hh);
  }
  function isInsideObjZone(wx: number, wy: number, node: { x: number; y: number }, objEl: HTMLElement | null): boolean {
    const hw = (objEl?.offsetWidth || 100) * 0.5 + 8;
    const hh = (objEl?.offsetHeight || 122) * 0.5 + 8;
    return isInBox(wx, wy, node.x, node.y, hw, hh);
  }

  function routeOrthogonal45(p1: Point, p2: Point): Point[] {
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx < 2 || ady < 2) return [p1, p2];
    if (adx >= ady) {
      const lead = (adx - ady) * 0.5;
      return [p1, { x: p1.x + Math.sign(dx) * lead, y: p1.y }, { x: p2.x - Math.sign(dx) * lead, y: p2.y }, p2];
    }
    const lead = (ady - adx) * 0.5;
    return [p1, { x: p1.x, y: p1.y + Math.sign(dy) * lead }, { x: p2.x, y: p2.y - Math.sign(dy) * lead }, p2];
  }
  function pointsToPathD(pts: Point[]): string {
    return pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  }
  function buildPolylineSampler(pts: Point[]): PolylineSampler {
    const segs: { a: Point; b: Point; start: number; len: number }[] = [];
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 0.001;
      segs.push({ a, b, start: total, len });
      total += len;
    }
    return {
      pts,
      total: Math.max(0.001, total),
      atDist(dist: number): Point {
        const d = Math.max(0, Math.min(this.total, dist));
        for (const s of segs) {
          if (d <= s.start + s.len || s === segs[segs.length - 1]) {
            const u = (d - s.start) / s.len;
            return { x: s.a.x + (s.b.x - s.a.x) * u, y: s.a.y + (s.b.y - s.a.y) * u };
          }
        }
        return pts[0]!;
      },
    };
  }

  function computePcbTrace(node: { x: number; y: number }, objEl: HTMLElement | null, zones: ReturnType<typeof getCoreZones>): PolylineSampler {
    const sx = 0;
    const sy = zones.joule.cy;
    const ex = node.x;
    const ey = node.y;
    const N = 120;
    let lastIn = 0;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      if (isInsideCoreZone(sx + (ex - sx) * t, sy + (ey - sy) * t, zones)) lastIn = i;
    }
    const tStart = Math.max(0.06, Math.min(0.68, (lastIn + 0.5) / N));
    let firstOut = N;
    for (let i = N; i >= 0; i--) {
      const t = i / N;
      if (isInsideObjZone(sx + (ex - sx) * t, sy + (ey - sy) * t, node, objEl)) firstOut = i;
      else if (i < N) break;
    }
    const tEnd = Math.min(0.95, Math.max(tStart + 0.14, (firstOut - 0.5) / N));
    const p1 = { x: sx + (ex - sx) * tStart, y: sy + (ey - sy) * tStart };
    const p2 = { x: sx + (ex - sx) * tEnd, y: sy + (ey - sy) * tEnd };
    return buildPolylineSampler(routeOrthogonal45(p1, p2));
  }

  function updateEdgeGeometry(): void {
    const zones = getCoreZones();
    for (const rec of edgeRecords) {
      const node = NODES.find((n) => n.id === rec.id);
      if (!node) continue;
      const objEl = nodeEls.get(rec.id)?.querySelector<HTMLElement>(".pixel-obj") || null;
      rec.objW = objEl?.offsetWidth || 88;
      rec.objOffsetY = 48 - (objEl?.offsetHeight || 131) * 0.5;
      rec.sampler = computePcbTrace(node, objEl, zones);
      const pts = rec.sampler.pts;
      const d = pointsToPathD(pts);
      rec.base.setAttribute("d", d);
      rec.glow.setAttribute("d", d);
      const first = pts[0]!;
      const last = pts[pts.length - 1]!;
      rec.socketCore.setAttribute("x", (first.x - 2).toFixed(1));
      rec.socketCore.setAttribute("y", (first.y - 2).toFixed(1));
      rec.socketNode.setAttribute("x", (last.x - 2).toFixed(1));
      rec.socketNode.setAttribute("y", (last.y - 2).toFixed(1));
      rec.vias.replaceChildren();
      for (let i = 1; i < pts.length - 1; i++) {
        const pt = pts[i]!;
        const v = document.createElementNS(SVG_NS, "rect");
        v.classList.add("edge-via");
        v.setAttribute("width", "3");
        v.setAttribute("height", "3");
        v.setAttribute("x", (pt.x - 1.5).toFixed(1));
        v.setAttribute("y", (pt.y - 1.5).toFixed(1));
        rec.vias.appendChild(v);
      }
      rec.totalLen = rec.sampler.total;
    }
  }

  function buildEdges(): void {
    edgesSvg.replaceChildren();
    edgeRecords.length = 0;
    for (const node of NODES) {
      const g = document.createElementNS(SVG_NS, "g");
      g.classList.add("edge-group");
      g.dataset.nodeId = node.id;
      const base = document.createElementNS(SVG_NS, "path");
      base.classList.add("edge-base");
      const glow = document.createElementNS(SVG_NS, "path");
      glow.classList.add("edge-glow");
      const vias = document.createElementNS(SVG_NS, "g");
      const socketCore = document.createElementNS(SVG_NS, "rect");
      socketCore.classList.add("edge-socket");
      socketCore.setAttribute("width", "4");
      socketCore.setAttribute("height", "4");
      const socketNode = document.createElementNS(SVG_NS, "rect");
      socketNode.classList.add("edge-socket");
      socketNode.setAttribute("width", "4");
      socketNode.setAttribute("height", "4");
      g.append(base, glow, vias, socketCore, socketNode);
      edgesSvg.appendChild(g);
      edgeRecords.push({ id: node.id, group: g, base, glow, vias, socketCore, socketNode, sampler: null, totalLen: 1, objW: 0, objOffsetY: -17.5, brightTimer: 0, sweepT: -1 });
    }
    updateEdgeGeometry();
  }

  function spawnAmbientSpark(wx: number, wy: number, color: string, count = 10, speedScale = 1): void {
    if (reducedMotion) return;
    for (let i = 0; i < count; i++) {
      if (ambientSparks.length >= MAX_AMBIENT_PARTICLES) ambientSparks.shift();
      const ang = Math.random() * Math.PI * 2;
      const spd = (34 + Math.random() * 88) * speedScale;
      ambientSparks.push({ wx, wy, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 0, maxLife: 0.34 + Math.random() * 0.28, size: 2 + (i % 2), color });
    }
    ensureLoop();
  }

  function showNodeChip(targetId: string, text: string, isError = false): void {
    if (!isError) return;
    const host = targetId === "core" ? coreAnchor : nodeEls.get(targetId);
    if (!host) return;
    host.querySelectorAll(".event-chip").forEach((el) => el.remove());
    const chip = document.createElement("div");
    chip.className = `event-chip${isError ? " is-error" : ""}`;
    chip.textContent = text;
    host.appendChild(chip);
    setTimeout(() => {
      if (!chip.isConnected) return;
      chip.classList.add("is-leaving");
      setTimeout(() => { if (chip.isConnected) chip.remove(); }, 230);
    }, 2600);
  }

  function sendPortalPulse({ dir = "toPortal" as "toPortal" | "toStage", color = getActiveThemeColor(), duration = 0.28, onArrive = null as (() => void) | null } = {}): void {
    if (!activeModule || !portalTraceSampler || reducedMotion) { onArrive?.(); return; }
    portalPulses.push({ elapsed: 0, duration, dir, color, onArrive });
    ensureLoop();
  }

  function sendEdgePulse(nodeId: string, { dir = "toNode" as "toNode" | "toCore", color = "#07bbd1", duration = 0.56, fizzleAt = null as number | null, onArrive = null as (() => void) | null } = {}): void {
    const rec = edgeRecords.find((r) => r.id === nodeId);
    if (!rec) return;
    rec.brightTimer = 1.15;
    if (dir === "toCore") pulseAnchor(nodeId);
    if (reducedMotion) { onArrive?.(); return; }
    requestPulses.push({ nodeId, elapsed: 0, duration, dir, color, fizzleAt, onArrive });
    ensureLoop();
  }

  function flashJouleCore(_color?: string): void {
    if (reducedMotion) return;
    jouleWrap.classList.add("is-flashing");
    setTimeout(() => jouleWrap.classList.remove("is-flashing"), 260);
  }

  function drawSquarePacketTrain(ctx: CanvasRenderingContext2D, pts: (d: number) => Point, totalLen: number, dist: number, dirSign: number, color: string, scaleFactor: number, inScreenSpace = false): void {
    for (let k = 7; k >= 1; k--) {
      const td = dist - dirSign * k * 7;
      if (td < 0 || td > totalLen) continue;
      const tpt = pts(td);
      const ratio = 1 - k / 8;
      const sz = Math.max(2, Math.round(4.4 * ratio * scaleFactor));
      const ts = inScreenSpace ? tpt : worldToScreen(tpt.x, tpt.y);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.62 * ratio * ratio;
      ctx.fillRect(Math.round(ts.x - sz * 0.5), Math.round(ts.y - sz * 0.5), sz, sz);
    }
    const hpt = pts(Math.max(0, Math.min(totalLen, dist)));
    const s = inScreenSpace ? hpt : worldToScreen(hpt.x, hpt.y);
    const halo = Math.round(10 * scaleFactor);
    const core = Math.round(5.4 * scaleFactor);
    const pip = Math.max(2, Math.round(2.4 * scaleFactor));
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.24;
    ctx.fillRect(Math.round(s.x - halo * 0.5), Math.round(s.y - halo * 0.5), halo, halo);
    ctx.globalAlpha = 0.96;
    ctx.fillRect(Math.round(s.x - core * 0.5), Math.round(s.y - core * 0.5), core, core);
    ctx.fillStyle = "#f0efe9";
    ctx.globalAlpha = 0.92;
    ctx.fillRect(Math.round(s.x - pip * 0.5), Math.round(s.y - pip * 0.5), pip, pip);
    ctx.globalAlpha = 1;
  }

  function renderMapFx(dt: number): void {
    if (reducedMotion || !hasMapFxWork()) {
      for (const rec of edgeRecords) {
        if (rec.brightTimer > 0) {
          rec.brightTimer = Math.max(0, rec.brightTimer - dt);
          if (rec.brightTimer <= 0) { rec.base.style.stroke = ""; rec.glow.style.strokeOpacity = ""; }
          else {
            const u = 1 - rec.brightTimer / 1.15;
            const boost = u < 0.2 ? u / 0.2 : Math.pow(Math.max(0, 1 - (u - 0.2) / 0.8), 1.6);
            rec.base.style.stroke = `rgba(7, 187, 209, ${(0.22 + 0.48 * boost).toFixed(3)})`;
            rec.glow.style.strokeOpacity = (0.5 * boost).toFixed(3);
          }
        }
      }
      syncPooledCanvasSize(mapFxCanvas, mapFxCtx, false);
      return;
    }
    syncPooledCanvasSize(mapFxCanvas, mapFxCtx, true);
    mapFxCtx.clearRect(0, 0, viewW, viewH);
    mapFxCtx.save();
    mapFxCtx.globalCompositeOperation = "lighter";
    const scaleClamped = Math.max(0.75, Math.min(1.4, cam.scale));

    for (const rec of edgeRecords) {
      if (rec.brightTimer > 0) {
        rec.brightTimer = Math.max(0, rec.brightTimer - dt);
        if (rec.brightTimer <= 0) { rec.base.style.stroke = ""; rec.glow.style.strokeOpacity = ""; }
        else {
          const u = 1 - rec.brightTimer / 1.15;
          const boost = u < 0.2 ? u / 0.2 : Math.pow(Math.max(0, 1 - (u - 0.2) / 0.8), 1.6);
          rec.base.style.stroke = `rgba(7, 187, 209, ${(0.22 + 0.48 * boost).toFixed(3)})`;
          rec.glow.style.strokeOpacity = (0.5 * boost).toFixed(3);
        }
      }
      if (rec.sweepT >= 0 && rec.sampler) {
        rec.sweepT += dt * 1.5;
        if (rec.sweepT >= 1) {
          rec.sweepT = -1;
          const endPt = rec.sampler.atDist(rec.totalLen);
          spawnAmbientSpark(endPt.x, endPt.y, "#07bbd1", 12, 1.05);
        } else {
          drawSquarePacketTrain(mapFxCtx, (d) => rec.sampler!.atDist(d), rec.totalLen, rec.sweepT * rec.totalLen, 1, "#07bbd1", scaleClamped);
        }
      }
    }

    for (let i = requestPulses.length - 1; i >= 0; i--) {
      const rp = requestPulses[i]!;
      const rec = edgeRecords.find((r) => r.id === rp.nodeId);
      if (!rec || !rec.sampler) { requestPulses.splice(i, 1); continue; }
      rp.elapsed += dt;
      const p = Math.min(1, rp.elapsed / rp.duration);
      const stopAt = rp.fizzleAt ?? 1;
      const eased = p * p * (3 - 2 * p);
      if (p >= stopAt) {
        const endDist = rp.dir === "toCore" ? (1 - stopAt) * rec.totalLen : stopAt * rec.totalLen;
        const endPt = rec.sampler.atDist(endDist);
        spawnAmbientSpark(endPt.x, endPt.y, rp.color, rp.fizzleAt ? 14 : 9, rp.fizzleAt ? 1.1 : 0.9);
        if (!rp.fizzleAt && rp.dir === "toNode") pulseAnchor(rp.nodeId);
        rp.onArrive?.();
        requestPulses.splice(i, 1);
        continue;
      }
      const dirSign = rp.dir === "toCore" ? -1 : 1;
      const headDist = (rp.dir === "toCore" ? 1 - eased : eased) * rec.totalLen;
      drawSquarePacketTrain(mapFxCtx, (d) => rec.sampler!.atDist(d), rec.totalLen, headDist, dirSign, rp.color, scaleClamped);
    }

    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const sw = shockwaves[i]!;
      sw.life += dt;
      if (sw.life >= sw.maxLife) { shockwaves.splice(i, 1); continue; }
      const p = sw.life / sw.maxLife;
      const eased = 1 - Math.pow(1 - p, 3);
      const s = worldToScreen(sw.wx, sw.wy);
      const half = (18 + eased * sw.maxRadius) * cam.scale;
      mapFxCtx.strokeStyle = sw.color;
      mapFxCtx.globalAlpha = (1 - p) * 0.85;
      mapFxCtx.lineWidth = 2;
      mapFxCtx.strokeRect(Math.round(s.x - half), Math.round(s.y - half), Math.round(half * 2), Math.round(half * 2));
      mapFxCtx.globalAlpha = 1;
    }

    for (let i = ambientSparks.length - 1; i >= 0; i--) {
      const sp = ambientSparks[i]!;
      sp.life += dt;
      if (sp.life >= sp.maxLife) { ambientSparks.splice(i, 1); continue; }
      sp.vx *= Math.exp(-3.8 * dt);
      sp.vy *= Math.exp(-3.8 * dt);
      sp.wx += sp.vx * dt;
      sp.wy += sp.vy * dt;
      const s = worldToScreen(sp.wx, sp.wy);
      const sz = Math.max(2, Math.round(sp.size * Math.max(0.8, cam.scale)));
      mapFxCtx.fillStyle = sp.color;
      mapFxCtx.globalAlpha = 1 - sp.life / sp.maxLife;
      mapFxCtx.fillRect(Math.round(s.x - sz * 0.5), Math.round(s.y - sz * 0.5), sz, sz);
    }
    mapFxCtx.restore();
    if (!hasMapFxWork()) syncPooledCanvasSize(mapFxCanvas, mapFxCtx, false);
  }

  function spawnSaveTickBurst(btnEl: Element | null): void {
    if (reducedMotion || !btnEl) return;
    const rect = btnEl.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    for (let i = 0; i < 22; i++) {
      const ang = (i / 22) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const spd = 65 + Math.random() * 130;
      burstParticles.push({
        x: cx,
        y: cy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 20,
        life: 0,
        maxLife: 0.44 + Math.random() * 0.2,
        r: i % 3 === 0 ? 252 : i % 2 === 0 ? 7 : 242,
        g: i % 3 === 0 ? 223 : i % 2 === 0 ? 187 : 245,
        b: i % 3 === 0 ? 0 : i % 2 === 0 ? 209 : 249,
        size: i % 2 ? 3 : 2,
      });
    }
    ensureLoop();
  }

  function renderMorphLayer(dt: number): void {
    if (reducedMotion || !hasMorphWork()) {
      syncPooledCanvasSize(morphCanvas, morphCtx, false);
      return;
    }
    syncPooledCanvasSize(morphCanvas, morphCtx, true);
    morphCtx.clearRect(0, 0, viewW, viewH);
    const subSteps = dt > 0.02 ? 2 : 1;
    const h = dt / subSteps;

    for (let eIdx = morphEffects.length - 1; eIdx >= 0; eIdx--) {
      const fx = morphEffects[eIdx]!;
      fx.elapsed += dt;
      let settled = 0;
      const pts = fx.particles;
      if (fx.revealed) fx.dissolve = Math.min(1, fx.dissolve + dt / 0.2);
      const alphaBase = fx.revealed ? Math.max(0, 1 - fx.dissolve) : 1;

      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]!;
        if (p.delay > 0) p.delay -= dt;
        else {
          for (let s = 0; s < subSteps; s++) {
            p.vx += ((p.tx - p.x) * p.stiffness - p.vx * p.damping) * h;
            p.vy += ((p.ty - p.y) * p.stiffness - p.vy * p.damping) * h;
            p.x += p.vx * h;
            p.y += p.vy * h;
          }
          if (Math.hypot(p.tx - p.x, p.ty - p.y) < 11 && Math.hypot(p.vx, p.vy) < 110) settled++;
        }
        const a = alphaBase * (fx.revealed ? 0.55 + 0.45 * Math.sin(fx.elapsed * 30 + i) : 0.94);
        if (a <= 0.02) continue;
        morphCtx.fillStyle = `rgba(${p.r},${p.g},${p.b},${a.toFixed(3)})`;
        morphCtx.fillRect(Math.round(p.x - p.size * 0.5), Math.round(p.y - p.size * 0.5), p.size, p.size);
      }
      if (!fx.revealed && (settled / Math.max(1, pts.length) >= 0.85 || fx.elapsed >= 0.68)) { fx.revealed = true; fx.onReveal?.(); }
      if (fx.revealed && fx.dissolve >= 1) { fx.onFinish?.(); morphEffects.splice(eIdx, 1); }
    }

    for (let i = burstParticles.length - 1; i >= 0; i--) {
      const bp = burstParticles[i]!;
      bp.life += dt;
      if (bp.life >= bp.maxLife) { burstParticles.splice(i, 1); continue; }
      bp.vy += 120 * dt;
      bp.vx *= Math.exp(-3.2 * dt);
      bp.x += bp.vx * dt;
      bp.y += bp.vy * dt;
      morphCtx.fillStyle = `rgba(${bp.r},${bp.g},${bp.b},${(1 - bp.life / bp.maxLife).toFixed(3)})`;
      morphCtx.fillRect(Math.round(bp.x - bp.size * 0.5), Math.round(bp.y - bp.size * 0.5), bp.size, bp.size);
    }

    if (portalPulses.length && portalTraceSampler) {
      morphCtx.save();
      morphCtx.globalCompositeOperation = "lighter";
      for (let i = portalPulses.length - 1; i >= 0; i--) {
        const pp = portalPulses[i]!;
        pp.elapsed += dt;
        const p = Math.min(1, pp.elapsed / pp.duration);
        const eased = p * p * (3 - 2 * p);
        if (p >= 1) { pp.onArrive?.(); portalPulses.splice(i, 1); continue; }
        const total = portalTraceSampler.total;
        const dirSign = pp.dir === "toStage" ? -1 : 1;
        const dist = (pp.dir === "toStage" ? 1 - eased : eased) * total;
        drawSquarePacketTrain(morphCtx, (d) => portalTraceSampler!.atDist(d), total, dist, dirSign, pp.color, 1, true);
      }
      morphCtx.restore();
    }
    if (!hasMorphWork()) syncPooledCanvasSize(morphCanvas, morphCtx, false);
  }

  /* ---------------- Two-Beat Causal Spatial Rig ---------------- */
  const DIVE_DURATION = 0.54;

  function getAnchorEl(id: string): Element | null {
    return id === "diag" ? coreStatusPill : nodeEls.get(id)?.querySelector(".pixel-obj") || null;
  }
  function getAnchorWorldPos(id: string): Point {
    if (id === "diag") return { x: 0, y: -106.5 };
    if (id === "chat") return { x: -340, y: 185 };
    const n = NODES.find((item) => item.id === id);
    return n ? { x: n.x, y: n.y - 17.5 } : { x: 0, y: 0 };
  }
  function getMobileHubVector(id: string): Point {
    if (mobileHubSnapshot && mobileHubSnapshot.id === id) return { x: mobileHubSnapshot.vx, y: mobileHubSnapshot.vy };
    if (id === "diag") return { x: 0, y: -73 };
    if (id === "chat") return { x: -115, y: 185 };
    const idx = NODES.findIndex((item) => item.id === id);
    if (idx < 0) return { x: 0, y: 213 };
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const colSpan = Math.round(Math.max(96, (viewW - 24) / 3));
    return { x: (col - 1) * colSpan, y: 213 + row * 130 };
  }
  function captureMobileHubSnapshot(id: string): void {
    if (viewW > 820) { mobileHubSnapshot = null; return; }
    const jRect = jouleWrap.getBoundingClientRect();
    const anchorEl = id === "diag" ? coreStatusPill : id === "chat" ? jouleWrap : nodeEls.get(id)?.querySelector(".obj-stage");
    const aRect = anchorEl ? anchorEl.getBoundingClientRect() : null;
    if (!jRect.width) { mobileHubSnapshot = null; return; }
    const jx = jRect.left + jRect.width * 0.5;
    const jy = jRect.top + jRect.height * 0.5;
    const hubScale = jRect.width / 260;
    let ix: number;
    let iy: number;
    let vx: number;
    let vy: number;
    if (id !== "chat" && aRect && aRect.width > 4) {
      ix = aRect.left + aRect.width * 0.5;
      iy = aRect.top + aRect.height * 0.5;
      vx = ix - jx;
      vy = iy - jy;
    } else {
      const fallback = getMobileHubVector(id);
      vx = fallback.x;
      vy = fallback.y;
      ix = id === "chat" ? jx : jx + vx;
      iy = id === "chat" ? jy : jy + vy;
    }
    mobileHubSnapshot = { id, joule: { x: jx, y: jy, scale: hubScale }, icon: { x: ix, y: iy }, vx, vy };
  }
  function rectEdgePoint(r: DOMRect | { left: number; right: number; top: number; bottom: number; width: number; height: number }, tx: number, ty: number): Point {
    const cx = r.left + r.width * 0.5;
    const cy = r.top + r.height * 0.5;
    const dx = tx - cx;
    const dy = ty - cy;
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { x: cx, y: cy };
    const s = 1 / Math.max(Math.abs(dx) / Math.max(1, r.width * 0.5), Math.abs(dy) / Math.max(1, r.height * 0.5));
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function computeRigDockLayout(id: string): RigDockLayout {
    const mob = viewW <= 820;
    const M = mob ? 6 : 10;
    const SW = Math.max(200, viewW - 2 * M);
    const SH = Math.max(200, viewH - 2 * M);
    const v = mob ? getMobileHubVector(id) : getAnchorWorldPos(id);
    const len = Math.hypot(v.x, v.y) || 1;
    const iconUx = v.x / len;
    const iconUy = v.y / len;
    const retUx = -iconUx;
    const retUy = -iconUy;
    const deg = ((Math.atan2(retUy, retUx) * 180) / Math.PI + 360) % 360;
    const arrows = ["→", "↘", "↓", "↙", "←", "↖", "↑", "↗"];
    let arrow = arrows[Math.round(deg / 45) % 8]!;

    const targetScale = mob ? 0.31 : 0.44;
    let port: DockPort;
    let pocket: RigDockLayout["pocket"];
    let jx: number;
    let jy: number;

    if (!mob) {
      if (Math.abs(iconUx) < 0.22) {
        port = "bottom-center";
        pocket = { notched: true, margin: M, pw: 148, ph: 72, chamfer: 12 };
        jx = Math.round(viewW * 0.5);
        jy = viewH - 38;
      } else if (Math.abs(iconUy) < 0.22) {
        port = iconUx > 0 ? "left-center" : "right-center";
        pocket = { notched: true, margin: M, pw: 146, ph: 88, chamfer: 12 };
        jx = iconUx > 0 ? M + 68 : viewW - M - 68;
        jy = Math.round(viewH * 0.5);
      } else if (iconUy <= 0) {
        port = iconUx > 0 ? "bottom-left" : "bottom-right";
        pocket = { notched: true, margin: M, pw: 146, ph: 72, chamfer: 12 };
        jx = iconUx > 0 ? M + 68 : viewW - M - 68;
        jy = viewH - 38;
      } else {
        port = iconUx > 0 ? "top-left" : "top-right";
        pocket = { notched: true, margin: M, pw: 146, ph: 72, chamfer: 12 };
        jx = iconUx > 0 ? M + 68 : viewW - M - 68;
        jy = 38;
      }
    } else {
      if (iconUy < 0) {
        port = "bottom-center";
        pocket = { notched: true, margin: M, pw: 104, ph: 52, chamfer: 8 };
        jx = Math.round(viewW * 0.5);
        jy = viewH - 27;
      } else if (iconUx > 0.08) {
        port = "top-left";
        pocket = { notched: true, margin: M, pw: 98, ph: 52, chamfer: 8 };
        jx = M + 48;
        jy = 27;
      } else {
        port = "top-right";
        pocket = { notched: true, margin: M, pw: 98, ph: 52, chamfer: 8 };
        jx = viewW - M - 48;
        jy = 27;
      }
    }
    if (id === "chat") {
      arrow = port === "top-right" ? "↙" : port === "top-left" ? "↘" : arrow;
    }

    const sjx = jx - M;
    const sjy = jy - M;
    const sideCenter = port === "left-center" || port === "right-center";
    const dockSize = sideCenter ? 44 : mob ? 40 : 48;
    const half = dockSize * 0.5;
    const notchGap = mob ? 6 : 8;
    let dcx = Infinity;
    if (port.includes("left") && iconUx > 1e-4) {
      dcx = (pocket.pw + notchGap + half - sjx) / iconUx;
    } else if (port.includes("right") && iconUx < -1e-4) {
      dcx = (SW - pocket.pw - notchGap - half - sjx) / iconUx;
    }
    let dcy = Infinity;
    if (port.startsWith("top") && iconUy > 1e-4) {
      dcy = (pocket.ph + notchGap + half - sjy) / iconUy;
    } else if (port.startsWith("bottom") && iconUy < -1e-4) {
      dcy = (SH - pocket.ph - notchGap - half - sjy) / iconUy;
    }
    const d = Math.min(dcx, dcy);
    const six = sjx + d * iconUx;
    const siy = sjy + d * iconUy;
    const ix = M + six;
    const iy = M + siy;

    const padX = mob ? 12 : 20;
    const padY = mob ? 8 : 10;
    const bayPad = mob ? 8 : 10;
    let bw = pocket.pw;
    let bh = pocket.ph;
    let indentX = 0;
    let topBandH = 0;
    let tailBandH = 0;
    let footH = 44;
    let mobHeadH = 72;
    let mobFootH = 98;
    const turretW = dockSize + 28;
    const turretGap = turretW + 20;
    let hasTailBand = false;

    if (port === "top-left" || port === "top-right") {
      bw = Math.ceil((port === "top-left" ? Math.max(pocket.pw, six + half) : Math.max(pocket.pw, SW - (six - half))) + bayPad);
      bh = Math.ceil(Math.max(pocket.ph, siy + half) + bayPad);
      indentX = Math.max(0, bw - padX + (mob ? 8 : 12));
      topBandH = mob ? 0 : Math.max(48, bh - (padY + 52) + 6);
      mobHeadH = Math.max(72, bh - padY + 10);
    } else if (port === "bottom-left" || port === "bottom-right") {
      bw = Math.ceil((port === "bottom-left" ? Math.max(pocket.pw, six + half) : Math.max(pocket.pw, SW - (six - half))) + bayPad);
      bh = Math.ceil(Math.max(pocket.ph, SH - (siy - half)) + bayPad);
      indentX = Math.max(0, bw - padX + (mob ? 8 : 12));
      const iconRise = Math.ceil(SH - (siy - half) + bayPad);
      hasTailBand = !mob && iconRise > pocket.ph + 14;
      tailBandH = hasTailBand ? Math.max(60, iconRise - (padY + 54) + 6) : 0;
      footH = hasTailBand ? 44 : Math.max(66, bh - padY);
    } else if (sideCenter) {
      const iconDepth = port === "left-center" ? six : SW - six;
      bw = Math.ceil(Math.max(pocket.pw, iconDepth + half) + bayPad);
      bh = Math.ceil(Math.max(pocket.ph, 2 * (Math.abs(siy - SH * 0.5) + half)) + 2 * bayPad);
      indentX = Math.max(0, bw - padX + 12);
    } else {
      bh = Math.ceil(Math.max(pocket.ph, SH - (siy - half)) + bayPad);
      tailBandH = mob ? 0 : Math.max(66, bh - (padY + 76) + 8);
      footH = mob ? Math.max(98, bh - padY + 10) : Math.max(66, pocket.ph - padY + 4);
      mobFootH = Math.max(98, bh - padY + 10);
    }

    return {
      port,
      pocket,
      arrow,
      targetScale,
      iconUx,
      iconUy,
      ux: retUx,
      uy: retUy,
      joule: { x: jx, y: jy },
      icon: { x: ix, y: iy, stageX: six, stageY: siy, size: dockSize },
      bay: { bw, bh, indentX, topBandH, tailBandH, footH, mobHeadH, mobFootH, turretW, turretGap, hasTailBand },
    };
  }

  function getStagePocketSpec(port?: string, id = activeModule || diveFocusId) {
    if (id) return computeRigDockLayout(id).pocket;
    if (viewW <= 820) return { notched: true, margin: 6, pw: 98, ph: 52, chamfer: 8 };
    if (port === "bottom-center") return { notched: true, margin: 10, pw: 148, ph: 72, chamfer: 12 };
    if (port === "left-center" || port === "right-center") return { notched: true, margin: 10, pw: 146, ph: 88, chamfer: 12 };
    return { notched: true, margin: 10, pw: 146, ph: 72, chamfer: 12 };
  }
  function computeStagePort(id: string): DockPort {
    return computeRigDockLayout(id).port;
  }
  function computeCornerDock(id: string) {
    const rig = computeRigDockLayout(id);
    return { x: rig.joule.x, y: rig.joule.y, ux: rig.ux, uy: rig.uy, arrow: rig.arrow, port: rig.port, targetScale: rig.targetScale };
  }
  function getDivePhases() {
    const retractPhase = Math.max(0, Math.min(1, diveClock / 0.38));
    const panPhase = Math.max(0, Math.min(1, (diveClock - 0.38) / 0.62));
    const easeRetract = retractPhase * retractPhase * (3 - 2 * retractPhase);
    const easePan = panPhase < 0.5 ? 4 * panPhase * panPhase * panPhase : 1 - Math.pow(-2 * panPhase + 2, 3) / 2;
    return { retractPhase, panPhase, easeRetract, easePan };
  }
  function getCoreScreenState() {
    const mob = viewW <= 820;
    const hub = mob
      ? mobileHubSnapshot && mobileHubSnapshot.id === diveFocusId
        ? mobileHubSnapshot.joule
        : { x: viewW * 0.5, y: 142, scale: 168 / 260 }
      : { ...worldToScreen(0, 0), scale: cam.scale };
    if (!diveFocusId || diveClock <= 0.38) {
      return { x: hub.x, y: hub.y, scale: hub.scale, dock: null as ReturnType<typeof computeCornerDock> | null };
    }
    const dock = computeCornerDock(diveFocusId);
    const { easePan } = getDivePhases();
    return {
      x: hub.x + (dock.x - hub.x) * easePan,
      y: hub.y + (dock.y - hub.y) * easePan,
      scale: hub.scale + (dock.targetScale - hub.scale) * easePan,
      dock,
    };
  }
  function getHubAnchorScreenPoint(id: string): Point {
    if (viewW <= 820) {
      if (mobileHubSnapshot && mobileHubSnapshot.id === id) return mobileHubSnapshot.icon;
      const v = getMobileHubVector(id);
      return id === "chat" ? { x: viewW * 0.5, y: 142 } : { x: viewW * 0.5 + v.x, y: 142 + v.y };
    }
    if (id === "chat") return worldToScreen(0, 0);
    const wp = getAnchorWorldPos(id);
    return worldToScreen(wp.x, wp.y);
  }

  function getJouleScreenRect(cs = getCoreScreenState()): ScreenRect {
    if (viewW <= 820 && !document.body.classList.contains("in-module")) {
      const hub = mobileHubSnapshot && mobileHubSnapshot.id === diveFocusId
        ? mobileHubSnapshot.joule
        : { x: viewW * 0.5, y: 142, scale: 168 / 260 };
      const w = 260 * hub.scale;
      const h = w * (112 / 168);
      return rectFromCenter(hub.x, hub.y, w, h);
    }
    return rectFromCenter(cs.x, cs.y, 260 * cs.scale, 175 * cs.scale);
  }

  function measureStageRestRig(id = diveFocusId, captureHubOrigin = false): void {
    if (!id || !moduleStage.hasChildNodes()) return;
    const prevTransform = moduleStage.style.transform;
    moduleStage.style.transform = "";
    const sRect = moduleStage.getBoundingClientRect();
    const portEl = moduleStage.querySelector("[data-port-dock]") || moduleStage.querySelector("[data-mini-sprite]");
    const pRect = portEl ? portEl.getBoundingClientRect() : null;
    if (sRect.width > 0 && pRect && pRect.width > 0) {
      const restStageCenter = { x: sRect.left + sRect.width * 0.5, y: sRect.top + sRect.height * 0.5 };
      const restPortCenter = { x: pRect.left + pRect.width * 0.5, y: pRect.top + pRect.height * 0.5 };
      let hubStartScreen = stageRigMetrics && stageRigMetrics.id === id ? stageRigMetrics.hubStartScreen : null;
      if (captureHubOrigin || !hubStartScreen) {
        if (viewW <= 820 && mobileHubSnapshot && mobileHubSnapshot.id === id) {
          hubStartScreen = mobileHubSnapshot.icon;
        } else {
          const anchorEl = id === "diag" ? coreStatusPill : id === "chat" ? jouleWrap : nodeEls.get(id)?.querySelector(".obj-stage");
          const aRect = diveClock < 0.02 && anchorEl ? anchorEl.getBoundingClientRect() : null;
          hubStartScreen = aRect && aRect.width > 4
            ? { x: aRect.left + aRect.width * 0.5, y: aRect.top + aRect.height * 0.5 }
            : getHubAnchorScreenPoint(id);
        }
      }
      const isSettled = activeModule === id && diveClock >= 0.999 && Math.abs(diveTarget - diveClock) <= 0.0005;
      stageRigMetrics = {
        id,
        shiftY: 0,
        restStageCenter,
        restPortCenter,
        restPortSize: { width: pRect.width, height: pRect.height },
        restPortOffset: { x: restPortCenter.x - restStageCenter.x, y: restPortCenter.y - restStageCenter.y },
        hubStartScreen,
        settled: isSettled,
      };
      stageSpriteScreenAnchor = restPortCenter;
    }
    if (diveClock < 0.999 && !reducedMotion) moduleStage.style.transform = prevTransform;
  }

  function syncCoreAndChoreography(): void {
    const { retractPhase, panPhase, easePan } = getDivePhases();
    const cs = getCoreScreenState();
    if (diveFocusId && moduleStage.hasChildNodes()) {
      if (!stageRigMetrics || stageRigMetrics.id !== diveFocusId) {
        measureStageRestRig(diveFocusId, true);
      } else if (activeModule === diveFocusId && panPhase >= 0.999 && Math.abs(diveTarget - diveClock) <= 0.0005 && !stageRigMetrics.settled) {
        measureStageRestRig(activeModule, false);
      }
    }
    const showDockBadge = Boolean(activeModule && cs.dock && diveClock > 0.76);
    if (showDockBadge && cs.dock) {
      const badgeKey = `${viewW <= 820 ? "m" : "d"}:${cs.dock.arrow}`;
      if (jouleDockBadge.hidden) jouleDockBadge.hidden = false;
      if (jouleDockArrow.textContent !== cs.dock.arrow) jouleDockArrow.textContent = cs.dock.arrow;
      if (!dockBadgeSize || dockBadgeSizeKey !== badgeKey) {
        const bw = jouleDockBadge.offsetWidth;
        const bh = jouleDockBadge.offsetHeight;
        if (bw > 0 && bh > 0) {
          dockBadgeSize = { width: bw, height: bh };
          dockBadgeSizeKey = badgeKey;
        }
      }
    }

    if (viewW <= 820 && !diveFocusId && diveClock <= 0.001) {
      coreAnchor.style.transform = "";
    } else {
      coreAnchor.style.transform = `translate3d(${(cs.x - 130).toFixed(2)}px, ${(cs.y - 87.5).toFixed(2)}px, 0) scale(${cs.scale.toFixed(4)})`;
    }

    const chromeAlpha = Math.max(0, 1 - retractPhase * 2.4);
    coreStatusPill.style.opacity = chromeAlpha.toFixed(3);
    coreStatusPill.style.pointerEvents = diveClock < 0.04 ? "auto" : "none";
    loginForm.style.opacity = chromeAlpha.toFixed(3);
    loginForm.style.pointerEvents = !state.authenticated && diveClock < 0.04 ? "auto" : "none";
    commandBox.style.opacity = chromeAlpha.toFixed(3);
    commandBox.style.pointerEvents = state.authenticated && diveClock < 0.04 ? "auto" : "none";

    const stageFade = Math.max(0, Math.min(1, (panPhase - 0.04) / 0.64));
    const handoff = Math.max(0, Math.min(1, (diveClock - 0.8) / 0.16));
    if (diveFocusId) {
      moduleBackdrop.style.opacity = Math.max(0, Math.min(1, panPhase * 1.35)).toFixed(3);
      moduleBackdrop.style.pointerEvents = activeModule && diveClock >= 0.72 ? "auto" : "none";
      moduleStage.style.opacity = stageFade.toFixed(3);
      moduleStage.style.pointerEvents = activeModule && diveClock >= 0.72 ? "auto" : "none";
      if (stageRigMetrics && stageRigMetrics.id === diveFocusId) {
        if (panPhase >= 0.999) {
          moduleStage.style.transform = "";
        } else {
          const hubPt = viewW <= 820 ? stageRigMetrics.hubStartScreen : getHubAnchorScreenPoint(diveFocusId);
          const s0 = 0.24;
          const sc = s0 + (1 - s0) * easePan;
          const portNowX = hubPt.x + (stageRigMetrics.restPortCenter.x - hubPt.x) * easePan;
          const portNowY = hubPt.y + (stageRigMetrics.restPortCenter.y - hubPt.y) * easePan;
          const tx = portNowX - stageRigMetrics.restStageCenter.x - stageRigMetrics.restPortOffset.x * sc;
          const dy = portNowY - stageRigMetrics.restStageCenter.y - stageRigMetrics.restPortOffset.y * sc;
          moduleStage.style.transform = `translate3d(${tx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
        }
      }
      const miniSp = stageMiniSpriteEl && stageMiniSpriteEl.isConnected
        ? stageMiniSpriteEl
        : (stageMiniSpriteEl = moduleStage.querySelector<HTMLElement>("[data-mini-sprite]"));
      if (miniSp) miniSp.style.opacity = (NODES.some((n) => n.id === diveFocusId) && viewW > 820 ? handoff : 1).toFixed(3);
    } else {
      moduleBackdrop.style.opacity = "";
      moduleBackdrop.style.pointerEvents = "";
      moduleStage.style.opacity = "";
      moduleStage.style.pointerEvents = "";
    }
    if (!activeModule && diveClock <= 0.38 && moduleStage.hasChildNodes()) {
      moduleStage.replaceChildren();
      delete moduleStage.dataset.module;
      delete moduleStage.dataset.port;
      delete moduleBackdrop.dataset.port;
      delete document.body.dataset.port;
      document.body.style.removeProperty("--hud-dock-clear");
      moduleStage.classList.remove("has-notch");
      moduleStage.style.clipPath = "";
      moduleStage.style.transform = "";
      stageSpriteScreenAnchor = null;
      stageRigMetrics = null;
      stageMiniSpriteEl = null;
    }

    for (let i = 0; i < NODES.length; i++) {
      const node = NODES[i]!;
      const el = nodeEls.get(node.id);
      const rec = edgeRecords.find((r) => r.id === node.id);
      if (!el) continue;
      const cap = el.querySelector<HTMLElement>(".obj-caption");
      const ret = el.querySelector<HTMLElement>(".obj-reticle");

      if (diveFocusId && diveClock > 0.001) {
        if (node.id === diveFocusId) {
          if (panPhase <= 0.001) {
            el.style.left = `${node.x}px`;
            el.style.top = `${node.y}px`;
            el.style.opacity = "1";
            el.style.pointerEvents = "none";
            el.style.transform = "translate3d(-50%, -50%, 0)";
            if (cap) cap.style.opacity = "";
            if (ret) ret.style.opacity = "";
            if (rec) {
              rec.group.style.opacity = "1";
              rec.base.style.strokeDasharray = "";
              rec.base.style.strokeDashoffset = "";
              rec.glow.style.strokeDasharray = "";
              rec.glow.style.strokeDashoffset = "";
              rec.socketNode.style.opacity = "";
              rec.vias.style.opacity = "";
            }
          } else {
            const miniPx = viewW <= 820 ? 32 : 40;
            const targetScale = miniPx / (88 * Math.max(0.4, cam.scale));
            const curScale = 1 + (targetScale - 1) * easePan;
            let wx = node.x;
            let wy = node.y;
            if (stageSpriteScreenAnchor) {
              const dstWx = (stageSpriteScreenAnchor.x - viewW * 0.5) / cam.scale + cam.x;
              const dstWy = (stageSpriteScreenAnchor.y - viewH * 0.5) / cam.scale + cam.y;
              wx = node.x + (dstWx - node.x) * easePan;
              wy = node.y + (dstWy + 17.5 * targetScale - node.y) * easePan;
            }
            el.style.left = `${wx.toFixed(1)}px`;
            el.style.top = `${wy.toFixed(1)}px`;
            el.style.opacity = Math.max(0, 1 - handoff).toFixed(3);
            el.style.pointerEvents = "none";
            el.style.transform = `translate3d(-50%, -50%, 0) scale(${curScale.toFixed(4)})`;
            if (cap) cap.style.opacity = Math.max(0, 1 - panPhase * 3.5).toFixed(3);
            if (ret) ret.style.opacity = "0";
            if (rec) rec.group.style.opacity = "0";
          }
        } else {
          const rawP = Math.max(0, Math.min(1, retractPhase * 1.18 - i * 0.022));
          const e = rawP * rawP * (3 - 2 * rawP);
          const wx = node.x * (1 - e);
          const wy = (node.y - 17.5) * (1 - e) + 17.5 * (1 - e);
          if (rec?.sampler) {
            const dash = `${rec.totalLen.toFixed(1)} ${rec.totalLen.toFixed(1)}`;
            const off = (rec.totalLen * e).toFixed(1);
            rec.base.style.strokeDasharray = dash;
            rec.base.style.strokeDashoffset = off;
            rec.glow.style.strokeDasharray = dash;
            rec.glow.style.strokeDashoffset = off;
            rec.socketNode.style.opacity = e > 0.12 ? "0" : "";
            rec.vias.style.opacity = Math.max(0, 1 - e * 1.6).toFixed(2);
            rec.group.style.opacity = Math.max(0, 1 - e * 0.94).toFixed(3);
          }
          el.style.left = `${wx.toFixed(1)}px`;
          el.style.top = `${wy.toFixed(1)}px`;
          el.style.opacity = Math.max(0, Math.pow(1 - e, 1.35)).toFixed(3);
          el.style.pointerEvents = "none";
          el.style.transform = `translate3d(-50%, -50%, 0) scale(${(1 - 0.78 * e).toFixed(3)})`;
          if (cap) cap.style.opacity = "";
          if (ret) ret.style.opacity = "";
        }
      } else {
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
        el.style.opacity = "";
        el.style.pointerEvents = "";
        el.style.transform = "translate3d(-50%, -50%, 0)";
        if (cap) cap.style.opacity = "";
        if (ret) ret.style.opacity = "";
        if (rec) {
          rec.base.style.strokeDasharray = "";
          rec.base.style.strokeDashoffset = "";
          rec.glow.style.strokeDasharray = "";
          rec.glow.style.strokeDashoffset = "";
          rec.socketNode.style.opacity = "";
          rec.vias.style.opacity = "";
          rec.group.style.opacity = "";
        }
      }
    }

    if (showDockBadge && activeModule && cs.dock) {
      const jRect = getJouleScreenRect(cs);
      const bw = dockBadgeSize?.width || 24;
      const bh = dockBadgeSize?.height || 20;
      const port = cs.dock.port || (moduleStage.dataset.port as DockPort) || computeStagePort(activeModule);
      const pos = computeJouleDockBadgePlacement(jRect, bw, bh, activeModule, port, viewW, viewH);
      jouleDockBadge.style.left = `${pos.x}px`;
      jouleDockBadge.style.top = `${pos.y}px`;
      jouleDockBadge.classList.add("is-visible");
    } else {
      jouleDockBadge.classList.remove("is-visible");
      if (diveClock < 0.65) jouleDockBadge.hidden = true;
    }

    syncPortalGeometry(cs);
  }

  function lerpRect(a: ScreenRect, b: ScreenRect, t: number): ScreenRect {
    const k = Math.max(0, Math.min(1, t));
    const left = a.left + (b.left - a.left) * k;
    const top = a.top + (b.top - a.top) * k;
    const width = a.width + (b.width - a.width) * k;
    const height = a.height + (b.height - a.height) * k;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  function updateStageChassisOutline(el = moduleStage): void {
    if (!el || !el.hasChildNodes()) return;
    const port = el.dataset.port as DockPort | undefined;
    const spec = getStagePocketSpec(port);
    const W = el.offsetWidth;
    const H = el.offsetHeight;
    if (!spec.notched || W < 40 || H < 40) {
      el.classList.remove("has-notch");
      el.style.clipPath = "";
      el.querySelector(":scope > .stage-chassis-svg")?.remove();
      return;
    }

    const { pw, ph, chamfer: ch } = spec;
    const sideCenter = port === "left-center" || port === "right-center";
    const sideX = (depth: number) => port === "left-center" ? depth : W - depth;
    let sideCut: [number, number][] = [];
    let pts: [number, number][];
    if (port === "top-left") {
      pts = [[pw, 0], [W, 0], [W, H], [0, H], [0, ph], [pw - ch, ph], [pw, ph - ch]];
    } else if (port === "top-right") {
      pts = [[0, 0], [W - pw, 0], [W - pw, ph - ch], [W - pw + ch, ph], [W, ph], [W, H], [0, H]];
    } else if (port === "bottom-left") {
      pts = [[0, 0], [W, 0], [W, H], [pw, H], [pw, H - ph + ch], [pw - ch, H - ph], [0, H - ph]];
    } else if (port === "bottom-right") {
      pts = [[0, 0], [W, 0], [W, H - ph], [W - pw + ch, H - ph], [W - pw, H - ph + ch], [W - pw, H], [0, H]];
    } else if (sideCenter) {
      const ty = Math.max(0, Math.round(H * 0.5 - ph * 0.5));
      const by = Math.min(H, ty + ph);
      const bevel = Math.min(ch, pw, (by - ty) * 0.5);
      sideCut = [
        [sideX(0), by], [sideX(pw - bevel), by], [sideX(pw), by - bevel],
        [sideX(pw), ty + bevel], [sideX(pw - bevel), ty], [sideX(0), ty],
      ];
      pts = [[sideX(0), 0], [sideX(W), 0], [sideX(W), H], [sideX(0), H], ...sideCut];
    } else {
      const lx = Math.round(W * 0.5 - pw * 0.5);
      const rx = lx + pw;
      pts = [[0, 0], [W, 0], [W, H], [rx, H], [rx, H - ph + ch], [rx - ch, H - ph], [lx + ch, H - ph], [lx, H - ph + ch], [lx, H], [0, H]];
    }

    el.classList.add("has-notch");
    el.style.clipPath = `polygon(${pts.map(([x, y]) => `${x}px ${y}px`).join(", ")})`;

    let svg = el.querySelector<SVGSVGElement>(":scope > .stage-chassis-svg");
    if (!svg) {
      svg = document.createElementNS(SVG_NS, "svg");
      svg.classList.add("stage-chassis-svg");
      svg.setAttribute("aria-hidden", "true");
      const bayFill = document.createElementNS(SVG_NS, "polygon");
      bayFill.classList.add("stage-chassis-bay-fill");
      const bayWall = document.createElementNS(SVG_NS, "path");
      bayWall.classList.add("stage-chassis-bay");
      const viaA = document.createElementNS(SVG_NS, "rect");
      viaA.classList.add("stage-chassis-via");
      viaA.setAttribute("width", "3");
      viaA.setAttribute("height", "3");
      const viaB = document.createElementNS(SVG_NS, "rect");
      viaB.classList.add("stage-chassis-via");
      viaB.setAttribute("width", "3");
      viaB.setAttribute("height", "3");
      const poly = document.createElementNS(SVG_NS, "polygon");
      poly.classList.add("stage-chassis-poly");
      svg.append(bayFill, bayWall, viaA, viaB, poly);
      el.appendChild(svg);
    }
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const poly = svg.querySelector(".stage-chassis-poly")!;
    const strokePts = pts.map(([x, y]) => `${x <= 0 ? 0.5 : x >= W ? W - 0.5 : x},${y <= 0 ? 0.5 : y >= H ? H - 0.5 : y}`).join(" ");
    poly.setAttribute("points", strokePts);

    const modId = el === moduleStage ? activeModule || diveFocusId : el.dataset.module;
    const rig = modId ? computeRigDockLayout(modId) : null;
    const bayFill = svg.querySelector(".stage-chassis-bay-fill");
    const bayWall = svg.querySelector(".stage-chassis-bay");
    const vias = svg.querySelectorAll(".stage-chassis-via");
    if (rig && bayFill && bayWall) {
      const bw = Math.min(W - 40, rig.bay.bw);
      const bh = Math.min(sideCenter ? H : H - 40, rig.bay.bh);
      const c = Math.max(8, ch);
      let fillPts: [number, number][] = [];
      let wallD = "";
      let v1 = { x: 0, y: 0 };
      let v2 = { x: 0, y: 0 };
      if (port === "top-left") {
        fillPts = [[pw, 0], [bw, 0], [bw, bh - c], [bw - c, bh], [0, bh], [0, ph], [pw - ch, ph], [pw, ph - ch]];
        wallD = `M ${bw} 0.5 L ${bw} ${bh - c} L ${bw - c} ${bh} L 0.5 ${bh}`;
        v1 = { x: bw - 1.5, y: bh - c - 1.5 };
        v2 = { x: bw - c - 1.5, y: bh - 1.5 };
      } else if (port === "top-right") {
        fillPts = [[W - pw, 0], [W - bw, 0], [W - bw, bh - c], [W - bw + c, bh], [W, bh], [W, ph], [W - pw + ch, ph], [W - pw, ph - ch]];
        wallD = `M ${W - bw} 0.5 L ${W - bw} ${bh - c} L ${W - bw + c} ${bh} L ${W - 0.5} ${bh}`;
        v1 = { x: W - bw - 1.5, y: bh - c - 1.5 };
        v2 = { x: W - bw + c - 1.5, y: bh - 1.5 };
      } else if (port === "bottom-left") {
        fillPts = [[0, H - ph], [0, H - bh], [bw - c, H - bh], [bw, H - bh + c], [bw, H], [pw, H], [pw, H - ph + ch], [pw - ch, H - ph]];
        wallD = `M 0.5 ${H - bh} L ${bw - c} ${H - bh} L ${bw} ${H - bh + c} L ${bw} ${H - 0.5}`;
        v1 = { x: bw - c - 1.5, y: H - bh - 1.5 };
        v2 = { x: bw - 1.5, y: H - bh + c - 1.5 };
      } else if (port === "bottom-right") {
        fillPts = [[W, H - ph], [W, H - bh], [W - bw + c, H - bh], [W - bw, H - bh + c], [W - bw, H], [W - pw, H], [W - pw, H - ph + ch], [W - pw + ch, H - ph]];
        wallD = `M ${W - 0.5} ${H - bh} L ${W - bw + c} ${H - bh} L ${W - bw} ${H - bh + c} L ${W - bw} ${H - 0.5}`;
        v1 = { x: W - bw + c - 1.5, y: H - bh - 1.5 };
        v2 = { x: W - bw - 1.5, y: H - bh + c - 1.5 };
      } else if (sideCenter) {
        const ty = Math.round((H - bh) * 0.5);
        const by = ty + bh;
        const bevel = Math.min(c, bw, bh * 0.5);
        const x = sideX(bw);
        const bendX = sideX(bw - bevel);
        fillPts = [[sideX(0), ty], [bendX, ty], [x, ty + bevel], [x, by - bevel], [bendX, by], [sideX(0), by], ...sideCut];
        wallD = `M ${sideX(0.5)} ${ty} L ${bendX} ${ty} L ${x} ${ty + bevel} L ${x} ${by - bevel} L ${bendX} ${by} L ${sideX(0.5)} ${by}`;
        v1 = { x: x - 1.5, y: ty + bevel - 1.5 };
        v2 = { x: x - 1.5, y: by - bevel - 1.5 };
      } else {
        const lx = Math.round(W * 0.5 - pw * 0.5);
        const rx = lx + pw;
        const tlx = Math.round(W * 0.5 - rig.bay.turretW * 0.5);
        const trx = tlx + rig.bay.turretW;
        fillPts = [[lx + ch, H - ph], [tlx, H - ph], [tlx, H - bh + c], [tlx + c, H - bh], [trx - c, H - bh], [trx, H - bh + c], [trx, H - ph], [rx - ch, H - ph]];
        wallD = `M ${lx + ch} ${H - ph} L ${tlx} ${H - ph} L ${tlx} ${H - bh + c} L ${tlx + c} ${H - bh} L ${trx - c} ${H - bh} L ${trx} ${H - bh + c} L ${trx} ${H - ph} L ${rx - ch} ${H - ph}`;
        v1 = { x: tlx + c - 1.5, y: H - bh - 1.5 };
        v2 = { x: trx - c - 1.5, y: H - bh - 1.5 };
      }
      bayFill.setAttribute("points", fillPts.map(([x, y]) => `${x},${y}`).join(" "));
      bayWall.setAttribute("d", wallD);
      if (vias[0]) { vias[0].setAttribute("x", v1.x.toFixed(1)); vias[0].setAttribute("y", v1.y.toFixed(1)); }
      if (vias[1]) { vias[1].setAttribute("x", v2.x.toFixed(1)); vias[1].setAttribute("y", v2.y.toFixed(1)); }
    }
  }

  function buildPortToJoulePoints(portRect: ScreenRect, jRect: ScreenRect): Point[] {
    const pcx = portRect.left + portRect.width * 0.5;
    const pcy = portRect.top + portRect.height * 0.5;
    const jcx = jRect.left + jRect.width * 0.5;
    const jcy = jRect.top + jRect.height * 0.5;
    const pBox = { left: portRect.left + 1, right: portRect.right - 1, top: portRect.top + 1, bottom: portRect.bottom - 1, width: Math.max(2, portRect.width - 2), height: Math.max(2, portRect.height - 2) };
    const ix = jRect.width * 0.06;
    const iy = jRect.height * 0.1;
    const jBox = { left: jRect.left + ix, right: jRect.right - ix, top: jRect.top + iy, bottom: jRect.bottom - iy, width: Math.max(4, jRect.width - 2 * ix), height: Math.max(4, jRect.height - 2 * iy) };
    return routeOrthogonal45(rectEdgePoint(pBox, jcx, jcy), rectEdgePoint(jBox, pcx, pcy));
  }

  function computeAnimatedNodeStageRect(nodeId: string, easePan: number, panPhase: number): ScreenRect | null {
    const node = NODES.find((n) => n.id === nodeId);
    if (!node) return null;
    const rec = edgeRecords.find((r) => r.id === nodeId);
    const objOffsetY = rec ? rec.objOffsetY : -17.5;
    if (panPhase <= 0.001) {
      const c = worldToScreen(node.x, node.y + objOffsetY);
      const sz = 88 * cam.scale;
      return rectFromCenter(c.x, c.y, sz, sz);
    }
    const miniPx = viewW <= 820 ? 32 : 40;
    const targetScale = miniPx / (88 * Math.max(0.4, cam.scale));
    const curScale = 1 + (targetScale - 1) * easePan;
    let wx = node.x;
    let wy = node.y;
    if (stageSpriteScreenAnchor) {
      const dstWx = (stageSpriteScreenAnchor.x - viewW * 0.5) / cam.scale + cam.x;
      const dstWy = (stageSpriteScreenAnchor.y - viewH * 0.5) / cam.scale + cam.y;
      wx = node.x + (dstWx - node.x) * easePan;
      wy = node.y + (dstWy + 17.5 * targetScale - node.y) * easePan;
    }
    const c = worldToScreen(wx, wy + objOffsetY * curScale);
    const sz = 88 * curScale * cam.scale;
    return rectFromCenter(c.x, c.y, sz, sz);
  }

  function computeAnimatedPortRect(id: string, easePan: number, panPhase: number): ScreenRect | null {
    if (!stageRigMetrics || stageRigMetrics.id !== id) return null;
    if (panPhase >= 0.999) {
      return rectFromCenter(
        stageRigMetrics.restPortCenter.x,
        stageRigMetrics.restPortCenter.y,
        stageRigMetrics.restPortSize.width,
        stageRigMetrics.restPortSize.height,
      );
    }
    const hubPt = viewW <= 820 ? stageRigMetrics.hubStartScreen : getHubAnchorScreenPoint(id);
    const s0 = 0.24;
    const sc = s0 + (1 - s0) * easePan;
    const cx = hubPt.x + (stageRigMetrics.restPortCenter.x - hubPt.x) * easePan;
    const cy = hubPt.y + (stageRigMetrics.restPortCenter.y - hubPt.y) * easePan;
    return rectFromCenter(cx, cy, stageRigMetrics.restPortSize.width * sc, stageRigMetrics.restPortSize.height * sc);
  }

  function syncPortalGeometry(cs = getCoreScreenState()): void {
    if (!diveFocusId || diveClock < 0.38) {
      portalTraceSampler = null;
      hidePortalSvgPool(portalTraceSvg, portalSvgPool);
      return;
    }
    const jRect = getJouleScreenRect(cs);
    if (jRect.width <= 0) {
      portalTraceSampler = null;
      hidePortalSvgPool(portalTraceSvg, portalSvgPool);
      return;
    }

    const { panPhase, easePan } = getDivePhases();
    const isAtRest = diveClock >= 0.999 && Math.abs(diveTarget - diveClock) <= 0.0005;
    let portRect = computeAnimatedPortRect(diveFocusId, easePan, panPhase);
    if (!portRect && isAtRest) {
      const portEl = moduleStage.querySelector("[data-port-dock]") || moduleStage.querySelector("[data-mini-sprite]");
      const r = portEl ? portEl.getBoundingClientRect() : null;
      if (r && r.width > 4) portRect = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    }
    const isDesktopNode = viewW > 820 && NODES.some((n) => n.id === diveFocusId);
    const handoff = Math.max(0, Math.min(1, (diveClock - 0.8) / 0.16));
    let mapRect: ScreenRect | null = null;
    if (isDesktopNode && (!portRect || handoff < 0.99)) {
      mapRect = computeAnimatedNodeStageRect(diveFocusId, easePan, panPhase);
    } else if (!portRect && diveFocusId === "chat") {
      mapRect = jRect;
    }
    const hasPort = Boolean(portRect && portRect.width > 4);
    const hasMap = Boolean(mapRect && mapRect.width > 4);

    let iconRect: ScreenRect | null = null;
    if (isDesktopNode) {
      if (hasPort && hasMap && portRect && mapRect) {
        iconRect = handoff >= 0.99 ? portRect : handoff <= 0.01 ? mapRect : lerpRect(mapRect, portRect, handoff);
      } else {
        iconRect = hasPort ? portRect : hasMap ? mapRect : null;
      }
    } else {
      iconRect = hasPort ? portRect : hasMap ? mapRect : null;
    }
    if (!iconRect) {
      portalTraceSampler = null;
      hidePortalSvgPool(portalTraceSvg, portalSvgPool);
      return;
    }

    const pts = buildPortToJoulePoints(iconRect, jRect);
    if (pts.length < 2) {
      portalTraceSampler = null;
      hidePortalSvgPool(portalTraceSvg, portalSvgPool);
      return;
    }

    portalTraceSampler = buildPolylineSampler(pts);
    const d = pointsToPathD(pts);
    const faulty = (diveFocusId === "qq" || diveFocusId === "diag") && isFault();
    const unconf = !faulty && diveFocusId === "qq" && state.qqHealth === "unconfigured";
    const toneCls = faulty ? "is-fault" : unconf ? "is-unconfigured" : "";
    portalSvgPool = syncPortalSvgPool(
      portalTraceSvg,
      portalSvgPool,
      pts,
      d,
      toneCls,
      (tag) => document.createElementNS(SVG_NS, tag),
    );
  }

  function pulseAnchor(id: string): void {
    const anchorEl = getAnchorEl(id);
    if (!anchorEl || reducedMotion) return;
    anchorEl.classList.remove("is-anchor-pulsing");
    void (anchorEl as HTMLElement).offsetWidth;
    anchorEl.classList.add("is-anchor-pulsing");
    setTimeout(() => anchorEl.classList.remove("is-anchor-pulsing"), 440);
  }

  const ROUTE_MODULE_SET = new Set(["chat", "model", "usage", "qq", "im", "memory", "events", "cron", "sandbox", "mcp", "proposals", "diag"]);

  function normalizeModuleId(id: string): string {
    return id === "im" ? "qq" : id;
  }

  function parseRouteHash(): { module: string | null; subtab: string | null } {
    const raw = location.hash.replace(/^#/, "");
    if (!raw) return { module: null, subtab: null };
    if (raw.startsWith("v=")) {
      const val = decodeURIComponent(raw.slice(2));
      const [rawMod, rawSub] = val.split("/");
      if (rawMod && ROUTE_MODULE_SET.has(rawMod)) {
        const m = normalizeModuleId(rawMod);
        const sub = m === "memory" && rawSub === "memory-mind" ? "mind" : rawSub;
        const subs = MODULE_SUBTABS[m];
        const validSub = subs && sub && subs.includes(sub) ? sub : null;
        return { module: m, subtab: validSub };
      }
    }
    return { module: null, subtab: null };
  }

  function syncRouteHash(push = false): void {
    if (!state.authenticated) return;
    let nextHash = "";
    if (activeModule) {
      const routeId = activeModule === "qq" ? "im" : activeModule;
      const subs = MODULE_SUBTABS[activeModule];
      const sub =
        activeModule === "memory"
          ? state.memory.subtab
          : activeModule === "events"
            ? state.events.subtab
            : activeModule === "mcp"
              ? state.mcp.subtab
              : activeModule === "proposals"
                ? state.proposals.subtab
                : activeModule === "diag"
                  ? state.diag.subtab
                  : "";
      nextHash = subs && sub && subs.includes(sub) ? `#v=${routeId}/${sub}` : `#v=${routeId}`;
    }
    if (location.hash === nextHash) return;
    const url = location.pathname + location.search + nextHash;
    if (push) history.pushState(null, "", url);
    else history.replaceState(null, "", url);
  }

  let idleWarmupScheduled = false;
  function scheduleIdleModuleAssetWarmup(): void {
    if (idleWarmupScheduled || !state.authenticated) return;
    idleWarmupScheduled = true;
    const run = () => {
      if (!state.authenticated) return;
      if (document.hidden) {
        idleWarmupScheduled = false;
        return;
      }
      void ensureModuleAssetsLoaded();
      prefetchModule("chat");
    };
    const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    if (typeof ric === "function") {
      ric(run, { timeout: 1500 });
    } else {
      setTimeout(run, 300);
    }
  }

  function applyLockState(): void {
    const locked = !state.authenticated;
    document.body.classList.toggle("is-locked", locked);
    loginForm.hidden = !locked;
    commandBox.hidden = locked;
    logoutBtn.hidden = locked;
    if (locked) {
      commandInput.value = "";
      idleWarmupScheduled = false;
    } else {
      loginToken.value = "";
      commandInput.value = "";
      state.loginError = "";
      scheduleIdleModuleAssetWarmup();
    }
    loginMessageEl.textContent = state.loginError || "";
    loginMessageEl.classList.toggle("is-visible", Boolean(state.loginError));
  }

  function lockSessionUI(): void {
    cancelQueuedRefresh();
    springMemo.clear();
    if (activeModule) returnToHub({ skipHash: true });
    state.authenticated = false;
    state.envMenuOpen = false;
    envPop.classList.remove("open");
    envPop.hidden = true;
    hideSuggestions();
    bubbleHost.replaceChildren();
    moduleStage.replaceChildren();
    stageMiniSpriteEl = null;
    activeCounters.clear();
    requestPulses.length = 0;
    toastEl.classList.remove("show");
    toastEl.textContent = "";
    currentModuleMutator = null;
    for (const id of Object.keys(moduleReplies)) delete moduleReplies[id];
    applyLockState();
    refreshDynamicUI();
    requestAnimationFrame(() => {
      if (!state.authenticated) loginToken.focus({ preventScroll: true });
    });
  }

  function unlockSessionUI(): void {
    state.authenticated = true;
    state.loginError = "";
    applyLockState();
    refreshDynamicUI();
    if (!reducedMotion) {
      flashJouleCore();
      edgeRecords.forEach((rec) => { rec.sweepT = 0; rec.brightTimer = 0.85; });
      ensureLoop();
    }
    const parsed = parseRouteHash();
    if (parsed.module) enterModule(parsed.module, { subtab: parsed.subtab, skipPush: true });
  }

  function setModuleSubtab(id: string, subtab: string): void {
    if (!MODULE_SUBTABS[id]?.includes(subtab)) return;
    if (id === "memory") state.memory.subtab = subtab as typeof state.memory.subtab;
    else if (id === "events") state.events.subtab = subtab as typeof state.events.subtab;
    else if (id === "mcp") state.mcp.subtab = subtab as typeof state.mcp.subtab;
    else if (id === "proposals") state.proposals.subtab = subtab as typeof state.proposals.subtab;
    else if (id === "diag") state.diag.subtab = subtab as typeof state.diag.subtab;
  }

  function enterModule(rawId: string, opts: { subtab?: string | null; thread?: string; turnId?: string; skipPush?: boolean } = {}): void {
    if (!state.authenticated) return;
    const id = normalizeModuleId(rawId);
    if (!PANELS.find((p) => p.id === id)) return;
    state.envMenuOpen = false;
    envPop.classList.remove("open");
    envPop.hidden = true;
    if (opts.subtab) setModuleSubtab(id, opts.subtab);
    if (id === "chat") {
      const threadChanged = Boolean(
        opts.thread &&
          state.chat.threads.some((t) => t.key === opts.thread) &&
          state.chat.activeThread !== opts.thread,
      );
      if (opts.thread && state.chat.threads.some((t) => t.key === opts.thread)) {
        state.chat.activeThread = opts.thread;
        state.chat.viewingSubagentId = null;
      }
      if (opts.turnId && state.chat.turnTraces[opts.turnId]) {
        state.chat.activeTraceTurnId = opts.turnId;
        state.chat.selectedSpanId = null;
        state.chat.traceDetailExpanded = false;
      }
      if (threadChanged) {
        state.chat._scrollToBottom = true;
        state.chat._followBottom = true;
      }
    }
    if (id === "memory" && state.memory.subtab === "threads") void sync.loadMemoryThreads();
    if (activeModule === id) {
      scheduleActiveRefresh(true);
      syncRouteHash(false);
      return;
    }
    cancelQueuedRefresh();
    springMemo.clear();
    if (cronInterval !== null) { clearInterval(cronInterval); cronInterval = null; }
    if (!activeModule && diveClock < 0.02) captureMobileHubSnapshot(id);

    activeModule = id;
    diveFocusId = id;
    diveTarget = 1;
    syncFaultBlinkTimer();
    moduleStage.dataset.module = id;
    const initialPort = computeStagePort(id);
    moduleBackdrop.dataset.port = initialPort;
    document.body.dataset.port = initialPort;
    applyThemeVars(id);
    moduleStage.style.transform = "";

    if (id === "chat") {
      state.chat._scrollToBottom = true;
      state.chat._followBottom = true;
      state.chat._justScrolledBottom = false;
    }
    document.body.classList.add("in-module");
    pixelHandle?.redraw();
    flashJouleCore();
    bubbleHost.replaceChildren();
    moduleStage.scrollTop = 0;
    renderModuleStage(id);
    if (id === "chat") state.chat._justScrolledBottom = false;
    measureStageRestRig(id, true);
    if (!reducedMotion) syncCoreAndChoreography();
    syncRouteHash(!opts.skipPush);
    if (id === "cron" && cronInterval === null) {
      cronInterval = setInterval(tickCronCountdowns, 1000);
    }

    cam.tx = 0;
    cam.ty = 0;
    cam.tScale = getOverviewScale();
    cam.hasMomentum = false;
    refreshDynamicUI();
    void sync.loadModuleData(id);

    if (reducedMotion) {
      diveClock = 1;
      cam.x = cam.tx;
      cam.y = cam.ty;
      cam.scale = cam.tScale;
      syncStaticIfReduced();
      return;
    }
    ensureLoop();
  }

  function returnToHub(opts: { skipHash?: boolean } = {}): void {
    if (!activeModule) return;
    cancelQueuedRefresh();
    springMemo.clear();
    measureStageRestRig(activeModule, false);
    activeModule = null;
    diveTarget = 0;
    applyThemeVars("hub");
    if (cronInterval !== null) { clearInterval(cronInterval); cronInterval = null; }
    portalPulses.length = 0;
    jouleDockBadge.classList.remove("is-visible");
    jouleDockBadge.hidden = true;
    document.body.classList.remove("in-module");
    delete document.body.dataset.port;
    document.body.style.removeProperty("--hud-dock-clear");
    pixelHandle?.redraw();
    syncFaultBlinkTimer();
    if (!opts.skipHash) syncRouteHash(false);

    cam.tx = 0;
    cam.ty = 0;
    cam.tScale = getOverviewScale();
    cam.hasMomentum = false;
    refreshDynamicUI();

    if (reducedMotion) {
      diveClock = 0;
      diveFocusId = null;
      moduleStage.replaceChildren();
      delete moduleStage.dataset.module;
      delete moduleStage.dataset.port;
      delete moduleBackdrop.dataset.port;
      moduleStage.classList.remove("has-notch");
      moduleStage.style.clipPath = "";
      moduleStage.style.transform = "";
      stageSpriteScreenAnchor = null;
      stageRigMetrics = null;
      stageMiniSpriteEl = null;
      cam.x = cam.tx;
      cam.y = cam.ty;
      cam.scale = cam.tScale;
      syncStaticIfReduced();
      return;
    }
    ensureLoop();
  }

  function toggleModule(rawId: string): void {
    const id = normalizeModuleId(rawId);
    if (activeModule === id) returnToHub();
    else enterModule(id);
  }
  function summonModule(id: string): void {
    enterModule(id);
  }

  function resetToPanorama(collapseAll = true): void {
    if (collapseAll && activeModule) { returnToHub(); return; }
    cam.tx = 0;
    cam.ty = 0;
    cam.tScale = getOverviewScale();
    cam.hasMomentum = false;
    if (reducedMotion) { cam.x = cam.tx; cam.y = cam.ty; cam.scale = cam.tScale; }
    else ensureLoop();
    refreshDynamicUI();
    syncStaticIfReduced();
  }

  function setQQHealth(next: HealthTone): void {
    if (state.qqHealth === next) return;
    state.qqHealth = next;
    state.qq.circuitOpen = next === "degraded";
    renderObjectSprite("qq");
    drawCoreShield();
    const qqNode = NODES.find((n) => n.id === "qq");
    if (next === "degraded" && qqNode) {
      if (!reducedMotion) shockwaves.push({ wx: qqNode.x, wy: qqNode.y, life: 0, maxLife: 0.85, maxRadius: 140, color: "#ff5a36" });
      qqShakeMag = reducedMotion ? 0 : 10;
      spawnAmbientSpark(qqNode.x, qqNode.y, "#ff5a36", 16, 1.1);
      showNodeChip("qq", "IM 断线 · 1006", true);
    } else if (next === "ready") {
      const qqRec = edgeRecords.find((r) => r.id === "qq");
      if (qqRec && !reducedMotion) qqRec.sweepT = 0;
      showNodeChip("qq", "IM 在线", false);
    } else {
      showNodeChip("qq", "IM 未配置", false);
    }
    ensureLoop();
    syncFaultBlinkTimer();
    applyThemeVars();
    refreshDynamicUI();
    updateEdgeGeometry();
    if (activeModule === "diag" || activeModule === "qq" || activeModule === "chat") scheduleActiveRefresh(false);
    else if (activeModule) syncPortalGeometry();
    syncStaticIfReduced();
  }

  function tickCronCountdowns(): void {
    let anyChanged = false;
    for (const s of state.cron.schedules) {
      if (s.enabled && s.remainSec > 0) {
        s.remainSec -= 1;
        anyChanged = true;
      }
    }
    if (!anyChanged || activeModule !== "cron") return;
    moduleStage.querySelectorAll<HTMLElement>("[data-cron-cd]").forEach((el) => {
      const item = state.cron.schedules.find((s) => s.id === el.dataset.cronCd);
      if (item) el.textContent = item.enabled ? fmtSec(item.remainSec) : "暂停";
    });
  }

  function askJouleSelfIntrospect(promptText: string, replyText: string, originId: string | null = null, customMutator: ModuleCommandMutator | null = null): void {
    if (originId && activeModule === originId) {
      const mutReply = customMutator ? customMutator(promptText) : undefined;
      moduleReplies[originId] = mutReply || sync.askJoule(originId, promptText) || replyText;
      sendPortalPulse({
        dir: "toPortal",
        color: getActiveThemeColor(originId),
        duration: 0.28,
        onArrive: () => { flashJouleCore(); refreshActiveModule(); },
      });
      return;
    }
    sendEdgePulse("model", {
      dir: "toNode",
      color: "#fcdf00",
      duration: 0.36,
      onArrive: () => sendEdgePulse("model", {
        dir: "toCore",
        color: "#07bbd1",
        duration: 0.36,
        onArrive: () => { flashJouleCore(); showChatBubble(promptText, replyText); },
      }),
    });
  }

  function syncStagePortSlot(id: string, el = moduleStage): void {
    if (!id || !el) return;
    let sideSlot = el.querySelector<HTMLElement>(":scope > [data-side-slot]");
    if (!sideSlot) {
      sideSlot = document.createElement("div");
      sideSlot.className = "stage-side-slot";
      sideSlot.setAttribute("data-side-slot", "");
      el.appendChild(sideSlot);
    }
    const dockEl = el.querySelector<HTMLElement>("[data-port-dock]");
    if (!dockEl) return;
    const rig = computeRigDockLayout(id);
    const port = rig.port;
    el.dataset.port = port;
    el.dataset.tailDock = rig.bay.hasTailBand ? "1" : "0";
    if (el === moduleStage) {
      moduleBackdrop.dataset.port = port;
      document.body.dataset.port = port;
      document.body.style.setProperty("--hud-dock-clear", port === "top-right" ? `${rig.bay.bw + 24}px` : "14px");
    }
    el.style.setProperty("--bay-w", `${rig.bay.bw}px`);
    el.style.setProperty("--bay-h", `${rig.bay.bh}px`);
    el.style.setProperty("--bay-indent-x", `${rig.bay.indentX}px`);
    el.style.setProperty("--bay-top-band-h", `${rig.bay.topBandH}px`);
    el.style.setProperty("--bay-tail-band-h", `${rig.bay.tailBandH}px`);
    el.style.setProperty("--bay-foot-h", `${rig.bay.footH}px`);
    el.style.setProperty("--bay-mob-head-h", `${rig.bay.mobHeadH}px`);
    el.style.setProperty("--bay-mob-foot-h", `${rig.bay.mobFootH}px`);
    el.style.setProperty("--turret-gap", `${rig.bay.turretGap}px`);
    el.style.setProperty("--pocket-w", `${rig.pocket.pw + (viewW <= 820 ? 16 : 36)}px`);
    if (dockEl.parentElement !== sideSlot) sideSlot.appendChild(dockEl);
    dockEl.style.left = `${(rig.icon.stageX - rig.icon.size * 0.5).toFixed(2)}px`;
    dockEl.style.top = `${(rig.icon.stageY - rig.icon.size * 0.5).toFixed(2)}px`;
    if (el === moduleStage) updateStageChassisOutline(el);
  }

  function hydrateModuleCommon(id: string, el: HTMLElement, onJouleCommand: ModuleCommandMutator | null = null): void {
    if (!el.querySelector(":scope > .m-body")) {
      const bodyEl = document.createElement("div");
      bodyEl.className = "m-body";
      let footerEl: Element | null = null;
      for (const child of Array.from(el.children)) {
        if (child.matches("header.m-head, .m-tabs, [data-side-slot], .stage-chassis-svg")) continue;
        if (child.matches("footer.stage-joule-foot")) { footerEl = child; continue; }
        bodyEl.appendChild(child);
      }
      if (footerEl) el.insertBefore(bodyEl, footerEl);
      else el.appendChild(bodyEl);
    }
    syncStagePortSlot(id, el);
    const dockEl = el.querySelector<HTMLElement>("[data-port-dock]");
    if (dockEl && !dockEl.dataset.boundClick) {
      dockEl.dataset.boundClick = "1";
      dockEl.addEventListener("click", (e) => { e.stopPropagation(); returnToHub(); });
    }
    const mini = el.querySelector<HTMLCanvasElement>("[data-mini-sprite]");
    if (el === moduleStage) stageMiniSpriteEl = mini;
    if (mini) {
      const miniSize = viewW <= 820 ? 32 : 40;
      const miniVariant = id === "qq" ? state.qqHealth : id === "proposals" ? getNodeSpriteVariant("proposals") : id === "diag" && isFault() ? "f" : "n";
      const rows = id === "chat" ? CHAT_16 : id === "diag" ? SHIELD_12 : SPRITES[id] || SPRITES.model!;
      renderSmallGrid(
        mini,
        rows,
        miniSize,
        (ch) => {
          if (id === "diag" && isFault() && (ch === "G" || ch === "L" || ch === "E")) return (ch === "E" ? PAL.U : PAL.R) ?? null;
          return resolveSpriteColor(id, ch);
        },
        `mini:${id}:${miniSize}:${miniVariant}:${DPR}`,
      );
    }
    el.querySelectorAll<HTMLElement>("[data-ask-prompt]").forEach((btn) =>
      btn.addEventListener("click", () => {
        askJouleSelfIntrospect(btn.dataset.askPrompt!, btn.dataset.askReply || "", id, (txt) => onJouleCommand?.(btn.dataset.askAction || txt));
      }),
    );
    el.querySelector("[data-joule-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = (e.currentTarget as Element).querySelector<HTMLInputElement>(".stage-joule-input");
      const raw = inp?.value.trim() ?? "";
      if (!raw) return;
      if (inp) inp.value = "";
      askJouleSelfIntrospect(raw, `已执行「${raw}」`, id, (txt) => onJouleCommand?.(txt));
    });
    if (id === "chat" && state.chat._justScrolledBottom) {
      const streamBox = el.querySelector<HTMLElement>("#chat-stream-box");
      if (streamBox) pinChatStreamToBottom(streamBox, state.chat);
    }
  }

  function refreshActiveModule(): void {
    if (!activeModule) return;
    const prevBodyTop = moduleStage.querySelector(":scope > .m-body")?.scrollTop || 0;
    const prevStreamTop = moduleStage.querySelector("#chat-stream-box")?.scrollTop || 0;
    const prevTraceTop = moduleStage.querySelector(".trace-tree")?.scrollTop || 0;
    const prevPolicyTop = moduleStage.querySelector(".policy-matrix")?.scrollTop || 0;
    const prevFillTop = moduleStage.querySelector(".m-body > .hw-fill")?.scrollTop || 0;
    const prevPaneTop = moduleStage.querySelector(".m-scroll-pane")?.scrollTop || 0;
    const prevWbSideTop = moduleStage.querySelector(".hw-workbench-side")?.scrollTop || 0;
    const prevWbMainTop = moduleStage.querySelector(".hw-workbench-main")?.scrollTop || 0;
    const prevTableTop = moduleStage.querySelector(".hd-table-wrap")?.scrollTop || 0;
    const prevColTop = moduleStage.querySelector(".hd-col")?.scrollTop || 0;
    const keyedScrolls = new Map<string, number>();
    moduleStage.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((node) => {
      if (node.dataset.scrollKey && node.scrollTop > 0) keyedScrolls.set(node.dataset.scrollKey, node.scrollTop);
    });
    const activeEl = document.activeElement;
    const focusInfo =
      activeEl && moduleStage.contains(activeEl) && activeEl.id && (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement)
        ? { id: activeEl.id, start: activeEl.selectionStart, end: activeEl.selectionEnd }
        : null;

    renderModuleStage(activeModule);

    const newBody = moduleStage.querySelector(":scope > .m-body");
    if (newBody && prevBodyTop > 0) newBody.scrollTop = prevBodyTop;
    const newStream = moduleStage.querySelector<HTMLElement>("#chat-stream-box");
    if (state.chat._justScrolledBottom) {
      state.chat._justScrolledBottom = false;
      if (newStream) pinChatStreamToBottom(newStream, state.chat);
    } else if (newStream && prevStreamTop > 0) {
      newStream.scrollTop = prevStreamTop;
    }
    const newTrace = moduleStage.querySelector(".trace-tree");
    if (newTrace && prevTraceTop > 0) newTrace.scrollTop = prevTraceTop;
    const newPolicy = moduleStage.querySelector(".policy-matrix");
    if (newPolicy && prevPolicyTop > 0) newPolicy.scrollTop = prevPolicyTop;
    const newFill = moduleStage.querySelector(".m-body > .hw-fill");
    if (newFill && prevFillTop > 0) newFill.scrollTop = prevFillTop;
    const newPane = moduleStage.querySelector(".m-scroll-pane");
    if (newPane && prevPaneTop > 0) newPane.scrollTop = prevPaneTop;
    const newWbSide = moduleStage.querySelector(".hw-workbench-side");
    if (newWbSide && prevWbSideTop > 0) newWbSide.scrollTop = prevWbSideTop;
    const newWbMain = moduleStage.querySelector(".hw-workbench-main");
    if (newWbMain && prevWbMainTop > 0) newWbMain.scrollTop = prevWbMainTop;
    const newTable = moduleStage.querySelector(".hd-table-wrap");
    if (newTable && prevTableTop > 0) newTable.scrollTop = prevTableTop;
    const newCol = moduleStage.querySelector(".hd-col");
    if (newCol && prevColTop > 0) newCol.scrollTop = prevColTop;
    moduleStage.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((node) => {
      const top = node.dataset.scrollKey ? keyedScrolls.get(node.dataset.scrollKey) : undefined;
      if (top) node.scrollTop = top;
    });

    if (focusInfo) {
      const target = moduleStage.querySelector(`#${CSS.escape(focusInfo.id)}`);
      if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && !target.disabled) {
        target.focus({ preventScroll: true });
        if (typeof focusInfo.start === "number") {
          try { target.setSelectionRange(focusInfo.start, focusInfo.end); } catch {}
        }
      }
    }
    measureStageRestRig(activeModule, false);
    syncPortalGeometry();
  }

  function pulseCoreFromModule(color = getActiveThemeColor()): void {
    sendPortalPulse({ dir: "toPortal", color, duration: 0.26, onArrive: () => flashJouleCore() });
  }

  let refreshRafId: number | null = null;
  function cancelQueuedRefresh(): void {
    if (refreshRafId !== null) {
      cancelAnimationFrame(refreshRafId);
      refreshRafId = null;
    }
  }
  function scheduleActiveRefresh(syncNow = false): void {
    if (!activeModule) {
      cancelQueuedRefresh();
      return;
    }
    if (syncNow || document.hidden || typeof requestAnimationFrame !== "function") {
      cancelQueuedRefresh();
      refreshActiveModule();
      return;
    }
    if (refreshRafId !== null) return;
    refreshRafId = requestAnimationFrame(() => {
      refreshRafId = null;
      if (activeModule) refreshActiveModule();
    });
  }

  let sync!: D7SyncController;
  let currentModuleMutator: ModuleCommandMutator | null = null;
  const moduleCtx: ModCtx = {
    replies: moduleReplies,
    get sync() { return sync; },
    refresh: (opts) => scheduleActiveRefresh(Boolean(opts?.sync)),
    rehydrate: (id) => {
      hydrateModuleCommon(id, moduleStage, currentModuleMutator);
      if (activeModule === id && diveClock >= 0.999) {
        measureStageRestRig(id, false);
        syncPortalGeometry();
      }
    },
    refreshIfActive: (id, opts) => { if (activeModule === id) scheduleActiveRefresh(Boolean(opts?.sync)); },
    isModuleActive: (id) => activeModule === id,
    setSubtab: (id, subtab) => {
      if (!MODULE_SUBTABS[id]?.includes(subtab)) return;
      setModuleSubtab(id, subtab);
      if (id === "memory" && subtab === "threads") void sync.loadMemoryThreads();
      syncRouteHash(false);
      scheduleActiveRefresh(true);
    },
    navigate: (id, subtab = null, opts = {}) => enterModule(id, { ...opts, subtab }),
    sendOwnerMessage: (raw) => void sync.sendChat(raw),
    setQQHealth: (next) => setQQHealth(next),
    syncHub: () => refreshDynamicUI(),
    pulseCore: (color) => pulseCoreFromModule(color),
    burst: (btnEl) => spawnSaveTickBurst(btnEl),
    toast: (msg, isErr = false) => showToast(msg, isErr),
    springNum: (el, targetVal, fmtFn, startVal) => animateSpringNumber(el, targetVal, fmtFn, startVal),
  };

  const loadedRenderers = new Map<string, ModuleRenderer>();

  function renderModuleStage(id: string): void {
    const renderer = loadedRenderers.get(id);
    if (!renderer) {
      currentModuleMutator = null;
      void loadModuleRenderer(id).then((fn) => {
        loadedRenderers.set(id, fn);
        if (activeModule === id) {
          renderModuleStage(id);
          if (id === "chat") state.chat._justScrolledBottom = false;
          measureStageRestRig(id, !stageRigMetrics || stageRigMetrics.id !== id);
          syncCoreAndChoreography();
        }
      });
      return;
    }
    const mutator = renderer(moduleStage, state, moduleCtx);
    currentModuleMutator = typeof mutator === "function" ? mutator : null;
    hydrateModuleCommon(id, moduleStage, currentModuleMutator);
  }

  /* ---------------- Pixel Object Nodes & Dynamic Sync ---------------- */
  function getNodeHealth(id: string): string {
    if (id === "qq") return state.qqHealth === "degraded" ? "red" : state.qqHealth === "unconfigured" ? "muted" : "green";
    if (id === "proposals" && getProposalsActionableCount() > 0) return "amber";
    return "green";
  }
  function getNodeSummaryHTML(id: string): string {
    const propActionable = getProposalsActionableCount();
    const memCount = state.memory.overview.counts.memories || state.memory.items.filter((m) => m.status === "active").length;
    const map: Record<string, string> = {
      qq: state.qqHealth === "degraded" ? "1006" : state.qqHealth === "unconfigured" ? "未配置" : `${state.qq.allowGroups.length} 群`,
      model: `${escapeHtml(state.model.current.id.split("/").pop())} · <span class="m-num">${state.usage.requests.length}</span>`,
      memory: `<span class="m-num">${memCount}</span>`,
      events: `${state.events.sources.filter((s) => s.enabled).length}/${state.events.sources.length}`,
      cron: `${state.cron.schedules.filter((j) => j.enabled).length}/${state.cron.schedules.length}`,
      sandbox: `${escapeHtml(state.sandbox.resources.find((r) => r.id === state.sandbox.activeId)?.label || state.sandbox.activeId)}`,
      mcp: `${state.mcp.servers.filter((s) => s.enabled).length}/${state.mcp.servers.length}`,
      usage: `<span class="m-in">${(state.usage.totalIn || state.usage.requests.reduce((a, r) => a + r.inTok, 0)).toLocaleString("en-US")}</span>`,
      proposals: propActionable > 0 ? `<span class="m-num">${propActionable}</span>` : "✓",
    };
    return map[id] || "";
  }

  function buildNodes(): void {
    nodesLayer.replaceChildren();
    nodeEls.clear();
    for (const node of NODES) {
      const wrap = document.createElement("div");
      wrap.className = "node";
      wrap.dataset.id = node.id;
      wrap.dataset.health = getNodeHealth(node.id);
      wrap.style.left = `${node.x}px`;
      wrap.style.top = `${node.y}px`;
      setHtml(wrap, `
        <div class="pixel-obj" role="button" tabindex="0" aria-label="${node.title}">
          <div class="obj-stage">
            <canvas class="obj-sprite" width="88" height="88"></canvas>
            <div class="obj-reticle" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
          </div>
          <div class="obj-caption">
            <div class="obj-title-row"><span class="obj-pip"></span><span class="obj-title">${node.title}</span></div>
            <span class="obj-metric"></span>
          </div>
        </div>`);
      const trigger = wrap.querySelector<HTMLElement>(".pixel-obj")!;
      trigger.addEventListener("pointerenter", () => {
        if (state.authenticated) prefetchModule(node.id);
        startSpriteGlint(node.id);
      });
      trigger.addEventListener("focusin", () => {
        if (state.authenticated) prefetchModule(node.id);
      });
      trigger.addEventListener("click", (e) => { e.stopPropagation(); if (!state.authenticated) return; toggleModule(node.id); });
      trigger.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!state.authenticated) return; toggleModule(node.id); } });
      nodesLayer.appendChild(wrap);
      nodeEls.set(node.id, wrap);
      renderObjectSprite(node.id);
    }
  }

  function refreshDynamicUI(): void {
    document.body.classList.toggle("is-locked", !state.authenticated);
    document.body.classList.toggle("is-live-off", !state.liveConnected);
    document.body.classList.toggle("degraded", isFault());
    liveWsPill.classList.toggle("is-accent", state.liveConnected);
    liveWsText.textContent = state.liveConnected ? "LIVE" : "轮询";
    commitEl.textContent = state.commit;
    commitEl.title = state.commit;
    drawCoreShield();
    const activeComp = state.diag.components.filter((c) => c.st !== "unconfigured");
    const okComp = activeComp.filter((c) => c.st === "ready").length;
    const totalComp = activeComp.length || 9;
    coreStatusText.textContent = state.qqHealth === "degraded" ? `${okComp}/${totalComp} · IM` : `${okComp}/${totalComp}`;
    coreStatusPill.title = state.qqHealth === "degraded" ? "系统诊断 · IM 通道异常" : "系统诊断";
    coreStatusPill.classList.toggle("is-open", activeModule === "diag");
    const needBackPano = !activeModule && (Math.hypot(cam.tx, cam.ty) > 40 || Math.abs(cam.tScale - getOverviewScale()) > 0.08);
    btnPanorama.classList.toggle("is-hidden", !needBackPano);

    for (const node of NODES) {
      const el = nodeEls.get(node.id);
      if (!el) continue;
      el.dataset.health = getNodeHealth(node.id);
      el.classList.toggle("is-open", activeModule === node.id);
      renderObjectSprite(node.id);
      const metricEl = el.querySelector<HTMLElement>(".obj-metric");
      if (metricEl && !Array.from(activeCounters).some((c) => metricEl.contains(c.el))) {
        setHtml(metricEl, getNodeSummaryHTML(node.id));
      }
    }
    for (const rec of edgeRecords) {
      rec.group.classList.toggle("is-fault", state.qqHealth === "degraded" && rec.id === "qq");
      rec.group.classList.toggle("is-unconfigured", state.qqHealth === "unconfigured" && rec.id === "qq");
      rec.group.classList.toggle("is-highlighted", activeModule === rec.id);
    }
    let needsGeo = false;
    for (const rec of edgeRecords) {
      const ow = nodeEls.get(rec.id)?.querySelector<HTMLElement>(".pixel-obj")?.offsetWidth || 0;
      if (ow && Math.abs(ow - rec.objW) > 3) { needsGeo = true; break; }
    }
    if (needsGeo) updateEdgeGeometry();
    syncCoreAndChoreography();
  }

  /* ---------------- Summon Input, Ranked Fuzzy Scoring & Chat Bubble ---------------- */
  let filteredPanels: typeof PANELS = [];
  let activeSuggestIndex = -1;
  let suggestVisible = false;
  let lastSuggestSignature = "";
  let typingShimmerTimer: ReturnType<typeof setTimeout> | undefined;

  function scorePanelMatch(rawQuery: string, panel: typeof PANELS[number]): number {
    const q = rawQuery.trim().toLowerCase().replace(/^\/+/, "");
    if (!q) return 1;
    const id = panel.id.toLowerCase();
    const name = panel.name.toLowerCase();
    const desc = panel.desc.toLowerCase();
    const kw = panel.keywords.toLowerCase();
    if (id === q || name === q) return 1000;
    if (name.startsWith(q)) return 600 - (name.length - q.length);
    if (id.startsWith(q)) return 520 - (id.length - q.length);
    const nameIdx = name.indexOf(q);
    if (nameIdx !== -1) return 320 - nameIdx * 4;
    const kwTokens = kw.split(/\s+/);
    if (kwTokens.some((tok) => tok === q)) return 260;
    if (kwTokens.some((tok) => tok.startsWith(q))) return 200;
    const descIdx = desc.indexOf(q);
    if (descIdx !== -1) return 140 - descIdx * 0.5;
    const kwIdx = kw.indexOf(q);
    if (kwIdx !== -1) return 110 - kwIdx * 0.5;
    return 0;
  }

  function positionSuggestPop(): void {
    if (!suggestVisible) return;
    const rect = commandInput.getBoundingClientRect();
    suggestPop.style.left = `${Math.round(rect.left + rect.width * 0.5)}px`;
    suggestPop.style.top = `${Math.round(Math.min(viewH - 310, rect.bottom + 12))}px`;
  }
  function updateSuggestions(raw: string): void {
    if (!state.authenticated) { hideSuggestions(); return; }
    const trimmed = raw.trim();
    if (!trimmed.startsWith("/")) { hideSuggestions(); return; }
    filteredPanels =
      trimmed === "/"
        ? [...PANELS]
        : PANELS.map((p) => ({ panel: p, score: scorePanelMatch(trimmed, p) }))
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score)
            .map((x) => x.panel);
    if (filteredPanels.length === 0) { hideSuggestions(); return; }
    activeSuggestIndex = 0;
    suggestVisible = true;
    renderSuggestions(true);
  }
  function hideSuggestions(): void {
    suggestVisible = false;
    activeSuggestIndex = -1;
    lastSuggestSignature = "";
    suggestPop.classList.remove("open");
  }
  function renderSuggestions(stagger = false): void {
    const sig = filteredPanels.map((p) => p.id).join(",");
    const shouldAnimate = stagger && sig !== lastSuggestSignature && !reducedMotion;
    lastSuggestSignature = sig;
    setHtml(suggestPop, filteredPanels
      .map(
        (p, idx) => `
      <button type="button" class="suggest-item ${idx === activeSuggestIndex ? "active" : ""} ${shouldAnimate ? "stagger-in" : ""}" style="--stagger-delay:${idx * 22}ms" data-panel="${p.id}" role="option" aria-selected="${idx === activeSuggestIndex}">
        <span class="suggest-left"><span class="suggest-glyph">${p.glyph}</span><span class="suggest-name">${p.name}</span></span>
      </button>`,
      )
      .join(""));
    positionSuggestPop();
    suggestPop.classList.add("open");
  }

  function positionChatBubble(): void {
    const bubble = bubbleHost.querySelector<HTMLElement>(".chat-bubble");
    if (!bubble) return;
    let jRect = getJouleScreenRect();
    if (viewW <= 820 && !diveFocusId && diveClock <= 0.001) {
      const liveRect = jouleWrap.getBoundingClientRect();
      if (liveRect.width > 0) jRect = liveRect;
    }
    if (!jRect.width) return;
    const bw = bubble.offsetWidth || 300;
    const bh = bubble.offsetHeight || 56;
    const placeBelow = jRect.top < bh + 44;
    const bx = Math.round(Math.max(14, Math.min(viewW - bw - 14, jRect.left + jRect.width * 0.5 - bw * 0.5)));
    const by = Math.round(placeBelow ? Math.min(viewH - bh - 14, jRect.bottom + 14) : Math.max(14, jRect.top - bh - 14));
    bubble.style.left = `${bx}px`;
    bubble.style.top = `${by}px`;
  }

  let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
  function showChatBubble(userText: string, replyOverride: string | null = null): void {
    clearTimeout(bubbleTimer);
    const short = userText.length > 28 ? `${userText.slice(0, 28)}…` : userText;
    const reply = replyOverride || `已受理「${short}」`;
    setHtml(bubbleHost, `<div class="chat-bubble px-frame" role="status"><span class="chat-bubble-pip"></span><div class="chat-bubble-text">${escapeHtml(reply)}</div><button type="button" class="chat-bubble-close" aria-label="关闭回复">×</button></div>`);
    const bubble = bubbleHost.querySelector<HTMLElement>(".chat-bubble")!;
    positionChatBubble();
    if (!reducedMotion) {
      bubble.animate([{ opacity: 0, transform: "translateY(10px) scale(0.94)" }, { opacity: 1, transform: "translateY(0) scale(1)" }], { duration: 240, easing: "cubic-bezier(0.22, 1.24, 0.36, 1)", fill: "both" });
    }
    const dismiss = () => {
      if (!bubble.isConnected) return;
      if (reducedMotion) { bubbleHost.replaceChildren(); return; }
      bubble.animate([{ opacity: 1, transform: "translateY(0)" }, { opacity: 0, transform: "translateY(4px)" }], { duration: 150, easing: "ease-out", fill: "forwards" }).onfinish = () => {
        if (bubbleHost.contains(bubble)) bubbleHost.replaceChildren();
      };
    };
    bubble.querySelector(".chat-bubble-close")?.addEventListener("click", dismiss);
    bubbleTimer = setTimeout(dismiss, 7000);
  }

  /* ---------------- Wire Real Backend Sync Controller ---------------- */
  sync = createD7Sync(state, {
    getOpenModule: () => activeModule,
    renderOpenModule: (forceId?: string) => {
      if (!activeModule) return;
      if (forceId && forceId !== activeModule) return;
      scheduleActiveRefresh(false);
    },
    syncAuthUI: () => {
      if (state.authenticated) {
        unlockSessionUI();
      } else {
        lockSessionUI();
      }
    },
    syncHudAndTopology: () => {
      applyThemeVars();
      refreshDynamicUI();
    },
    showToast,
    pulseEdge: (modId, opts) => {
      if (modId === "usage") {
        sendEdgePulse("model", {
          dir: "toNode",
          color: "#fcdf00",
          onArrive: () => sendEdgePulse("model", {
            dir: "toCore",
            color: "#fcdf00",
            onArrive: () => { flashJouleCore(); sendEdgePulse("usage", { dir: "toNode", color: "#07bbd1" }); },
          }),
        });
        return;
      }
      sendEdgePulse(modId, opts);
    },
    popEventChip: (modId, text, isErr) => showNodeChip(modId, text, isErr),
    setLiveState: () => refreshDynamicUI(),
    setEnvSimAvailable: (avail) => {
      const allowed = Boolean(avail && isLocalhost);
      state.devSimAvailable = allowed;
      if (!allowed) {
        state.envMenuOpen = false;
        envPop.classList.remove("open");
        envPop.hidden = true;
      }
    },
    flashCore: (color) => flashJouleCore(color),
  });

  /* ---------------- Event Bindings ---------------- */
  coreStatusPill.addEventListener("pointerenter", () => { if (state.authenticated) prefetchModule("diag"); });
  coreStatusPill.addEventListener("focusin", () => { if (state.authenticated) prefetchModule("diag"); });
  coreStatusPill.addEventListener("click", (e) => { e.stopPropagation(); if (!state.authenticated) return; toggleModule("diag"); });
  jouleWrap.addEventListener("pointerenter", () => { if (state.authenticated) prefetchModule("chat"); });
  jouleWrap.addEventListener("focusin", () => { if (state.authenticated) prefetchModule("chat"); });
  jouleWrap.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!state.authenticated) { loginToken.focus({ preventScroll: true }); return; }
    if (activeModule) returnToHub();
    else enterModule("chat");
  });
  jouleDockBadge.addEventListener("click", (e) => { e.stopPropagation(); returnToHub(); });
  let backdropDownOk = false;
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (activeModule) {
        syncStagePortSlot(activeModule, moduleStage);
        measureStageRestRig(activeModule, false);
        syncPortalGeometry();
      }
    }).observe(moduleStage);
  }
  moduleStage.addEventListener("toggle", () => { if (activeModule) syncPortalGeometry(); }, true);
  moduleStage.addEventListener("pointerdown", (e) => { backdropDownOk = false; e.stopPropagation(); });
  moduleStage.addEventListener("pointerup", (e) => e.stopPropagation());
  moduleStage.addEventListener("click", (e) => e.stopPropagation());
  moduleBackdrop.addEventListener("pointerdown", (e) => {
    backdropDownOk = e.target === moduleBackdrop;
    e.stopPropagation();
  });
  moduleBackdrop.addEventListener("click", (e) => {
    const ok = backdropDownOk && e.target === moduleBackdrop;
    backdropDownOk = false;
    if (!ok) return;
    returnToHub();
  });
  moduleBackdrop.addEventListener(
    "wheel",
    (e) => {
      if (!activeModule || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.deltaY === 0) return;
      let cur: Element | null = e.target instanceof Element ? e.target : null;
      while (cur && cur !== moduleBackdrop) {
        const style = getComputedStyle(cur);
        const verticalScrollable = isScrollableOverflow(style.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
        const horizontalScrollable = isScrollableOverflow(style.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
        if (verticalScrollable) {
          if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return;
          const canDown = e.deltaY > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1;
          const canUp = e.deltaY < 0 && cur.scrollTop > 1;
          if (canDown || canUp) return;
        }
        if (horizontalScrollable) {
          const canRight = e.deltaX > 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1;
          const canLeft = e.deltaX < 0 && cur.scrollLeft > 1;
          if (canRight || canLeft) return;
        }
        cur = cur.parentElement;
      }
      const primary =
        activeModule === "chat"
          ? moduleStage.querySelector(".chat-stream") || moduleStage.querySelector(":scope > .m-body")
          : moduleStage.querySelector(".policy-matrix, .hw-workbench-main, .m-body > .hw-fill:not(.hw-split):not(.m-split):not(.hw-workbench)") || moduleStage.querySelector(":scope > .m-body");
      if (primary && primary.scrollHeight > primary.clientHeight + 1) {
        e.preventDefault();
        primary.scrollTop += e.deltaY;
      }
    },
    { passive: false },
  );
  liveWsPill.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!state.authenticated) return;
    if (!(state.devSimAvailable && isLocalhost)) {
      envPop.classList.remove("open");
      envPop.hidden = true;
      if (!state.liveConnected) {
        sync.reconnectLive();
        showToast("正在重连 /admin/live…");
      } else {
        showToast("/admin/live 实时通道已连接");
      }
      return;
    }
    state.envMenuOpen = !state.envMenuOpen;
    envPop.hidden = !state.envMenuOpen;
    envPop.classList.toggle("open", state.envMenuOpen);
  });
  envPop.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = (e.target as Element).closest<HTMLElement>("[data-env-act]");
    if (!btn) return;
    const act = btn.dataset.envAct!;
    state.envMenuOpen = false;
    envPop.classList.remove("open");
    envPop.hidden = true;
    if (act.startsWith("qq:")) setQQHealth(act.slice(3) as HealthTone);
    void sync.triggerDevSim(act);
  });
  logoutBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    void sync.performLogout();
    history.replaceState(null, "", location.pathname + location.search);
    showToast("已登出");
  });
  btnPanorama.addEventListener("click", () => resetToPanorama(true));

  function applyHubZoom(targetScale: number, pivotX = viewW * 0.5, pivotY = viewH * 0.5): void {
    const base = getOverviewScale();
    const minS = base * 0.78;
    const maxS = base * 1.42;
    const nextScale = Math.max(minS, Math.min(maxS, targetScale));
    const wx = cam.tx + (pivotX - viewW * 0.5) / cam.tScale;
    const wy = cam.ty + (pivotY - viewH * 0.5) / cam.tScale;
    const excessRatio = Math.max(0, (nextScale - base) / Math.max(0.01, maxS - base));
    const maxPanX = Math.round(70 + excessRatio * 360);
    const maxPanY = Math.round(55 + excessRatio * 260);
    let nx = wx - (pivotX - viewW * 0.5) / nextScale;
    let ny = wy - (pivotY - viewH * 0.5) / nextScale;
    if (nextScale <= base * 1.01) { nx *= 0.25; ny *= 0.25; }
    cam.tScale = nextScale;
    cam.tx = Math.max(-maxPanX, Math.min(maxPanX, nx));
    cam.ty = Math.max(-maxPanY, Math.min(maxPanY, ny));
    cam.hasMomentum = false;
    refreshDynamicUI();
    if (reducedMotion) { cam.x = cam.tx; cam.y = cam.ty; cam.scale = cam.tScale; syncStaticIfReduced(); }
    else ensureLoop();
  }
  btnZoomIn.addEventListener("click", () => applyHubZoom(cam.tScale * 1.18));
  btnZoomOut.addEventListener("click", () => applyHubZoom(cam.tScale / 1.18));

  let lastCmdSubmitAt = -1000;
  let unlockCooldownUntil = 0;
  let loginInFlight = false;

  async function handleLoginSubmit(): Promise<void> {
    if (state.authenticated || loginInFlight) return;
    const raw = loginToken.value.trim();
    loginInFlight = true;
    try {
      const ok = await sync.submitLogin(raw);
      if (ok) {
        loginToken.value = "";
        unlockCooldownUntil = performance.now() + 300;
        showToast("已解锁");
      } else {
        if (!reducedMotion) {
          loginForm.animate(
            [{ transform: "translateX(-6px)" }, { transform: "translateX(6px)" }, { transform: "translateX(-3px)" }, { transform: "translateX(0)" }],
            { duration: 240, easing: "ease-out" },
          );
        }
        requestAnimationFrame(() => loginToken.focus({ preventScroll: true }));
      }
    } finally {
      loginInFlight = false;
    }
  }

  async function handleCommandSubmit(): Promise<void> {
    const nowTs = performance.now();
    if (nowTs - lastCmdSubmitAt < 180) return;
    lastCmdSubmitAt = nowTs;
    if (!state.authenticated) return;
    const raw = commandInput.value.trim();
    if (nowTs < unlockCooldownUntil) { commandInput.value = ""; return; }
    if (!raw) {
      if (isFault()) summonModule("diag");
      else enterModule("chat");
      return;
    }
    if (suggestVisible && activeSuggestIndex >= 0 && filteredPanels[activeSuggestIndex]) {
      const picked = filteredPanels[activeSuggestIndex]!;
      commandInput.value = "";
      hideSuggestions();
      summonModule(picked.id);
      return;
    }
    commandInput.value = "";
    hideSuggestions();
    enterModule("chat");
    void sync.sendChat(raw);
  }

  loginForm.addEventListener("submit", (e) => { e.preventDefault(); void handleLoginSubmit(); });
  loginToken.addEventListener("pointerdown", (e) => e.stopPropagation());
  loginToken.addEventListener("focus", () => loginForm.classList.add("focused"));
  loginToken.addEventListener("blur", () => loginForm.classList.remove("focused"));
  loginToken.addEventListener("input", () => {
    loginForm.classList.add("is-typing");
    clearTimeout(typingShimmerTimer);
    typingShimmerTimer = setTimeout(() => loginForm.classList.remove("is-typing"), 500);
    if (state.loginError) {
      state.loginError = "";
      loginMessageEl.textContent = "";
      loginMessageEl.classList.remove("is-visible");
    }
  });

  commandBox.addEventListener("submit", (e) => { e.preventDefault(); void handleCommandSubmit(); });
  commandInput.addEventListener("pointerdown", (e) => e.stopPropagation());
  commandInput.addEventListener("focus", () => commandBox.classList.add("focused"));
  commandInput.addEventListener("blur", () => {
    commandBox.classList.remove("focused");
    setTimeout(() => { if (!suggestPop.matches(":hover")) hideSuggestions(); }, 120);
  });
  commandInput.addEventListener("input", (e) => {
    commandBox.classList.add("is-typing");
    clearTimeout(typingShimmerTimer);
    typingShimmerTimer = setTimeout(() => commandBox.classList.remove("is-typing"), 500);
    updateSuggestions((e.target as HTMLInputElement).value);
  });
  suggestPop.addEventListener("mousedown", (e) => e.preventDefault());
  suggestPop.addEventListener("click", (e) => {
    const item = (e.target as Element).closest<HTMLElement>("[data-panel]");
    if (!item) return;
    commandInput.value = "";
    hideSuggestions();
    summonModule(item.dataset.panel!);
  });
  commandInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && suggestVisible) {
      e.preventDefault();
      activeSuggestIndex = (activeSuggestIndex + 1) % filteredPanels.length;
      renderSuggestions(false);
      suggestPop.querySelector(".suggest-item.active")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "ArrowUp" && suggestVisible) {
      e.preventDefault();
      activeSuggestIndex = (activeSuggestIndex - 1 + filteredPanels.length) % filteredPanels.length;
      renderSuggestions(false);
      suggestPop.querySelector(".suggest-item.active")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "Enter") { e.preventDefault(); void handleCommandSubmit(); }
  });

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const target = state.authenticated ? commandInput : loginToken;
      target.focus();
      target.select();
      return;
    }
    if (e.key === "Escape") {
      if (state.envMenuOpen) { state.envMenuOpen = false; envPop.classList.remove("open"); envPop.hidden = true; return; }
      if (suggestVisible) { e.preventDefault(); hideSuggestions(); return; }
      if (activeModule === "chat") {
        if (state.chat.resetArmedAt !== null) {
          e.preventDefault();
          state.chat.resetArmedAt = null;
          scheduleActiveRefresh(true);
          return;
        }
        const openSubPop = moduleStage.querySelector<HTMLDetailsElement>("details.chat-sub-pop[open]");
        if (openSubPop) {
          e.preventDefault();
          openSubPop.open = false;
          return;
        }
        if (state.chat.traceDetailExpanded) {
          e.preventDefault();
          state.chat.traceDetailExpanded = false;
          state.chat.selectedSpanId = null;
          scheduleActiveRefresh(true);
          return;
        }
        if (state.chat.activeTraceTurnId !== null) {
          e.preventDefault();
          state.chat.activeTraceTurnId = null;
          state.chat.selectedSpanId = null;
          state.chat.traceDetailExpanded = false;
          scheduleActiveRefresh(true);
          return;
        }
        if (state.chat.historyOpen) {
          e.preventDefault();
          state.chat.historyOpen = false;
          state.chat._scrollToBottom = true;
          state.chat._followBottom = true;
          scheduleActiveRefresh(true);
          return;
        }
        if (state.chat.viewingSubagentId !== null) {
          e.preventDefault();
          state.chat.viewingSubagentId = null;
          state.chat._scrollToBottom = true;
          state.chat._followBottom = true;
          scheduleActiveRefresh(true);
          return;
        }
      }
      if (activeModule) { e.preventDefault(); returnToHub(); }
    }
  });

  function syncFromLocation(): void {
    if (!state.authenticated) return;
    const p = parseRouteHash();
    if (p.module) enterModule(p.module, { subtab: p.subtab, skipPush: true });
    else if (activeModule) returnToHub({ skipHash: true });
  }
  window.addEventListener("hashchange", syncFromLocation);
  window.addEventListener("popstate", syncFromLocation);

  viewport.addEventListener("pointerdown", (e) => {
    if (viewW <= 820) return;
    if ((e.target as Element).closest("#login-form, #command-box, .pixel-obj, .core-status-pill, #joule-wrap, #joule-dock-badge, #env-pop, .chat-bubble")) return;
    if (state.envMenuOpen) { state.envMenuOpen = false; envPop.classList.remove("open"); envPop.hidden = true; }
    isDraggingCanvas = true;
    cam.hasMomentum = false;
    viewport.classList.add("is-panning");
    dragStart = { x: e.clientX, y: e.clientY, camX: cam.x, camY: cam.y, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), vx: 0, vy: 0, moved: false };
    viewport.setPointerCapture(e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!isDraggingCanvas) return;
    const now = performance.now();
    const dt = Math.max(0.004, (now - dragStart.lastT) / 1000);
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    if (Math.hypot(dx, dy) > 4) dragStart.moved = true;
    dragStart.vx = dragStart.vx * 0.5 + (-(e.clientX - dragStart.lastX) / (cam.scale * dt)) * 0.5;
    dragStart.vy = dragStart.vy * 0.5 + (-(e.clientY - dragStart.lastY) / (cam.scale * dt)) * 0.5;
    dragStart.lastX = e.clientX;
    dragStart.lastY = e.clientY;
    dragStart.lastT = now;
    cam.x = cam.tx = Math.max(-460, Math.min(460, dragStart.camX - dx / cam.scale));
    cam.y = cam.ty = Math.max(-340, Math.min(340, dragStart.camY - dy / cam.scale));
    if (reducedMotion) syncStaticIfReduced();
    else { syncCameraDOM(); renderDitherHalo(0, !isFault() && faultMix <= 0.005); }
  });
  viewport.addEventListener("pointerup", () => {
    if (!isDraggingCanvas) return;
    isDraggingCanvas = false;
    viewport.classList.remove("is-panning");
    if (!dragStart.moved) {
      if (suggestVisible) hideSuggestions();
      if (activeModule) returnToHub();
      return;
    }
    if (performance.now() - dragStart.lastT <= 70 && !reducedMotion) {
      cam.panVx = Math.max(-2200, Math.min(2200, dragStart.vx));
      cam.panVy = Math.max(-2200, Math.min(2200, dragStart.vy));
      cam.hasMomentum = true;
      ensureLoop();
    }
    refreshDynamicUI();
  });
  viewport.addEventListener(
    "wheel",
    (e) => {
      if (viewW <= 820) return;
      if ((e.target as Element).closest(".suggest-pop")) return;
      e.preventDefault();
      applyHubZoom(cam.tScale * Math.exp(-e.deltaY * 0.0016), e.clientX, e.clientY);
    },
    { passive: false },
  );

  window.addEventListener("resize", () => {
    dockBadgeSize = null;
    dockBadgeSizeKey = "";
    resizeCanvases();
    updateEdgeGeometry();
    positionSuggestPop();
    if (activeModule) {
      syncStagePortSlot(activeModule, moduleStage);
      measureStageRestRig(activeModule, false);
    }
    syncCameraDOM();
    if (activeModule) syncPortalGeometry();
    renderDitherHalo(0, !isFault() && faultMix <= 0.005);
    ensureLoop();
  });

  /* ---------------- On-Demand Event-Driven rAF Loop ---------------- */
  let rafId: number | null = null;
  let lastTick = performance.now();
  let lastFpsUiTime = 0;
  let faultBlinkTimer: ReturnType<typeof setTimeout> | null = null;
  let faultBlinkPhase = 0;
  const fpsFrames: number[] = [];

  function setFpsIdle(): void {
    window.__fps = 0;
    fpsReadout.textContent = "空闲";
  }
  function clearFaultBlinkTimer(): void {
    if (faultBlinkTimer !== null) {
      clearTimeout(faultBlinkTimer);
      faultBlinkTimer = null;
    }
  }
  function syncFaultBlinkTimer(): void {
    clearFaultBlinkTimer();
    if (!isFault() || activeModule || document.hidden || reducedMotion) return;
    faultBlinkTimer = setTimeout(() => {
      faultBlinkTimer = null;
      if (!isFault() || activeModule || document.hidden || reducedMotion) return;
      faultBlinkPhase = faultBlinkPhase ? 0 : 1;
      renderObjectSprite("qq", -1, faultBlinkPhase);
      syncFaultBlinkTimer();
    }, 420);
  }
  function stepCriticallyDamped(val: number, vel: number, target: number, stiffness: number, dt: number): [number, number] {
    const nextVel = vel + ((target - val) * stiffness - vel * (2 * Math.sqrt(stiffness))) * dt;
    return [val + nextVel * dt, nextVel];
  }
  function hasActiveWork(): boolean {
    const faultTarget = isFault() ? 1 : 0;
    if (Math.abs(faultTarget - faultMix) > 0.005 || qqShakeMag > 0.05 || hoveredGlint) return true;
    if (Math.abs(diveTarget - diveClock) > 0.0005) return true;
    if (morphEffects.length || burstParticles.length || requestPulses.length || portalPulses.length || shockwaves.length || ambientSparks.length || activeCounters.size) return true;
    if (edgeRecords.some((r) => r.brightTimer > 0 || r.sweepT >= 0) || cam.hasMomentum) return true;
    if (Math.abs(cam.tx - cam.x) > 0.08 || Math.abs(cam.ty - cam.y) > 0.08 || Math.abs(cam.tScale - cam.scale) > 0.0005 || Math.abs(cam.vx) > 0.4 || Math.abs(cam.vy) > 0.4 || Math.abs(cam.vScale) > 0.002) return true;
    return false;
  }

  function tick(now: number): void {
    rafId = null;
    if (document.hidden || reducedMotion) {
      syncPooledCanvasSize(mapFxCanvas, mapFxCtx, false);
      syncPooledCanvasSize(morphCanvas, morphCtx, false);
      setFpsIdle();
      return;
    }
    const rawDt = (now - lastTick) / 1000;
    lastTick = now;
    const dt = Math.min(0.033, Math.max(0.001, rawDt));

    if (rawDt > 0 && rawDt < 0.2) {
      fpsFrames.push(1 / rawDt);
      if (fpsFrames.length > 30) fpsFrames.shift();
      window.__fps = Math.round(fpsFrames.reduce((a, b) => a + b, 0) / fpsFrames.length);
      if (now - lastFpsUiTime >= 400) {
        lastFpsUiTime = now;
        fpsReadout.textContent = `${window.__fps} fps`;
      }
    }

    const faultTarget = isFault() ? 1 : 0;
    const prevFaultMix = faultMix;
    faultMix = Math.abs(faultTarget - faultMix) > 0.002 ? faultMix + (faultTarget - faultMix) * Math.min(1, dt * 4.5) : faultTarget;

    if (hoveredGlint) {
      hoveredGlint.t += dt * 2.4;
      if (hoveredGlint.t >= 1) { renderObjectSprite(hoveredGlint.id, -1); hoveredGlint = null; }
      else renderObjectSprite(hoveredGlint.id, hoveredGlint.t);
    }

    const qqObj = nodeEls.get("qq")?.querySelector<HTMLElement>(".pixel-obj");
    if (qqShakeMag > 0.05) {
      qqShakeMag *= Math.exp(-8.5 * dt);
      qqObj?.style.setProperty("--shake-x", `${(Math.sin(now * 0.09) * qqShakeMag).toFixed(1)}px`);
      qqObj?.style.setProperty("--shake-y", `${(Math.cos(now * 0.11) * qqShakeMag * 0.6).toFixed(1)}px`);
    } else if (qqShakeMag !== 0) {
      qqShakeMag = 0;
      qqObj?.style.setProperty("--shake-x", "0px");
      qqObj?.style.setProperty("--shake-y", "0px");
    }

    let camMoved = false;
    if (!isDraggingCanvas) {
      const prevX = cam.x;
      const prevY = cam.y;
      const prevS = cam.scale;
      if (cam.hasMomentum) {
        cam.x = Math.max(-920, Math.min(920, cam.x + cam.panVx * dt));
        cam.y = Math.max(-720, Math.min(720, cam.y + cam.panVy * dt));
        cam.tx = cam.x;
        cam.ty = cam.y;
        const fric = Math.exp(-5.4 * dt);
        cam.panVx *= fric;
        cam.panVy *= fric;
        if (Math.hypot(cam.panVx, cam.panVy) < 8) { cam.panVx = 0; cam.panVy = 0; cam.hasMomentum = false; }
      } else {
        [cam.x, cam.vx] = stepCriticallyDamped(cam.x, cam.vx, cam.tx, 145, dt);
        [cam.y, cam.vy] = stepCriticallyDamped(cam.y, cam.vy, cam.ty, 145, dt);
        if (Math.abs(cam.tx - cam.x) <= 0.08 && Math.abs(cam.vx) <= 0.4) { cam.x = cam.tx; cam.vx = 0; }
        if (Math.abs(cam.ty - cam.y) <= 0.08 && Math.abs(cam.vy) <= 0.4) { cam.y = cam.ty; cam.vy = 0; }
      }
      [cam.scale, cam.vScale] = stepCriticallyDamped(cam.scale, cam.vScale, cam.tScale, 155, dt);
      if (Math.abs(cam.tScale - cam.scale) <= 0.0005 && Math.abs(cam.vScale) <= 0.002) { cam.scale = cam.tScale; cam.vScale = 0; }
      camMoved = Math.abs(cam.x - prevX) > 0.001 || Math.abs(cam.y - prevY) > 0.001 || Math.abs(cam.scale - prevS) > 0.00001;
    }

    const prevDive = diveClock;
    if (Math.abs(diveTarget - diveClock) > 0.0005) {
      const step = dt / DIVE_DURATION;
      diveClock = diveTarget > diveClock ? Math.min(diveTarget, diveClock + step) : Math.max(diveTarget, diveClock - step);
    } else {
      diveClock = diveTarget;
    }
    const diveMoved = Math.abs(diveClock - prevDive) > 0.0001;
    if (!activeModule && diveClock <= 0.0005 && diveFocusId) diveFocusId = null;
    if (camMoved || diveMoved) syncCameraDOM();

    for (const c of activeCounters) {
      if (!c.el.isConnected) { activeCounters.delete(c); continue; }
      c.elapsed += dt;
      [c.val, c.vel] = stepCriticallyDamped(c.val, c.vel, c.target, 240, dt);
      c.el.textContent = c.format(c.val);
      const tol = Math.max(0.45, Math.abs(c.target) * 0.0005);
      const velTol = Math.max(1.5, Math.abs(c.target) * 0.005);
      if ((Math.abs(c.target - c.val) < tol && Math.abs(c.vel) < velTol) || c.elapsed >= 0.55) {
        c.el.textContent = c.format(c.target);
        activeCounters.delete(c);
      }
    }
    if (faultMix !== prevFaultMix || camMoved || diveMoved) renderDitherHalo(dt, !isFault() && faultMix <= 0.005);
    renderMapFx(dt);
    renderMorphLayer(dt);
    if (hasActiveWork()) rafId = requestAnimationFrame(tick);
    else { fpsFrames.length = 0; setFpsIdle(); }
  }

  function ensureLoop(): void {
    if (document.hidden || reducedMotion) { setFpsIdle(); return; }
    if (rafId !== null || !hasActiveWork()) { if (!hasActiveWork()) setFpsIdle(); return; }
    lastTick = performance.now();
    lastFpsUiTime = 0;
    rafId = requestAnimationFrame(tick);
  }
  reducedQuery.addEventListener("change", (e) => {
    reducedMotion = e.matches;
    if (reducedMotion && rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
    syncStaticIfReduced();
    if (reducedMotion) {
      clearFaultBlinkTimer();
      syncPooledCanvasSize(mapFxCanvas, mapFxCtx, false);
      syncPooledCanvasSize(morphCanvas, morphCtx, false);
      setFpsIdle();
    } else {
      ensureLoop();
      syncFaultBlinkTimer();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (cronInterval !== null) { clearInterval(cronInterval); cronInterval = null; }
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      clearFaultBlinkTimer();
      syncPooledCanvasSize(mapFxCanvas, mapFxCtx, false);
      syncPooledCanvasSize(morphCanvas, morphCtx, false);
      setFpsIdle();
    } else {
      if (activeModule === "cron" && cronInterval === null) cronInterval = setInterval(tickCronCountdowns, 1000);
      if (state.authenticated) scheduleIdleModuleAssetWarmup();
      ensureLoop();
      syncFaultBlinkTimer();
    }
  });

  /* ---------------- Init ---------------- */
  if (opts.session) state.authenticated = true;
  if (isCommit(opts.session?.commit)) state.commit = opts.session.commit;
  applyLockState();
  buildNodes();
  buildEdges();
  refreshDynamicUI();
  document.fonts?.ready.then(() => {
    dockBadgeSize = null;
    dockBadgeSizeKey = "";
    updateEdgeGeometry();
    syncCameraDOM();
    if (activeModule === "chat") {
      const streamBox = moduleStage.querySelector<HTMLElement>("#chat-stream-box");
      if (streamBox) alignChatStreamAfterResize(streamBox, state.chat);
    }
  });
  syncCameraDOM();
  renderDitherHalo(0, true);
  setFpsIdle();
  if (opts.justUnlocked) showToast("已解锁");
  void sync.bootSession(opts.session);
  window.addEventListener("beforeunload", () => {
    cancelQueuedRefresh();
    clearFaultBlinkTimer();
    if (cronInterval !== null) clearInterval(cronInterval);
    if (rafId !== null) cancelAnimationFrame(rafId);
    for (const off of smallGridCache.values()) { off.width = 0; off.height = 0; }
    for (const off of nodeSpriteCache.values()) { off.width = 0; off.height = 0; }
    smallGridCache.clear();
    nodeSpriteCache.clear();
    pixelHandle?.dispose();
  });
}

export { bootD7App as bootD7Admin };
