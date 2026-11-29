import { JOULE_PIXELS } from "./joule-pixels";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

type NodeMeta = { name: string; role: string; tags: string[] };
type SeqMeta = { badge: string; text: string; tags: string[] };

const nodeMeta: Record<string, NodeMeta> = {
  "in-onebot": {
    name: "/onebot & /media/",
    role: "接收 OneBot v11 消息、通过 get_file/file_id 直存附件到 /work，并处理 Codex 扫码配对（64 KiB JSON 上限）。",
    tags: ["QQ_OWNER 鉴权", "qq_attachment 直存", "Codex 配对"],
  },
  "in-admin": {
    name: "/admin/ & /mcp/reverse/*",
    role: "管理台前端与只读 API、Cloudflare PKCE 授权，以及 /mcp/reverse/<id> 反向 WebSocket 节点注册。",
    tags: ["Bearer Token", "Reverse WS 16会话", "CF 账户授权"],
  },
  "in-hooks": {
    name: "/github/webhook & /gmail/pubsub",
    role: "接收多身份 GitHub App 事件与 Gmail Pub/Sub 推送，经三层去重配额后投递 owner 主线程。",
    tags: ["多身份 GitHub", "Gmail Pub/Sub", "三层去重"],
  },
  "in-cron": {
    name: "Workers Cron",
    role: "按 */5 * * * * 与 UTC 19:30 周期驱动定时任务、发送限速 tick、R2 分页 GC 与每日记忆整理。",
    tags: ["*/5 * * * *", "UTC 19:30", "分页 GC"],
  },
  "do-bridge": {
    name: "BridgeDO",
    role: "唯一 QQ 边界守门人：维护 NapCat 反向 WS、聊天目录、发送熔断与 5,000 条持久化发送账本。",
    tags: ["Single-Owner", "reconcile 核对", "禁 unknown 重放"],
  },
  "do-thread": {
    name: "ThreadDO",
    role: "主对话状态机：单 alarm() 合并批处理，维护 update_steps 实时进度卡、agent_send 跨群通信与 QuickJS 编排。",
    tags: ["ModelAlarm", "update_steps", "agent_send"],
  },
  "do-requests": {
    name: "RequestsDO (CQRS)",
    role: "唯一管理台只读投影库：接收 150ms 触发器增量推送，汇总 TurnTiming/TTFT、1,000 条环形诊断日志与内部轨迹。",
    tags: ["TurnTiming / TTFT", "ops_logs 1000条", "view:sub 14d"],
  },
  "do-registry": {
    name: "RegistryDO",
    role: "集中管理模型账号、共享凭证（Cookie/Token 宿主代查）、有向通信边（256条覆盖）、Cua 设备分配与动态 MCP。",
    tags: ["共享凭证代查", "有向通信边", "Cua 设备分配"],
  },
  "do-sub": {
    name: "SubagentDO",
    role: "独立后台子任务执行体：冻结派出权限快照，支持按实例切模，通过 /work/agent-files/ 只读接收跨会话附件。",
    tags: ["独立模型切换", "Cua 交集复核", "agent-files 只读"],
  },
  "do-sched": {
    name: "ScheduleDO / EventsDO",
    role: "维护定时规则与外部事件订阅，后台触发前复验创建者 schedule 授权，失效自动暂停。",
    tags: ["授权复验", "Schedule", "Events"],
  },
  "do-sandbox": {
    name: "SandboxDO & WorkspaceDO",
    role: "编排 Cloudflare Containers (lite, uid 1000, 空闲 3m 休眠) 及 R2 SHA-256 去重快照、附件直写与分页 GC。",
    tags: ["uid 1000", "R2 去重快照", "agent-files 原子写"],
  },
  "ex-llm": {
    name: "LLM / Codex SSE",
    role: "由 ModelAlarm 通过 waitUntil() 消费完整流式响应，支持 Codex Zstd 还原 JSON SSE 与切模前上下文预压缩。",
    tags: ["ModelAlarm", "Zstd->JSON", "切前预压缩"],
  },
  "ex-r2": {
    name: "R2 & SQLite 存储",
    role: "私有 R2 存放 50 MiB/工作区去重快照、10 MiB 媒体与跨 Agent 附件；DO SQLite 触发器维护增量投影。",
    tags: ["50MiB 工作区", "7d/32MiB 请求体", "SQLite Triggers"],
  },
  "ex-cscoding": {
    name: "Sandbox cs.coding",
    role: "按需拉起的 Cloudflare Containers Linux 容器，支持群聊受控脚本、子任务克隆工作区与双版本 CAS 技能发布。",
    tags: ["@cloudflare/sandbox", "空闲 3m 休眠", "技能 CAS 发布"],
  },
  "ex-device": {
    name: "Cua 反向桥 (设备 & 持久 VM)",
    role: "自建 VPS 运行 Relay + cua daemon，经反向 WS 连回 Worker，统一管控 Mac/Linux 与持久 Windows VM。",
    tags: ["/mcp/reverse/cua", "按会话勾选设备", "截图自动转 imageId"],
  },
  "ex-runner": {
    name: "Windows runner/ (临时 WSB)",
    role: "Windows 宿主机 127.0.0.1:7791 专职提供临时 Windows Sandbox (wsb.exe) 的 6 个 env_* 工具，关闭即整机销毁。",
    tags: ["专职临时 WSB", "NTFS 硬链接", "独立 Guardian"],
  },
};

const seqMeta: Record<string, SeqMeta> = {
  all: {
    badge: "STEP ALL",
    text: "点击数字步骤 ①–⑥ 或“逐步演示”，观察请求如何在 5 条泳道间安全流转。",
    tags: ["Zero-Await Dispatch", "update_steps", "150ms Debounce"],
  },
  "1": {
    badge: "STEP 1",
    text: "/onebot 入站进入 BridgeDO：校验 QQ_OWNER 身份，附件经 get_file 直存工作区。",
    tags: ["QQ_OWNER", "BridgeDO"],
  },
  "2": {
    badge: "STEP 2",
    text: "BridgeDO 投递至 ThreadDO：单 alarm() 合并输入、模型出站、抽取与投影重试，防止重入。",
    tags: ["Single-Alarm", "Batch Merge"],
  },
  "3": {
    badge: "STEP 3",
    text: "ThreadDO 装配窗口（pi.compaction 预压缩）并每次 prepare 无缓存直读 SQLite 主线程规则。",
    tags: ["pi.compaction", "Direct DB Read"],
  },
  "4": {
    badge: "STEP 4",
    text: "ThreadDO.alarm() 第 1 行零前置 await 同步执行 modelAlarm.dispatch()，绕过 IoContext 截断。",
    tags: ["ModelAlarm", "Zero-Await"],
  },
  "5": {
    badge: "STEP 5",
    text: "QuickJS 编排多步工具、维护 update_steps 进度卡、agent_send 按有向边跨群通信，宿主代查凭证。",
    tags: ["QuickJS", "agent_send", "凭证代查"],
  },
  "6": {
    badge: "STEP 6",
    text: "出站消息经 BridgeDO 账本防双发；SQLite 触发器 150ms 防抖将步骤卡与 TurnTiming 投影至 RequestsDO。",
    tags: ["CQRS 150ms", "TurnTiming"],
  },
};

function renderTags(container: HTMLElement, tags: string[]) {
  const nodes = tags.map(t => {
    const span = document.createElement("span");
    span.className = "tag-mini";
    span.textContent = t;
    return span;
  });
  container.replaceChildren(...nodes);
}

const nav = $("top-nav");
const themeBtn = $<HTMLButtonElement>("theme-toggle");
const themeLabel = $("theme-label");

function syncScroll() {
  nav.classList.toggle("scrolled", window.scrollY > 8);
}

themeBtn.addEventListener("click", () => {
  const dark = !document.body.classList.contains("dark");
  document.body.classList.toggle("dark", dark);
  themeLabel.textContent = dark ? "LIGHT" : "DARK";
});

window.addEventListener("scroll", syncScroll, { passive: true });
syncScroll();

/* Interactive Colored Pixel-Matrix Joule Canvas */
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

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const frame = (now: number) => {
    const isDark = document.body.classList.contains("dark");
    const drawBlock = isDark ? Math.max(2, step - 0.65) : block;
    const accentColor = isDark ? "#6fe0a0" : "#0d7148";
    const t = reducedMotion ? 0 : now;
    const sweep = ((t * 0.048) % ((PIXEL_COLS + PIXEL_ROWS) + 40)) - 20;
    const pulseElapsed = now - pulseTime;
    const pulseRadius = pulseElapsed >= 0 && pulseElapsed < 800 ? pulseElapsed * 0.68 : -1;

    ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      const sway = reducedMotion ? 0 : Math.sin(t * 0.0024 + c.gx * 0.1 + c.gy * 0.06) * 1.1;
      const homeX = c.gx * step;
      const homeY = c.gy * step + sway;

      let fx = 0;
      let fy = 0;
      let hoverFactor = 0;
      if (pointerActive) {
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

      c.vx = (c.vx + (homeX - c.x) * 0.14 + fx) * 0.74;
      c.vy = (c.vy + (homeY - c.y) * 0.14 + fy) * 0.74;
      c.x += c.vx;
      c.y += c.vy;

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

      if (c.isCore) {
        const glow = Math.round((Math.sin(t * 0.005) * 0.5 + 0.5) * 34);
        rr = Math.min(255, rr + glow);
        gg = Math.min(255, gg + glow);
      } else if (c.isCyan) {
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

    if (pointerActive) {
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

    window.requestAnimationFrame(frame);
  };
  window.requestAnimationFrame(frame);
}

const initJoule = () => {
  const cells = buildPixelGrid();
  if (cells.length > 0) startPixelEngine(cells);
};
initJoule();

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

/* Chapter 1: 5-Step Live Workflow Spotlight */
const wfStepper = $("wf-stepper");
const wfSteps = Array.from(wfStepper.querySelectorAll<HTMLButtonElement>(".wf-step"));
const spotBoxes = Array.from(document.querySelectorAll<HTMLElement>("[data-spot]"));
let wfTimer: number | undefined;
let wfCurrent = 1;

function selectWorkflowStep(stepNum: number) {
  wfCurrent = stepNum;
  const key = String(stepNum);
  for (const btn of wfSteps) {
    const active = btn.dataset.wf === key;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const box of spotBoxes) {
    const hit = box.dataset.spot === key;
    box.classList.toggle("spotlight", hit);
    box.classList.toggle("dimmed", !hit);
  }
}

for (const btn of wfSteps) {
  btn.addEventListener("click", () => {
    if (wfTimer !== undefined) {
      window.clearInterval(wfTimer);
      wfTimer = undefined;
    }
    wfStepper.classList.add("paused");
    selectWorkflowStep(Number(btn.dataset.wf || "1"));
  });
}

if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  wfTimer = window.setInterval(() => {
    wfCurrent = wfCurrent >= 5 ? 1 : wfCurrent + 1;
    selectWorkflowStep(wfCurrent);
  }, 4800);
}
selectWorkflowStep(1);

/* Chapter 2: Memory & Rules Filter */
const memFilterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("#mem-filters .t-btn"));
const memRows = Array.from(document.querySelectorAll<HTMLElement>("#mem-list .mem-row"));

for (const btn of memFilterBtns) {
  btn.addEventListener("click", () => {
    const kind = btn.dataset.kind ?? "all";
    for (const b of memFilterBtns) b.classList.toggle("active", b === btn);
    for (const row of memRows) {
      row.hidden = kind !== "all" && row.dataset.kind !== kind;
    }
  });
}

/* Chapter 3: Compute & Devices Filter */
const machFilterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("#mach-filters .t-btn"));
const machRows = Array.from(document.querySelectorAll<HTMLElement>("#mach-list .mach-row"));

for (const btn of machFilterBtns) {
  btn.addEventListener("click", () => {
    const mach = btn.dataset.mach ?? "all";
    for (const b of machFilterBtns) b.classList.toggle("active", b === btn);
    for (const row of machRows) {
      const tags = (row.dataset.mach ?? "all").split(/\s+/);
      row.classList.toggle("dimmed", !tags.includes(mach));
    }
  });
}

/* Chapter 4: Interactive Topology Inspector */
const inspName = $("insp-name");
const inspRole = $("insp-role");
const inspTags = $("insp-tags");
const archNodes = Array.from(document.querySelectorAll<SVGGElement>("#arch-svg .svg-node"));
const archEdges = Array.from(document.querySelectorAll<SVGElement>("#arch-svg .svg-edge"));
const routeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("#route-filters .t-btn"));

function showNode(id?: string) {
  if (!id) return;
  const info = nodeMeta[id];
  if (!info) return;
  for (const n of archNodes) n.classList.toggle("selected", n.dataset.node === id);
  inspName.textContent = info.name;
  inspRole.textContent = info.role;
  renderTags(inspTags, info.tags);
}

for (const n of archNodes) {
  n.addEventListener("click", () => showNode(n.dataset.node));
  n.addEventListener("mouseenter", () => showNode(n.dataset.node));
  n.addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      showNode(n.dataset.node);
    }
  });
}

for (const btn of routeButtons) {
  btn.addEventListener("click", () => {
    const route = btn.dataset.route ?? "all";
    for (const b of routeButtons) b.classList.toggle("active", b === btn);
    for (const n of archNodes) {
      const list = (n.dataset.routes ?? "").split(/\s+/);
      n.classList.toggle("dimmed", !list.includes(route));
    }
    for (const e of archEdges) {
      const list = (e.dataset.routes ?? "").split(/\s+/);
      e.classList.toggle("dimmed", !list.includes(route));
    }
  });
}

/* Chapter 4: Interactive Sequence Lifecycle Player */
const seqSteps = Array.from(document.querySelectorAll<SVGGElement>("#seq-svg .seq-step"));
const seqPills = Array.from(document.querySelectorAll<HTMLButtonElement>("#seq-pills .t-btn"));
const seqBadge = $("seq-badge");
const seqCaption = $("seq-caption");
const seqTags = $("seq-tags");
const playBtn = $<HTMLButtonElement>("seq-play");
const resetBtn = $<HTMLButtonElement>("seq-reset");
let seqTimer: number | undefined;

function setStep(step: string) {
  for (const p of seqPills) p.classList.toggle("active", p.dataset.step === step);
  for (const g of seqSteps) {
    const active = step === "all" || g.dataset.step === step;
    g.classList.toggle("dimmed", !active);
    g.classList.toggle("active", step !== "all" && g.dataset.step === step);
  }
  const m = seqMeta[step] ?? seqMeta.all!;
  seqBadge.textContent = m.badge;
  seqCaption.textContent = m.text;
  renderTags(seqTags, m.tags);
}

function stopPlay() {
  if (seqTimer !== undefined) {
    window.clearInterval(seqTimer);
    seqTimer = undefined;
  }
  playBtn.textContent = "▶ 逐步演示";
}

for (const p of seqPills) {
  p.addEventListener("click", () => {
    stopPlay();
    setStep(p.dataset.step ?? "all");
  });
}

for (const g of seqSteps) {
  g.addEventListener("click", () => {
    stopPlay();
    setStep(g.dataset.step ?? "all");
  });
}

resetBtn.addEventListener("click", () => {
  stopPlay();
  setStep("all");
});

playBtn.addEventListener("click", () => {
  if (seqTimer !== undefined) {
    stopPlay();
    return;
  }
  let cur = 1;
  playBtn.textContent = "⏸ 暂停";
  setStep(String(cur));
  seqTimer = window.setInterval(() => {
    cur += 1;
    if (cur > 6) {
      stopPlay();
      setStep("all");
      return;
    }
    setStep(String(cur));
  }, 1600);
});

/* Chapter 5: Highlights Filter */
const hlFilterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("#hl-filters .t-btn"));
const hlCards = Array.from(document.querySelectorAll<HTMLElement>("#hl-grid .hl-card"));

for (const btn of hlFilterBtns) {
  btn.addEventListener("click", () => {
    const filter = btn.dataset.hlFilter ?? "all";
    for (const b of hlFilterBtns) b.classList.toggle("active", b === btn);
    for (const card of hlCards) {
      const tags = (card.dataset.hl ?? "all").split(/\s+/);
      card.hidden = filter !== "all" && !tags.includes(filter);
    }
  });
}
