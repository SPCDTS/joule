<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/joule-avatar-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/joule-avatar-light.png" />
  <img src="docs/assets/joule-avatar-light.png" alt="Joule" width="96" />
</picture>

<h1>Joule</h1>

<p>
  <strong>跑在 Cloudflare Durable Objects 上的单主人个人智能体控制面</strong><br />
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

Joule 面向单人自托管部署。主人通过 QQ（私聊与群聊）和 `/admin/` 管理台交互。QQ 消息、Gmail、Outlook、Joule 邮箱、GitHub Webhook、定时任务与子任务汇报统一进入同一个 `inbound` 收件队列；空闲时 Durable Objects 自动休眠不计费，事件到达再按需唤醒处理。

主应用位于 `workers/`，Windows Sandbox（WSB）宿主机服务与 Cua 反向桥位于 `runner/`，VPS 部署模板位于 `deploy/cua/`。内置交互式 Landing Page 源码位于 `workers/browser/landing.html`，本地执行 `npm run dev` 或上线后访问 `/` 即可查看包含物理部署、事件循环、记忆系统、持久化与上下文工程的完整交互图解。

---

## 设计定位

- **单主人能力边界（防 Confused Deputy）**：全部权限以 `QQ_OWNER` 为根。主人在本人私聊和管理台拥有完整控制权。群聊和非主人私聊的跨会话发消息、外部 MCP 与写操作一律由宿主按真实触发身份、会话代次和授权边界校验或逐次审批，模型传入的参数无法提升权限。
- **虚拟 Actor 休眠与持久执行**：每个会话对应一个 `ThreadDO`，每个子任务对应一个 `SubagentDO`。个人电脑休眠时，QQ 消息、邮件、GitHub 事件与定时任务仍在云端继续推进；需要重执行时再按需拉起 Cloudflare 编码容器，或经反向连接连回你自己的 Mac、Linux、Windows 与 Android 设备。
- **控制面与数据面分离（CQRS 只读投影）**：执行侧状态通过 SQLite 触发器与事务性发件箱增量同步到 `RequestsDO` 只读副本。管理台查询只读副本，绝不唤醒休眠中的 `ThreadDO` 或 `SubagentDO`。
- **复用个人账号与外部服务**：支持绑定个人 ChatGPT 订阅账号（经 Codex 原生 OAuth 配对，共享推理与 `gpt-image-2` 生图额度）、DeepSeek API Key 和 Google Gemini API Key，并接入个人 Gmail、Outlook 与 GitHub App 事件，统一沉淀到分作用域的长期记忆中。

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
2. **首行出站隔离**：`ThreadDO.alarm()` 与 `SubagentDO.alarm()` 第一行同步调用 `modelAlarm.dispatch()`，在全新的 `alarm()` 中派发 OpenAI 或 Codex 请求，隔离入站 RPC 对请求上下文的影响。
3. **非阻塞插话与驱逐恢复**：执行期间收到新输入写入 `InboxDoc`，按 `steer` 或 `followUp` 在工具边界消费；DO 被平台驱逐后，下一次 `alarm()` 从 `pi_*` 状态表安全续跑，结果未知的外部写操作不盲目重放。
4. **空闲零计费休眠**：所有输入、记忆抽取、投影同步与子任务定时器清零后调用 `deleteAlarm()`，对象进入休眠状态。

---

## 03 核心能力与边界

### 渠道协同、模型与多端执行

- **QQ 与网页双入口及幂等投递**：独立运行的 NapCat 通过 `/onebot` 反向 WebSocket 连接 `BridgeDO`。管理台 `/admin/` 可打开任意 QQ 会话继续对话，共享同一上下文，网页发起的回复默认留在网页。所有 QQ 出站消息写入持久化投递账本并受限速保护，网络中断后保留 `unknown` 状态供只读对账，不自动重发。
- **多模型推理、联网搜索与生图**：支持 DeepSeek、Google Gemini 与 ChatGPT 订阅账号。ChatGPT 凭据由 `RegistryDO` 串行租约续期。主线程与子任务均支持对应供应商的服务端联网搜索（`web_search`、`deepseek_web_search`、`googleSearch`）与网页抓取，并通过 Codex 接口调用 `gpt-image-2` 生成或编辑图片，产物存入会话私有 R2。
- **Cloudflare 云端编码容器**：`SandboxDO` 按需启动 Lite 容器，空闲 3 分钟停止。`/scratch` 工作台以 48 小时 TTL 的 `DirectoryBackup` 压缩备份至 R2（非缓存上限 32 MiB / 5,000 文件），`/out` 产物在命令退出后自动导出至 7 天 `r2://.tmp/...`，长期文件存入 `r2://`（`ObjectFiles`），支持为子任务分配独立空工作区。
- **个人设备与持久 VM（Cua / Android ARC）**：通过自托管 Cua 反向 MCP 将个人电脑、持久 VM 与 Android 手机接入对话，按设备授权开放目录查询（`list_spaces` / `list_tools`）、Shell（`space_bash`）、Linux/macOS 后台任务（`space_job`）、写文件（`space_write`）以及桌面或手机操作（`call_tool`）。详见 [设备接入说明](docs/DEVICE-MCP.md) 与 [Android ARC 配置](docs/android-arc-setup.md)。
- **Windows Sandbox（WSB）**：由 Windows 宿主机 `runner/` 创建与回收临时环境实例，支持单 session 连续执行、幂等收据查询与到期自动清理。

### 安全编排、记忆与可观测性

- **Code Mode 编排与能力衰减委派**：模型在 QuickJS 沙箱中编写脚本串联多步工具调用，大体积中间输出落盘 R2 不挤占主对话上下文。主线程派生 `SubagentDO` 时冻结能力快照，权限只能按 `mcpTools` 与当前授权交集收窄（Capability Attenuation），不能扩大。宿主在每次调用注入不可伪造的 `params._meta["joule/caller"]`，并按会话代次（Fencing Epoch）与任务租约（`MissionLease`）即时生效撤权。
- **个人长期记忆与前缀缓存**：按 `owner`、群聊与私聊作用域隔离存储长期记忆，支持带原文证据的后台抽取、显式条目保护、遗忘触发的画像异步重建与夜间整理。系统将稳定 4 KiB 画像固定在请求前缀以命中 KV 前缀缓存，未完成待办独立随回合增量更新。
- **技能双版本 CAS 发布与事件引擎**：主人在编码工作区编写、自检技能并通过内容哈希与 Registry 修订号双版本 CAS 发布；每个技能拥有 AES-GCM 加密隔离登录态沙箱。`ScheduleDO` 负责定时任务，`EventsDO` 处理 Gmail 推送、Outlook 增量同步、Joule 邮箱收发与多身份 GitHub App Webhook，并将摘要投递至主人私聊。
- **可观测与运维管理台**：`/admin/` 提供 Token 用量与缓存命中率趋势、侧栏 24 小时会话与子任务拓扑、子任务只读流式查看、请求级上下文组成与相邻回合 diff、Code Mode 内部调用树、OTLP JSON 链路导出，以及带 CAS 保护的人设、记忆、授权、MCP 与运维配置管理。

---

## 04 组件职责与目录结构

| 组件 | 核心职责 |
| --- | --- |
| `BridgeDO` | 维护 NapCat 反向 WebSocket 连接、聊天目录、限速熔断与持久化发送账本（`queued / sending / sent / unknown / failed / rejected`） |
| `ThreadDO` | 会话级执行引擎（`pi-durable`），主人私聊共享 `owner` 线程，群与外部私聊按各自键隔离；管理人设、记忆、技能、Code Mode、`ModelAlarm` 出站与子任务权限复核 |
| `SubagentDO` | 异步子任务执行，冻结派出时的身份与能力快照，支持显式分配工作区（`sandboxId`）与收窄 MCP 工具列表（`mcpTools`） |
| `RegistryDO` | 全局设置、模型账号与 OAuth 加密凭据（`OAUTH_STORE_KEY`）、人设、技能（双版本 CAS）、跨目标发送与会话 MCP 授权 |
| `RequestsDO` | 集中保存有界模型请求快照、Token 用量、Code Mode 工具树，以及各会话/子任务的只读展示副本（`view:thread:*` / `view:sub:*`） |
| `ScheduleDO` / `EventsDO` | `ScheduleDO` 负责定时规则调度；Worker 每日 UTC 19:30 Cron 直接触发各 `ThreadDO` 维护；`EventsDO` 负责 Gmail / Outlook / Joule 邮箱 / GitHub App 事件的验签、去重与向 owner 的投递 |
| `SandboxDO` / `CloudflareWorkspaceResourcesDO` | 按需启动 Cloudflare 编码容器，管理 `/scratch` 备份、`/out` 导出及 `r2://` 持久对象，登记分配独立工作区并执行有界 GC |

<details>
<summary>展开查看完整仓库目录结构与说明</summary>

<br />

| 目录 | 说明 |
| --- | --- |
| `workers/src/` | Cloudflare Worker 入口、Durable Objects、模型传输层、记忆系统、GitHub/邮件事件与管理台后端路由 |
| `workers/browser/` | Landing 页与管理台前端 TypeScript 源码（独立严格 DOM 类型检查，通过 esbuild 代码分割构建） |
| `workers/sandbox/` | Cloudflare 按需编码沙箱容器镜像（`Dockerfile`）及由 `container.exec` 调用的运行时脚本（`runtime.mjs` / `workspace.mjs`） |
| `workers/test/` | 运行在 `workerd` 中的业务与权限测试，以及独立 Node 测试（管理台 UI、部署配置、采集器、沙箱脚本、登录助手、技能导入等） |
| `workers/scripts/` | 管理台构建与 Chrome UI 校验、部署配置合并、Cloudflare OAuth 客户端登记、Secret 上传、技能导入与早报采集脚本 |
| `workers/deployments/` | 部署档案目录（`example.json` 模板与生产环境配置） |
| `workers/evals/` | 本地 Agent 评测 CLI、脚本模型与离线 HTML 报告生成器 |
| `workers/device/` | 桌面端 Cua 设备一键配对安装脚本（`join.sh` / `join.ps1`） |
| `workers/tail-consumer/` | 独立 Tail Consumer Worker（`cs-agent-tail`），采集平台级调用异常与运行时告警写入 `RequestsDO` |
| `workers/codex-protocol/` | 固定的 Codex 客户端协议版本清单（由 Dependabot 每周检查更新） |
| `runner/` | WSB 宿主机服务、临时实例执行器、Cua 反向 MCP 桥及其验证脚本 |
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

`npm run check` 依次执行：

1. `workers` 与 `runner` 的 TypeScript 类型检查（含管理台浏览器源码构建与检查）。
2. 仓库脚本单测（`scripts/*.test.mjs`）与测试卫生门禁（`scripts/check-test-hygiene.mjs`）。
3. 轻量 `node` 池纯逻辑单测，以及 `workerd` 运行时中的业务、权限、恢复与路由契约测试（本机默认最多并发 2 个测试文件）。
4. 独立 Node 环境测试（管理台 UI、部署配置、采集器、沙箱脚本、Codex 登录助手、技能导入与 `runner` 单元测试）。
5. `runner` 来宾执行器、WSB 启动助手与 Cua 反向桥构建，以及 Wrangler 默认开发配置（`workers/wrangler.jsonc`）与 `tail-consumer` 的 dry-run 打包检查（`--containers-rollout=none`）。

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run install:workers` | 在当前 worktree 独立安装 `workers/` 和 `runner/` 依赖 |
| `npm run dev` | 启动本地 Wrangler 开发服务（自动监听并构建 Landing 页与管理台前端） |
| `npm run typecheck` | 执行 `workers`（服务端与浏览器端）与 `runner` 类型检查 |
| `npm test` | 运行 `node` 纯逻辑与 `workerd` 业务测试（排查时可加 `-- --maxWorkers=1` 串行运行） |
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
2. **配置运行密钥**：参考 `.env.example` 准备 `.env`，必填 `NAPCAT_TOKEN` 与 `QQ_OWNER`（主人 QQ 号），按需填入 `DEEPSEEK_APIKEY` 与 `GEMINI_API_KEY`。`ADMIN_TOKEN` 与 `OAUTH_STORE_KEY`（32 字节加密主密钥，已有实例切勿覆盖）由 `workers/scripts/put-secrets.sh` 从 `secrets/admin-token.env` 和 `secrets/oauth-store-key.env` 读取并在缺失时自动生成，不从 `.env` 读取。准备就绪后运行 `bash workers/scripts/put-secrets.sh deployments/my.local.json` 上传。
3. **接入模型与设备**：
   - **NapCat**：配置反向 WebSocket 指向 `wss://<Worker 域名>/onebot`，携带相同 `NAPCAT_TOKEN`。
   - **模型账号**：DeepSeek 通过 `DEEPSEEK_API_KEY`（`.env` 中为 `DEEPSEEK_APIKEY`）配置，Gemini 通过 `GEMINI_API_KEY` 配置。个人 ChatGPT 订阅可在 `/admin/` 管理台下载一次性本机配对助手完成 Codex OAuth 登录。
   - **个人设备、Android 与远程沙箱**：桌面设备与持久 VM 按自托管 Cua 接入，Android 手机通过原版 ARC 接入，临时 WSB 单独登记宿主机服务。详见 [个人设备与持久 VM](docs/DEVICE-MCP.md)、[Android ARC 配置](docs/android-arc-setup.md) 与 [Windows Sandbox](docs/WINDOWS-MCP.md)。
4. **上线核对**：公开 `/healthz` 仅检查 Worker 进程存活。部署后请携带 `Authorization: Bearer <ADMIN_TOKEN>` 请求 `/admin/health`，或登录 `/admin/` 在侧栏底部状态区核对 Worker、Bridge 与模型组件的实际状态。

---

## 07 文档索引

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 架构与契约 | [架构与运行设计](docs/ARCHITECTURE.md) | 入口路由、身份租约、DO 职责、`ModelAlarm` 与 CQRS 增量投影 |
| 功能与限额 | [云端功能与契约](docs/CLOUD-PARITY.md) | 资源预算、发送账本、`SandboxDO` 生命周期、Skill 状态沙箱与 MCP 权限 |
| 管理与观测 | [管理台指南](docs/ADMIN-CONSOLE.md) | `/admin/` 分区说明、按账号与会话授权、上下文监控与 OTLP 导出 |
| 记忆与通信 | [记忆系统](docs/MEMORY-SYSTEM.md) · [Agent 通信](docs/AGENT-COMMUNICATION.md) | 作用域记忆、画像合成、跨会话边授权、任务租约与防重放信封 |
| 部署与接入 | [部署与验证](docs/DEPLOY.md) · [Workers 指南](workers/README.md) | 档案配置、OAuth 与邮箱绑定、Tail Consumer、CI 范围与发布核对 |
| 工具与设备 | [动态 MCP](docs/MCP-SETUP.md) · [Cua 设备](docs/DEVICE-MCP.md) · [VPS 模板](deploy/cua/README.md) · [Android ARC](docs/android-arc-setup.md) · [Windows Sandbox](docs/WINDOWS-MCP.md) | 远程 HTTPS/反向 WS MCP、桌面配对与执行路由、手机接入及 WSB 宿主机配置 |
| 事件与扩展 | [GitHub 事件](docs/GITHUB-EVENTS.md) · [本地 Workshop](docs/WORKSHOP-LOCAL.md) · [QQ 附件诊断](docs/ATTACHMENT-DIAGNOSTICS.md) · [技能与早报](docs/NEWS-SKILL.md) · [评测说明](docs/EVAL.md) | Webhook 安全边界、CS2 Tunnel、结构化阶段日志、技能发布与本地 Eval |
| 协作与安全 | [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) | PR 检查流程、测试池卫生约束与安全漏洞报告渠道 |

## 许可说明

当前仓库仅公开源码供查阅，尚未提供开源许可证或授予额外使用许可；如需额外授权，请联系维护者。
