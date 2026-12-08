# Joule 架构与运行设计

应用统一运行在 Cloudflare Workers，入口、依赖和构建配置集中在 `workers/`（入口 `workers/src/index.ts`）。`runner/` 提供 Windows 宿主机上的 WSB 临时环境服务。个人设备与持久 VM 通过自托管 Cua 控制节点共享一个设备目录，可按会话查询设备及其 Driver 工具说明。

## 1. 请求入口与消息执行

`workers/src/index.ts` 提供公开 Landing 页（`/`、`/landing.<hash>.js`、`/joule.<hash>.png`）、`/healthz`、`/onebot` NapCat 反向 WebSocket、`/cua/join/*` 桌面设备配对、管理台与管理 API、私有媒体下载、MCP OAuth 与定时任务入口。公开 `/healthz` 仅证明 Worker 存活，不访问 DO；运行详情位于鉴权的 `/admin/health`，管理数据和写操作必须携带 Bearer `ADMIN_TOKEN` 或经 `POST /admin/session` 签发的 `HttpOnly` 会话票据（配合 `X-Joule-Admin: 1` 同源头校验）。Codex 配对入口先校验票据格式，再按实际流字节读取最多 64 KiB JSON，令牌字段最多 16,384 字符，最终由 Registry 校验并消费票据。

1. 独立 NapCat（可选）经 `/onebot` 连接 `BridgeDO`；Bridge 校验身份、触发条件和作用域，记录消息并路由到 `ThreadDO`。
2. `ThreadDO` 覆盖四类线程：`owner`（主人主会话）、`work:<名称>`（自主后台工作流）、`ext:mail:<16hex>`（Joule 自有邮箱外部来信会话）与隔离的普通 QQ 会话（`group:<群号>` / `private:<QQ号>`）。执行前根据线程域从 `MindDO` 投影上下文（信息墙）。
3. QQ 回复经 Bridge 的发送账本与限速规则投递；管理台网页续聊共享相应会话上下文，网页回复默认留在网页（网页主人在交互回合显式指定 `target` 时可投递到 QQ）；外部邮箱线程可通过 `mail_thread_reply` 回信，触发 Tier 2 审批的动作由 `ActionProposal` 挂起待主人批准。
4. 子任务在 `SubagentDO` 中运行，定时任务由 `ScheduleDO` 调度，外部事件由 `EventsDO` 处理，全局大脑与到期承诺闹钟由 `MindDO` 管理。

## 2. 统一身份、分级自治与信息墙

系统定位为单主人个人智能体（`workers/src/identity.ts`）：管理台网页账号 `admin:web` 与可选的 `QQ_OWNER` 统一识别为主人（`isOwnerActor`），不再保留多租户外部授权表或跨主线程 `agent_send`。`workers/src/auth/policy.ts` 判定本轮执行身份、`domain`（`direct_human` / `mission_continuation` / `background_work` / `external_untrusted` / `scheduled_event`）与任务租约：

- **主人工作线程（`owner` 与 `work:*`）**：拥有完整个人工具、数字家园 `r2://home/`、`MindDO` 读写与管理控制面；后台工作流按 `workers/src/agency/policy.ts` 的 Tier 0（只读与内记）、Tier 1（安全内部进展与可信草稿）直接执行，Tier 2（外发邮件或跨目标写操作）写入 `action_proposals` 挂起生成审批提案。
- **外部来信线程（`ext:mail:<hash>`）**：围绕外部发件人与规范化主题维持连续上下文，仅挂载只读查证、外部观察上报（`note_observation` / `relay_to_owner`）与受限回信工具；回信携带 `X-Joule-Loop: 1` 与每小时每发件人限频（5 次），并向主人汇报摘要。
- **普通 QQ 群聊与外部私聊（`group:*` / `private:*`）**：保留纯对话能力，零高危工具（禁止沙箱命令、设备、MCP、外发或控制面）；`workers/src/mind/projection.ts` 的 Context Projection 强制剥离 `owner_private` 记忆与内部信息，严防信息泄漏与 Confused Deputy。

子任务保存派出时的身份快照，执行敏感能力时仍检查当前主人权限与代次（`session_generation`）。

## 3. 组件职责

| 组件 | 责任 |
| --- | --- |
| 组件 | 责任 |
| --- | --- |
| `MindDO` | 统一大脑单例（`v13` 迁移）：维护 `self_identity`、`owner_profile`、`people`、分级记忆、`commitments`（通过 `alarm()` 唤醒 `work:commitment:<id>`）、`external_inbox` 与 Tier 2 `action_proposals`，并幂等回填旧版 `owner` 记忆 |
| `BridgeDO` | NapCat 连接、聊天目录、发送规则与投递账本（不运行模型；回执未知保持 `unknown` 不盲目重发） |
| `RegistryDO` | 运行设置、运维设置、统一告警状态机（含恢复通知与确认/关闭）、模型账号、技能、人设与动态 MCP 服务配置（写操作使用 revision CAS） |
| `ThreadDO` | 会话执行引擎（`owner`、`work:*`、`ext:mail:*`、普通 `group:*` / `private:*`），管理输入准入、会话代次、聊天记录、线程记忆、规则与工具状态（`thread.ts` + `thread/runtime.ts` + `mcp/admin.ts`；记忆管理 HTTP 路由在 `admin/memory-routes.ts`） |
| `RequestsDO` | 模型请求明细、用量统计、工具执行追踪、上下文监控、拓扑以及各会话/子任务的只读展示副本 |
| `ScheduleDO` / `EventsDO` | `ScheduleDO` 靠自身 DO alarm 调度定时任务；`EventsDO` 管理外部事件来源（GitHub App / Gmail / Outlook / Joule 邮箱）与投递状态；每 5 分钟 Cron 驱动事件/发送/告警/Cua 轮询及每小时临时文件清理，每日 UTC 19:30 由 Worker `scheduled()` 直接触发各线程维护 |
| `SubagentDO` | 子任务独立执行、心跳与结束 14 天后清理 |
| `SandboxDO` + R2 | 按需编码容器（`workers/sandbox/Dockerfile`，`lite` 规格，空闲 3 分钟停止，uid 1000 降权，主线程 `bash` 最长 120 秒、子任务委派最长 60 秒）、`/scratch` 48 小时压缩备份、`/out` 自动导出与 `r2://` 持久对象 |
| `CloudflareWorkspaceResourcesDO` | 显式 Cloudflare 工作区资源登记与分配 |

## 4. 执行恢复、查询隔离与模型出站

### 4.1 按需 alarm 与 ModelAlarm 出站约束

QQ、网页、定时任务和事件输入先持久化入队，在同一事务里安排按需 alarm；只有 alarm 调用 `ThreadDO` 的 pump 接纳输入、恢复 Pi 任务并启动模型，`SubagentDO` 同理。恢复时不能把结果不确定的写操作当作未执行重放。

主 agent 与子 agent 共用 `ModelAlarm`：在每次 OpenAI/Codex HTTP 请求由 SDK 准备完成后，安排原执行 DO 的新 alarm；**`ThreadDO.alarm()` 与 `SubagentDO.alarm()` 第一行必须同步调用 `this.modelAlarm.dispatch()`，前面绝不能插入存储读取、配置读取或 RPC 的 `await`**，以隔离入站请求上下文对出站请求的影响。Codex 的 SSE 请求在进入 `ModelAlarm` 前还原 pi-ai 生成的 Zstd 请求体为原始 JSON，并移除压缩标记与旧 `Content-Length`，保留完整上下文、图片、认证、响应流与取消信号，不额外重试模型或工具。

`ThreadDO` 将新输入、模型出站、Pi 恢复时间、记忆抽取、投影同步重试、子 agent 截止时间以及运行中子 agent 的 3 分钟静默巡检合并到单个 alarm，选择最早到期项；无待办时删除闹钟。巡检只读取 `SubagentDO.status()` 实时活动快照，对持续 6 分钟未回报的活跃子任务触发进度巡检唤醒（随后 10 分钟冷却），对超过 5 分钟无模型或工具活动的子任务触发停滞提醒，也会修复终态未同步的记录。

### 4.2 读写分离与增量投影

本方案复用既有 DO 类与绑定，不新增 Queue，也不按模型请求创建 DO：

| 入口或数据 | 负责对象 | 行为 |
| --- | --- | --- |
| QQ、网页发言、定时与事件命令 | `ThreadDO` / `SubagentDO` | 持久化输入，由原对象 alarm 执行 |
| 请求明细、用量、工具追踪、拓扑 | `RequestsDO` (`main`) | 有界采集（元数据 30 天 / 20,000 条；正文与内容寻址去重块 7 天 / 128 MiB，触发器增量维护） |
| 会话管理展示 | `RequestsDO` (`view:thread:<线程>`) | 仅查询本地展示副本，绝不回调执行 DO |
| 子 agent 对话展示 | `RequestsDO` (`view:sub:<父线程>:<子任务>`) | 仅查询本地展示副本，结束 14 天后清理 |
| Pi 原生运行时阶段 | `RequestsDO` (`pi-trace:<线程>`) | 仅查询本地记录（主线程 2,048 条、每子任务 256 条、根会话总上限 8,192 条，7 天） |

- 执行对象的 SQLite 触发器将白名单展示表的增删改写入本地变更表（与业务同事务提交），不复制凭据、运行任务表、工具恢复状态或完整请求快照。
- 普通写入合并 150ms 内变化、每批最多 100 行推送；展示对象按源变更序号去重，确认后源端删除对应变更。同步失败保留数据并按指数退避（5 秒 → 15 秒 → 60 秒 → 300 秒）经原 alarm 重试。
- 首次同步完成前返回 `503 view_pending`；展示副本最终一致，权限判断、CAS 冲突、状态修改与主人主线程行为规则读取仍直接以业务 DO 为准。会话工作区只读请求直接访问 `SandboxDO`（不启动容器，不经过展示副本）；子 agent 历史查询经线程展示副本核对派出关系。

## 5. 上下文监控与 CodeMode 执行组

管理台「会话对话」提供按当前 agent（父会话或单个子 agent）隔离的上下文趋势与明细分析，全部读取 `RequestsDO`，不新增独立采集 RPC、Queue、DO 或后台轮询：

- **上下文组成与前后变化**：统计归一化快照文本的字符长度（区分系统提示、工具定义、历史摘要、用户消息、助手消息、工具结果），在正文截断前计算分类总量与逐项大小；按指纹和出现次数比较同一会话、同一 actor、同一用途的相邻请求。
- **压缩过程**：基于引擎真实的 `pi.compaction` 条目（主/子 agent 在 `beforeRequest` / `beforeCompact` 记录轻量范围选择，不存额外正文），不靠 token 下降推断。
- **CodeMode 执行组**：将一次 CodeMode 调用聚合为执行组，折叠显示内部工具名称、次数、耗时与异常数，展开按父调用 ID 显示调用树，脚本源码与参数/结果按需加载。**内部工具结果不重复计入模型上下文**；主、子 agent 共用同一套工具追踪。
- **查询接口**（全部要求管理员 Bearer 或 `HttpOnly` 会话票据）：
  - `GET /admin/context-timeline?thread=...&actor=...`（每页 10 项趋势）
  - `GET /admin/requests/:id?summary=1`（元数据与详情可用性）
  - `GET /admin/requests/:id/context` 与 `GET /admin/requests/:id/context/:part`（组成、相邻差异与按需正文）
  - `GET /admin/agent-traces`、`GET /admin/agent-traces/detail`（定位执行并展开模型与工具调用树）
  - `GET /admin/tools/:id`（单个工具的参数与结果）

## 6. 外部服务与构建边界

- **外部连接**：模型和 Gmail 由 Worker 直接请求；MCP 支持远程 HTTPS 与节点主动注册的反向 WebSocket；CS2 Workshop 与 NapCat 独立运行。原生 coding 工具使用 Cloudflare 容器（`workers/sandbox/Dockerfile`），其他远程环境通过标准 MCP 接入。个人电脑、持久 VM 与 Android 设备见 [Cua 设备接入](DEVICE-MCP.md) 与 [Android ARC 配置](android-arc-setup.md)，临时 WSB 使用 [宿主机 MCP](WINDOWS-MCP.md)。
- **管理台构建**：浏览器逻辑位于 `workers/browser/`（通过 `tsconfig.browser.json` 严格检查，接口响应经 TypeBox schema 校验），静态页面模板与样式位于 `workers/browser/index.html`、`admin.css` 及 Landing 页 `landing.html` / `landing.css`。`node workers/scripts/build-admin.mjs` 使用 esbuild 代码分割生成 `workers/src/admin/app.generated.ts`（导出 `ADMIN_PAGE_HTML`、`ADMIN_ASSETS`、Landing 资源及 Cua `device/join.{sh,ps1}`），生成文件不提交 Git。
- **迁移历史**：`workers/wrangler.jsonc` 的 DO migrations 属于线上 schema 历史，即使旧类已删除也必须完整保留。

相关文档：[云端功能与契约](CLOUD-PARITY.md)、[管理台](ADMIN-CONSOLE.md)、[记忆系统](MEMORY-SYSTEM.md)、[GitHub 事件](GITHUB-EVENTS.md)、[部署与验证](DEPLOY.md)。
