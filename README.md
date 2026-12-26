<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/joule-avatar-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/joule-avatar-light.png" />
  <img src="docs/assets/joule-avatar-light.png" alt="Joule" width="96" />
</picture>

<h1>Joule</h1>

<p>
  <strong>跑在 Cloudflare Durable Objects 上的单主人 Personal Agent</strong><br />
  <sub>Hibernate when idle, resume on demand.</sub>
</p>

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Runtime-Cloudflare_Workers-f38020?style=flat-square&amp;labelColor=21262d" />
    <source media="(prefers-color-scheme: light)" srcset="https://img.shields.io/badge/Runtime-Cloudflare_Workers-f38020?style=flat-square&amp;labelColor=f6f8fa" />
    <img src="https://img.shields.io/badge/Runtime-Cloudflare_Workers-f38020?style=flat-square&amp;labelColor=f6f8fa" alt="Cloudflare Workers" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Actors-Durable_Objects_%2B_SQLite-238636?style=flat-square&amp;labelColor=21262d" />
    <source media="(prefers-color-scheme: light)" srcset="https://img.shields.io/badge/Actors-Durable_Objects_%2B_SQLite-0d7148?style=flat-square&amp;labelColor=f6f8fa" />
    <img src="https://img.shields.io/badge/Actors-Durable_Objects_%2B_SQLite-0d7148?style=flat-square&amp;labelColor=f6f8fa" alt="Durable Objects" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Node.js-24%2B-1f6feb?style=flat-square&amp;labelColor=21262d" />
    <source media="(prefers-color-scheme: light)" srcset="https://img.shields.io/badge/Node.js-24%2B-0969da?style=flat-square&amp;labelColor=f6f8fa" />
    <img src="https://img.shields.io/badge/Node.js-24%2B-0969da?style=flat-square&amp;labelColor=f6f8fa" alt="Node.js 24+" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Tools-QuickJS_%C2%B7_MCP_%C2%B7_Cua-30363d?style=flat-square&amp;labelColor=21262d" />
    <source media="(prefers-color-scheme: light)" srcset="https://img.shields.io/badge/Tools-QuickJS_%C2%B7_MCP_%C2%B7_Cua-57606a?style=flat-square&amp;labelColor=f6f8fa" />
    <img src="https://img.shields.io/badge/Tools-QuickJS_%C2%B7_MCP_%C2%B7_Cua-57606a?style=flat-square&amp;labelColor=f6f8fa" alt="QuickJS, MCP, and Cua" />
  </picture>
</p>

<p>
  <a href="#01-物理部署架构">物理部署</a> ·
  <a href="#02-事件驱动的-agent-loop">事件循环</a> ·
  <a href="#03-核心能力与边界">核心机制</a> ·
  <a href="#04-组件职责与目录结构">组件与目录</a> ·
  <a href="#05-快速开始">快速开始</a> ·
  <a href="#06-部署你自己的实例">部署实例</a> ·
  <a href="#07-文档索引">文档索引</a>
</p>

</div>

Joule 面向单人自托管部署，是一个以独立个体运行的 Personal Agent。所有交互与后台通道统一接入单一 `owner` 主会话（`ThreadDO("owner")`）：管理台 `/admin/`、可选的 QQ（`QQ_OWNER` 私聊、普通私聊与群聊）、Gmail、Outlook、Joule 自有邮箱来信、GitHub Webhook、外部 Agent（`/mcp/peer`）、定时任务与子任务汇报在统一上下文连续协作，并通过回合级权限控制与分级上下文投影严格隔离高危工具与私密信息；空闲时 Durable Objects 自动休眠不计费。

主应用位于 `workers/`，Windows Sandbox（WSB）宿主机服务与 Cua 反向桥位于 `runner/`，VPS 部署模板位于 `deploy/cua/`，可独立挂载到外部编码 Agent 的配套 Skill 与 CLI 位于 `skills/joule-peer/`。内置交互式 Landing Page 源码位于 `site/index.html`，本地执行 `npm run dev` 或上线后访问 `/` 即可查看包含物理部署、事件循环、记忆系统、持久化与上下文工程的完整交互图解。

---

`main` 上的代码变更由 [发布窗口](docs/DEPLOY.md#发布)调度：空闲无在途主干发布时立即派发，有在途发布时按 10 分钟窗口合批。候选提交通过完整 CI 和 staging 验收后自动发布到生产。实验分支的手动部署和暂停方法见[线上测试环境](docs/DEPLOY.md#线上测试环境)。

## 设计定位

- **单一主会话与分级权限控制**：系统以单一 `owner` 会话连续运行并保持静态工具列表以稳定前置缓存；运行时通过 `TurnPrincipal`（`trusted` / `sandboxed` / `readonly`）与双范围动态 `toolPolicy`（`background` / `external`）在每轮工具钩子判定权限，支持在管理台「诊断 → 权限」动态开关后台自主与外部通道能力，同时对白名单 QQ 与 `sandboxed` Peer 的沙箱、子任务与媒体强制绑定独立 `ext:<scope>` 隔离，并对外部来信、个人设备、MCP 与 `owner_private` 记忆执行硬边界防线。
- **统一大脑（MindDO）与分级自治**：全局单例 `MindDO` 保存 Joule 自我认知、主人画像、联系人图谱、分级记忆（`owner_private` / `shared_with_person` / `public_self`）、外部收件箱以及 Tier 2 高风险动作提案（`ActionProposal`）。定时任务与一次性提醒统一由 `ScheduleDO` 触发 `owner` 会话的自主工作回合推进；自主回合调用 Tier 2 高风险外发动作时自动挂起生成带 `#8位短ID` 的提案（通过 `<pending-proposals>` 投影给主人直连回合），待主人在管理台或 IM 对话中批准。
- **虚拟 Actor 休眠与持久工作区**：每个会话对应一个 `ThreadDO`，每个子任务对应一个 `SubagentDO`。个人电脑休眠时，QQ 消息、邮件、GitHub 事件、定时任务与工作流仍在云端按需唤醒推进；持久笔记与项目产物保存在 `r2://home/` 中，`/scratch` 仅作临时容器工作台。需要重执行时再按需拉起 Cloudflare 编码容器，或经反向连接连回你自己的 Mac、Linux、Windows 与 Android 设备。
- **直连权威 DO 与集中遥测**：管理台会话、大脑、配置与写操作直接访问权威业务 DO（`ThreadDO`、`SubagentDO`、`MindDO`、`ScheduleDO`、`EventsDO`、`RegistryDO`、`BridgeDO`、`SandboxDO`）；请求明细、用量统计、工具轨迹、分级诊断日志与 `/admin/live` 实时推送由单例 `RequestsDO` 集中承载。
- **复用个人账号与外部服务**：支持绑定个人 ChatGPT 订阅账号（经 Codex 原生 OAuth 配对，共享推理与 `gpt-image-2` 生图额度）、DeepSeek API Key 和 Google Gemini API Key，并接入个人 Gmail、Outlook、Joule 邮箱与 GitHub App 事件，统一沉淀到 `MindDO` 长期记忆与各会话上下文中。

---

## 01 物理部署架构

所有入站消息、外部事件与管理台指令由 Cloudflare Workers 接入，路由至对应 `ThreadDO` 与 `SubagentDO`，状态持久化在各 DO 内嵌 SQLite 与私有 Cloudflare R2 中。需要沙箱执行时由 `SandboxDO` 按需拉起容器，或通过反向连接调用个人桌面与手机节点。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/deployment-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/deployment-light.svg" />
    <img src="docs/assets/deployment-light.svg" alt="Joule 物理部署架构图" width="100%" />
  </picture>
</p>

> 以下为个人生产实例最近一个 Cloudflare 计费周期的实测消耗参考，用于评估按需休眠模型的实际开销，并非平台硬限额；各子系统的契约上限与配额见 [云端功能与契约](docs/CLOUD-PARITY.md#1-资源预算与默认限制)。

| 资源项 | 计费周期消耗 | 占比与补充指标 |
| --- | --- | --- |
| **Workers** | 2.76 万次请求 | 0.3% 配额 · CPU 39s |
| **Durable Objects** | 59.7 万次请求 | 59.7% 配额 · 13.4 万 GB-s |
| **CF Sandbox** | 14.0 GiB-h | 56.0% 配额 · 95.6 vCPU-m |
| **SQLite / R2** | 342 / 152 MiB | 6.8% / 1.5% 配额 |

---

## 02 事件驱动的 Agent Loop

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/event-loop-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/event-loop-light.svg" />
    <img src="docs/assets/event-loop-light.svg" alt="ThreadDO 与 pi-durable 事件驱动 Agent Loop" width="100%" />
  </picture>
</p>

1. **事务性入队**：QQ、管理台、定时任务、外部事件与子任务汇报统一转为 `InboundInput` 写入 `inbound` SQLite 表，在同一事务中调用 `armPump()` 拨动单闹钟。
2. **首行出站隔离**：`ThreadDO.alarm()` 与 `SubagentDO.alarm()` 第一行同步调用 `modelAlarm.dispatch()`，在全新的 `alarm()` 中派发模型请求，隔离入站 RPC 对请求上下文的影响。
3. **非阻塞插话与驱逐恢复**：执行期间收到新输入写入 `InboxDoc`，按 `steer` 或 `followUp` 在工具边界消费；DO 被平台驱逐后，下一次 `alarm()` 从 `pi_*` 状态表安全续跑，结果未知的外部写操作不盲目重放。
4. **空闲零计费休眠**：所有输入、记忆抽取、投影同步与子任务定时器清零后调用 `deleteAlarm()`，对象进入休眠状态。

---

## 03 核心能力与边界

### 渠道协同、模型与多端执行

- **QQ、网页、自有邮箱与多渠道协同**：独立运行的 NapCat（可选）通过 `/onebot` 反向 WebSocket 连接 `BridgeDO`；所有入站消息、外部来信与自主任务统一接入 `ThreadDO("owner")`，回复按原入口目标投递（QQ 回对应群/私聊且同会话末尾自动附加会话状态行 `⏳ 状态：运行中` / `⏳ 状态：后台运行中` / `✓ 状态：已结束`；网页留管理台；自有邮箱来信通过 `external_action(action="mail_reply")` 原路回信并附带 `X-Joule-Loop: 1`，入站触发受每发件人每小时 5 次频控保护）。所有 QQ 出站消息写入持久化投递账本并受限速保护，网络中断后保留 `unknown` 状态供只读对账。
- **外部 Agent 双向接入（Peer MCP Server）**：外部编码 Agent 可通过无状态 `POST /mcp/peer` 调用 `ask_joule` / `poll_joule` 与 Joule 多轮交互，并借助同一把 `jp_` 令牌连接 `GET /peer/watch`（`BridgeDO("peer-watch:<id>")` 休眠 WebSocket）实时接收或通过 `/peer/inbox` 拉取签收主动下行消息；配套零依赖 Skill 与 CLI 位于 `skills/joule-peer/`。
- **多模型推理、联网搜索与生图**：支持 DeepSeek、Google Gemini 与 ChatGPT 订阅账号。ChatGPT 凭据由 `RegistryDO` 串行租约续期。主线程与子任务均支持对应供应商的服务端联网搜索（`web_search`、`deepseek_web_search`、`googleSearch`）与网页抓取，并通过 Codex 接口调用 `gpt-image-2` 生成或编辑图片，产物存入会话私有 R2。
- **Cloudflare 云端编码容器与持久存储**：`SandboxDO` 支持默认 `scratch`（`lite` 容器，空闲 3 分钟停止，`/scratch` 48 小时 TTL 的 `DirectoryBackup` 压缩备份，非缓存上限 32 MiB / 5,000 文件）与可选 `layerfs`（`basic` 容器，`/workspace` 永久持久化，由 `LayerfsQuotaDO` 执行原子配额记账与对账）两种存储模式。`r2://home/` 作为 Joule 跨回合持久存储保存长期笔记、草稿与项目交付物；`/out` 产物在命令退出后自动导出至 7 天 `r2://.tmp/...`，支持为子任务分配独立工作区或共享分支/快照挂载。
- **个人设备与持久 VM（Cua / Android ARC）**：通过自托管 Cua 反向 MCP 将个人电脑、持久 VM 与 Android 手机接入主人工作线程，开放目录查询（`list_spaces` / `list_tools`）、Shell（`space_bash`）、Linux/macOS 后台任务（`space_job`）、写文件（`space_write`）以及桌面或手机操作（`call_tool`）。详见 [设备接入说明](docs/DEVICE-MCP.md) 与 [Android ARC 配置](docs/android-arc-setup.md)。
- **Windows Sandbox（WSB）**：由 Windows 宿主机 `runner/` 创建与回收临时环境实例，支持单 session 连续执行、幂等收据查询与到期自动清理。

### 安全编排、记忆与可观测性

- **Code Mode 编排与能力衰减委派**：`ThreadDO("owner")` 固定只向模型直接暴露 10 个顶层静态工具，其余写操作、发信、定时、生图、MCP、外部 Agent 下行与沙箱控制面工具统一放入 `codemode` 按需脚本调用，并对 `<codemode>` 内联工具声明执行夜间低频衰减排序（3,000 token 预算、单日计次上限保护），大体积中间输出落盘 R2 不挤占主对话上下文。主线程派生 `SubagentDO` 时冻结能力快照，权限只能按 `mcpTools` 与当前授权交集收窄（Capability Attenuation），不能扩大。宿主在每次调用注入不可伪造的 `params._meta["joule/caller"]`，并按会话代次（Fencing Epoch）与任务租约（`MissionLease`）即时生效撤权。
- **统一大脑记忆、信息墙与分级自治**：`MindDO` 管理跨通道分级记忆、自我认知、主人画像、联系人图谱与外部收件箱；各回合按严格上下文投影接收所需信息，`owner_private` 记忆与敏感凭据不会投影到外部来信或非主人对话回合。自主回合触发 Tier 2 高风险外发动作时自动挂起生成带 `#8位短ID` 的 `ActionProposal`，等待主人在管理台或 IM 批准。
- **技能双版本 CAS 发布与事件引擎**：主人在编码工作区编写、自检技能并通过内容哈希与 Registry 修订号双版本 CAS 发布；每个技能拥有 AES-GCM 加密隔离登录态沙箱。`ScheduleDO` 负责定时任务，`EventsDO` 处理 Gmail 推送、Outlook 增量同步、Joule 邮箱收发与 GitHub App Webhook，并将重要动态路由至 `MindDO` / `owner` 私聊或邮件会话。
- **以 Personal Agent 为核心的空间管理台**：`/admin/` 以空间拓扑总览（Hub）为核心，点击中央像素核心打开「对话」，顶部状态胶囊打开「诊断」，外围围绕 9 个节点模块（「IM」、「模型」、「用量」、「记忆」、「事件源」、「定时任务」、「沙箱」、「MCP」、「提案」），支持 `/` 命令面板、用量趋势、调用树、OTLP JSON 导出及各类运维配置。

---

## 04 组件职责与目录结构

| 组件 | 核心职责 |
| --- | --- |
| `MindDO` | 全局大脑单例：存储自我认知、主人画像、分级记忆、联系人图谱、外部收件箱及 `ActionProposal` 审批状态机 |
| `BridgeDO` | 维护 NapCat 反向 WebSocket 连接、聊天目录、限速熔断、持久化发送账本（`queued / sending / sent / unknown / failed / rejected`），以及按 Peer 独立的 `PeerWatchHub`（`peer-watch:<id>`）休眠 WebSocket 监听 |
| `ThreadDO` | 单一主人会话执行引擎（`ThreadDO("owner")`），统一承接 Web、QQ 全部私聊/群聊、Joule 邮箱来信、事件分诊与自主定时回合，按回合权限域控制工具调用 |
| `SubagentDO` | 异步子任务执行，冻结派出时的身份与能力快照，支持显式分配工作区（`sandboxId`）与收窄 MCP 工具列表（`mcpTools`） |
| `RegistryDO` | 全局设置、模型账号与 OAuth 加密凭据（`OAUTH_STORE_KEY`）、技能（双版本 CAS）与动态 MCP 服务配置 |
| `RequestsDO` | 集中保存有界模型请求快照、Token 用量、Code Mode 工具树、Pi 原生遥测与 `/admin/live` 实时推送中心 |
| `ScheduleDO` / `EventsDO` | `ScheduleDO` 负责定时规则调度；Worker 每日 UTC 19:30 Cron 直接触发 `owner` 线程维护（含记忆整理、保留清理与 `<codemode>` 权重夜间结算）；`EventsDO` 负责 Gmail / Outlook / Joule 邮箱 / GitHub App 事件的验签、去重与向 owner 的投递 |
| `SandboxDO` / `LayerfsQuotaDO` / `CloudflareWorkspaceResourcesDO` | 按需启动 Cloudflare 编码容器，管理 `scratch`（`/scratch` 48 小时备份）与可选 `layerfs`（`/workspace` 永久持久化及 `LayerfsQuotaDO` 原子配额账本）、`/out` 导出及 `r2://` 持久对象，登记分配独立工作区并执行有界 GC |

<details>
<summary>展开查看完整仓库目录结构与说明</summary>

<br />

| 目录 | 说明 |
| --- | --- |
| `workers/src/` | Cloudflare Worker 入口、Durable Objects、模型传输层、记忆系统、GitHub/邮件事件与管理台后端路由 |
| `workers/browser/` | 管理台前端 TypeScript 源码（独立严格 DOM 类型检查，通过 esbuild 代码分割构建） |
| `site/` | 公开 Landing Page 源码（`index.html`、`landing.ts`、`landing.css`、`joule.png`），由 `build-admin.mjs` 与管理台一并打包至 `workers/public/` |
| `workers/sandbox/` | Cloudflare 按需编码沙箱容器镜像（`Dockerfile` 与 `Dockerfile.layerfs`）及由 `container.exec` 调用的运行时脚本（`runtime.mjs` / `workspace.mjs`） |
| `workers/test/` | 运行在 `workerd` 中的业务与权限测试，以及独立 Node 测试（管理台 UI、部署配置、采集器、沙箱脚本、登录助手、技能导入等） |
| `workers/scripts/` | 管理台构建与 Chrome UI 校验、部署配置合并、Cloudflare OAuth 客户端登记、Secret 上传、技能导入与早报采集脚本 |
| `workers/deployments/` | 部署档案目录（`example.json` 模板与生产环境配置） |
| `workers/evals/` | 本地 Agent 评测 CLI、脚本模型与离线 HTML 报告生成器 |
| `workers/device/` | 桌面端 Cua 设备一键配对安装脚本（`join.sh` / `join.ps1`） |
| `workers/tail-consumer/` | 独立 Tail Consumer Worker（`cs-agent-tail`），采集平台级调用异常与运行时告警写入 `RequestsDO` |
| `workers/codex-protocol/` | 固定的 Codex 客户端协议版本清单（由 Dependabot 每周检查更新） |
| `runner/` | WSB 宿主机服务、临时实例执行器、Cua 反向 MCP 桥及其验证脚本 |
| `e2e/` | Playwright 浏览器与渠道端到端验收套件（独立 `package-lock.json`） |
| `skills/` | 可独立挂载到外部编码 Agent 的配套 Skill 与零依赖脚本（如 `skills/joule-peer/`） |
| `deploy/` | Cua 控制机（VPS）systemd 单元、Caddyfile 模板与 CI 自动发布脚本 |
| `scripts/` | Git worktree 协作脚本（`wt.ps1`）、CI 变更范围检查及本机 CS2 Workshop 接入脚本 |
| `docs/` | 架构设计、运行契约、安全边界与运维部署文档 |

> **说明**：旧版常驻 Node 主服务、旧观测面板、本机 Gmail 侧车与 Docker Compose 部署均已移除。NapCat 作为独立 QQ 协议端运行；CS2 Workshop 本体属于独立项目，本仓库仅保留连接它的本机 MCP 与 Tunnel 脚本。本机私有目录（`.env`、`secrets/`、`data/`、`workspace/`、`napcat/`）由 Git 忽略，不纳入代码提交。

</details>

---

## 05 快速开始

### 环境要求

- **Node.js** 24+ 与 **npm**
- **Windows 环境（可选）**：仅在运行 WSB 原生验证（`test:wsb`）时需要；常规检查在 macOS、Linux 与 Windows 均可完成。
- **Docker（可选）**：仅在实际部署构建 Cloudflare 编码沙箱镜像时需要；本地 `npm run check` 与 `npm run build` 使用 dry-run，不构建容器镜像。

### 安装与全套检查

仓库根目录 `package.json` 提供统一命令入口，实际依赖分别由 `workers/package-lock.json` 与 `runner/package-lock.json` 锁定：

```sh
# 在当前 worktree 分别安装 workers/ 与 runner/ 的固定依赖
npm run install:workers

# 执行全套静态检查、测试与打包验证（不发布服务）
npm run check
```

`npm run check` 采用两阶段流水线（`scripts/run-check.mjs`）：先一次性构建管理台前端与 `runner` 产物，再并行执行以下校验：

1. `workers`（服务端与浏览器端）与 `runner` 的 TypeScript 类型检查（含管理台 UI 构建产物检查）。
2. 仓库脚本单测（`scripts/*.test.mjs`）、测试卫生门禁（`scripts/check-test-hygiene.mjs`）与循环依赖检查（`scripts/check-import-cycles.mjs`）。
3. `vitest` 双池测试：轻量 `node` 池纯逻辑单测（含管理台前端会话与实时同步状态机），以及 `workerd` 运行时中的业务、权限、恢复与路由契约测试（本机按 CPU 自适应 2～6 并发、CI 3 并发，均以 `isolate: true` 隔离执行）。
4. 独立 Node 环境测试（部署配置、沙箱脚本、Codex 登录助手与 `runner` 单元测试）。
5. Wrangler 默认开发配置（`workers/wrangler.jsonc`）与 `tail-consumer` 的 dry-run 打包检查（`--containers-rollout=none`）。

浏览器端到端用例覆盖真实管理台、网页回复、执行轨迹和 R2 附件。测试实例采用独立的 Worker、域名与存储。见[端到端验证](docs/EVAL.md#浏览器端到端验证)与[线上测试环境](docs/DEPLOY.md#线上测试环境)。

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run install:workers` | 在当前 worktree 独立安装 `workers/` 和 `runner/` 依赖 |
| `npm run dev` | 启动本地 Wrangler 开发服务（自动监听并构建 Landing 页与管理台前端） |
| `npm run typecheck` | 执行 `workers`（服务端与浏览器端）与 `runner` 类型检查 |
| `npm test` | 运行 `node` 纯逻辑与 `workerd` 业务测试（排查时可设置 `VITEST_MAX_WORKERS=1` 或 `-- --maxWorkers=1` 串行运行） |
| `npm run test:related -- src/<文件>.ts` | 根据静态 import 关系仅运行单模块改动相关的测试（路径相对 `workers/`） |
| `npm run eval` | 在本地运行 agent 案例并生成可离线查看的 [评测报告](docs/EVAL.md) |
| `npm run test:node` | 运行 `workers` 独立 Node 测试与 `runner` 测试 |
| `npm --prefix runner run test:wsb` | 在支持 Windows Sandbox 的 Windows 主机上运行真实 WSB 冒烟测试 |
| `npm run build` | 构建 `runner` 及 guest 执行器，并执行不发布的 Worker 打包检查 |
| `npm run deploy -- deployments/<档案>.json` | 合并指定部署档案并发布 Workers 与编码沙箱镜像（需显式授权） |

---

## 06 部署你自己的实例

完整步骤、Secret 清单与故障排查见 [部署与验证](docs/DEPLOY.md) 与 [Workers 开发与管理](workers/README.md)。

1. **准备部署档案**：复制 `workers/deployments/example.json` 为被 Git 忽略的 `workers/deployments/my.local.json`，填入 Worker 名称、`PUBLIC_ORIGIN`、路由域名与 R2 桶名称。
2. **配置运行密钥**：参考 `.env.example` 准备 `.env`，若开启 QQ 通道可配置 `NAPCAT_TOKEN` 与 `QQ_OWNER`（可选，不配时仅管理台与自有邮箱/事件运行），按需填入 `DEEPSEEK_APIKEY` 与 `GEMINI_API_KEY`。`ADMIN_TOKEN` 与 `OAUTH_STORE_KEY`（32 字节加密主密钥，已有实例切勿覆盖）由 `workers/scripts/put-secrets.sh` 从 `secrets/admin-token.env` 和 `secrets/oauth-store-key.env` 读取并在缺失时自动生成，不从 `.env` 读取。批量上传要求两项 QQ 配置齐全。接入 QQ 时运行 `bash workers/scripts/put-secrets.sh deployments/my.local.json` 上传。未接入 QQ 时请按[凭据与 NapCat](docs/DEPLOY.md#凭据与-napcat)逐项设置密钥。
3. **接入模型与设备**：
   - **NapCat**：配置反向 WebSocket 指向 `wss://<Worker 域名>/onebot`，携带相同 `NAPCAT_TOKEN`。
   - **模型账号**：DeepSeek 通过 `DEEPSEEK_API_KEY`（`.env` 中为 `DEEPSEEK_APIKEY`）配置，Gemini 通过 `GEMINI_API_KEY` 配置。个人 ChatGPT 订阅可在 `/admin/` 管理台下载一次性本机配对助手完成 Codex OAuth 登录。
   - **个人设备、Android 与远程沙箱**：桌面设备与持久 VM 按自托管 Cua 接入，Android 手机通过原版 ARC 接入，临时 WSB 单独登记宿主机服务。详见 [个人设备与持久 VM](docs/DEVICE-MCP.md)、[Android ARC 配置](docs/android-arc-setup.md) 与 [Windows Sandbox](docs/WINDOWS-MCP.md)。
4. **上线核对**：公开 `/healthz` 仅检查 Worker 进程存活。部署后请携带 `Authorization: Bearer <ADMIN_TOKEN>` 请求 `/admin/health`，或登录 `/admin/` 点击顶部状态胶囊打开「诊断」核对 Worker、Bridge 与模型组件的实际状态。

---

## 07 文档索引

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 架构与契约 | [架构与运行设计](docs/ARCHITECTURE.md) | 入口路由、身份租约、DO 职责、`ModelAlarm` 与遥测写入 |
| 功能与限额 | [云端功能与契约](docs/CLOUD-PARITY.md) | 资源预算、发送账本、`SandboxDO` 生命周期、Skill 状态沙箱与 MCP 权限 |
| 管理与观测 | [管理台指南](docs/ADMIN-CONSOLE.md) | `/admin/` 分区说明、提案与大脑管理、上下文监控与 OTLP 导出 |
| 记忆与通信 | [记忆系统](docs/MEMORY-SYSTEM.md) · [Agent 通信](docs/AGENT-COMMUNICATION.md) | 分级记忆、信息墙投影、线程内子任务委派、任务租约与防重放信封 |
| 部署与接入 | [部署与验证](docs/DEPLOY.md) · [Workers 指南](workers/README.md) | 档案配置、OAuth 与邮箱绑定、Tail Consumer、CI 范围与发布核对 |
| 工具与设备 | [动态 MCP](docs/MCP-SETUP.md) · [Cua 设备](docs/DEVICE-MCP.md) · [VPS 模板](deploy/cua/README.md) · [Android ARC](docs/android-arc-setup.md) · [Windows Sandbox](docs/WINDOWS-MCP.md) | 远程 HTTPS/反向 WS MCP、桌面配对与执行路由、手机接入及 WSB 宿主机配置 |
| 事件与扩展 | [GitHub 事件](docs/GITHUB-EVENTS.md) · [本地 Workshop](docs/WORKSHOP-LOCAL.md) · [QQ 附件诊断](docs/ATTACHMENT-DIAGNOSTICS.md) · [技能与早报](docs/NEWS-SKILL.md) · [评测说明](docs/EVAL.md) | Webhook 安全边界、CS2 Tunnel、结构化阶段日志、技能发布与本地 Eval |
| 协作与安全 | [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) | PR 检查流程、测试池卫生约束与安全漏洞报告渠道 |

## 许可说明

当前仓库仅公开源码供查阅，尚未提供开源许可证或授予额外使用许可；如需额外授权，请联系维护者。
