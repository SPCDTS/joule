# Joule 架构与运行设计

应用统一运行在 Cloudflare Workers，入口、依赖和构建配置集中在 `workers/`（入口 `workers/src/index.ts`）。`runner/` 提供 Windows 宿主机上的 WSB 临时环境服务。个人设备与持久 VM 通过自托管 Cua 控制节点共享一个设备目录，可按会话查询设备及其 Driver 工具说明。

## 1. 请求入口与消息执行

公开 Landing 页（`/`、`/landing.<hash>.js`、`/joule.<hash>.png`）与管理台静态分包构建至 `workers/public/`，由 Cloudflare Workers Static Assets（`STATIC_ASSETS`）托管；`workers/src/index.ts` 处理动态入口，包括 `/healthz`、`/onebot` NapCat 反向 WebSocket、`/github/webhook`、`/gmail/pubsub`、`/oauth/client-metadata.json`、`/mcp/oauth/*`、`/mcp/reverse/:id`、`/_internal/layerfs/*`、`/cua/join/*` 桌面设备配对、`/t/u/:token` 与 `/t/d/:token` R2 临时流式直传接口、`/mcp/peer` 外部 Agent 无状态 MCP 入口、`/peer/watch` 与 `/peer/inbox`（含 `/peer/inbox/:id/ack`）可信 Peer 下行信箱与实时监听入口、`/admin/github/*` 回调、管理台与管理 API、私有媒体下载及定时任务入口。公开 `/healthz` 仅证明 Worker 存活，不访问 DO；运行详情位于鉴权的 `/admin/health`，管理数据和写操作必须携带 Bearer `ADMIN_TOKEN` 或经 `POST /admin/session` 签发的 `HttpOnly` 会话票据（配合 `X-Joule-Admin: 1` 同源头校验）。Codex 配对入口先校验票据格式，再按实际流字节读取最多 64 KiB JSON，令牌字段最多 16,384 字符，最终由 Registry 校验并消费票据。

1. 独立 NapCat（可选）经 `/onebot` 连接 `BridgeDO`；Bridge 校验身份、触发条件和作用域，记录消息并路由到 `ThreadDO`。
2. 所有消息渠道、Joule 邮箱外部来信、事件分诊与定时自主工作全部路由至单一 `ThreadDO("owner")` 执行（不同渠道共用 10 个固定静态顶层工具以保障提示词前缀缓存，写操作、发信、定时、生图、外部 Agent 下行与控制面工具集中在 `codemode` 命名空间内调用，在工具钩子与每轮上下文中按来源域隔离能力与视角；回复按原入站目标投递回对应 QQ 私聊、QQ 群聊、网页或邮箱线程，同 QQ 会话的 `sendIM` 正文或图片末尾自动附加会话状态行）。
3. QQ 回复经 Bridge 的发送账本与限速规则投递；管理台网页回复默认留在网页（网页主人在交互回合显式指定 `target` 时可投递到 QQ）；外部邮箱来信回合可通过 `external_action(action="mail_reply")` 原路回信，自主回合触发 Tier 2 动作由 `ActionProposal` 挂起待主人批准。
4. 子任务在 `SubagentDO` 中运行，定时任务与一次性提醒由 `ScheduleDO` 调度，外部事件由 `EventsDO` 处理，全局大脑由 `MindDO` 管理。

## 2. 统一身份、分级自治与信息墙

系统定位为单主人单会话 Personal Agent（`workers/src/identity.ts`）：管理台网页账号 `admin:web` 与可选的 `QQ_OWNER` 统一识别为主人（`isOwnerActor`），全部渠道接入 `ThreadDO("owner")` 并通过 `workers/src/auth/policy.ts`（判别联合类型 `TurnPrincipal`）与两域动态 `toolPolicy`（`workers/src/auth/tool-policy.ts`，经管理台 `GET/PUT /admin/tool-policy` 配置 `background` 与 `external`）在每轮工具钩子判定信任级与执行边界：

- **可信直连（`trust: "trusted", mode: "direct"`）**：覆盖管理台网页与 `QQ_OWNER` 私聊以及由其派生的子任务续跑，拥有完整个人工具、持久目录 `r2://home/`、`MindDO` 读写与管理控制面；主人直连回合可在 `<turn-context>` 的 `<pending-proposals>` 看到待审 `#8位短ID` 提案，并在 IM 中直接批准后同轮执行。
- **可信后台与己方 Agent（`trust: "trusted", mode: "schedule" | "peer"`）**：覆盖 `ScheduleDO` 定时任务、提案审批唤醒与 `/mcp/peer` 的 `trusted` 接入方，受 `toolPolicy.background` 策略控制；支持在 `owner` 会话内运行 `MindDO`、`SandboxDO`、子任务与只读工具，启用 `mcp_tools` 时可直接执行已授权的 MCP 与设备工具；`schedule` 与 `peer` 均可向主人 QQ 私聊通知，跨会话 `readIM` 仅对非委派 `trusted` 回合开放，向第三方群或好友跨会话发消息仅限 `direct` 与 `schedule`（`peer` 禁止）。调用 `workers/src/agency/policy.ts` 定义的 Tier 2 邮件外发时，由 `beforeTool` 自动拦截并生成带 `#8位短ID` 的 `action_proposals` 审批单。
- **沙箱隔离（`trust: "sandboxed"`）与只读（`trust: "readonly"`）**：`sandboxed` 覆盖白名单 QQ 群聊（含主人在群聊内的发言，标记 `speakerIsOwner: true`）、非主人私聊与 `/mcp/peer` 的 `sandboxed` 接入方，受 `toolPolicy.external` 控制并隔离在 `SandboxDO("ext:<scope>")` 与 `MediaRepository("ext:<scope>")`，`mind_recall` 仅返回 `public_self` 与对当前发送者 `shared_with_person` 的条目，封锁主人主工作区、`owner_private` 记忆、跨会话目标及系统控制面；`readonly` 覆盖 Joule 邮箱外部来信（`source: "mail"`）与外部事件分诊（`source: "event"`），维持极简只读边界（`mcpAuthority` 直接返回 `undefined`）。开启 `readIM` 时，群聊触发回合还会将本群自上次触发以来的近期未撤回旁白消息增量冻结进 `<group-context>`，不改写历史前缀也不进入后台记忆抽取。

子任务保存派出时的身份与执行域快照，执行敏感能力时仍检查当前授权、实时 `toolPolicy` 与会话代次（`session_generation`）。

## 3. 组件职责

| 组件 | 责任 |
| --- | --- |
| `MindDO` | 统一大脑单例（`v13` 迁移）：维护 `self_identity`、`owner_profile`、`people`、分级记忆、`external_inbox` 与 Tier 2 `action_proposals` |
| `BridgeDO` | NapCat 连接、聊天目录、发送规则与投递账本，以及按 Peer 独立的 `PeerWatchHub`（`peer-watch:<id>`）休眠 WebSocket 监听（不运行模型；回执未知保持 `unknown` 不盲目重发） |
| `RegistryDO` | 运行设置、运维设置、统一告警状态机（含恢复通知与确认/关闭）、模型账号、技能、动态 MCP 服务配置与 `r2_transfer_tokens` 临时直传令牌（写操作使用 revision CAS） |
| `ThreadDO` | 单一 `owner` 会话执行引擎，承接 Web、QQ 全部私聊/群聊、外部邮箱来信与自主定时回合，管理输入准入、per-chat/per-sender `steer`（仅在 `InboxDoc` 无排队 `followUp` / `write` 时触发，防止 `final` 边界跨发送者合并；`pump()` 仍允许同会话同发送者 QQ 消息越过跨 profile 的外部事件或其他会话屏障进入活跃回合）、`beforeTool` 权限门禁、子任务工作区映射表 `subagent_workspaces` 与工具状态（`thread.ts`、`thread/runtime.ts`、`thread/views.ts`、`thread/subagent.ts`；管理 HTTP 路由在 `admin/routes.ts` 与 `admin/cua-mail-routes.ts`） |
| `RequestsDO` | 集中记录模型请求明细、用量统计、工具执行追踪、回合执行轨迹、分级诊断日志与 `/admin/live` 实时推送中心 |
| `ScheduleDO` / `EventsDO` | `ScheduleDO` 靠自身 DO alarm 调度定时任务；`EventsDO` 管理外部事件来源（GitHub App / Gmail / Outlook / Joule 邮箱）与投递状态；每 5 分钟 Cron 驱动事件/发送/告警/Cua 轮询及每小时临时文件清理，每日 UTC 19:30 由 Worker `scheduled()` 直接触发 `owner` 线程维护（记忆老化与整理、历史保留清理及 `<codemode>` 工具权重夜间结算，默认 3,000 token 预算、衰减 `0.85`、单日上限见 [云端功能与契约](CLOUD-PARITY.md#33-code-mode-输出文件环境)） |
| `SubagentDO` | 子任务独立执行（`owner` 非沙箱隔离子任务本地冻结继承 `<codemode>` 权重快照并在汇报时归并工具计数）、接入 Pi `onWake` 持久唤醒闹钟、心跳与结束 14 天后清理 |
| `SandboxDO` + R2 | 按需编码容器（使用 `workers/sandbox/Dockerfile.layerfs` `basic` 规格，空闲 3 分钟停止，将 LayerFS FUSE 挂载于 `/workspace` 及按子分支隔离的 `/workspaces/m/<hash>` 多挂载点，经 `/_internal/layerfs/*` 与 `LAYERFS_STORE` Service Binding 永久持久化，无 48 小时过期）、`/out` 自动导出与 `r2://` 持久对象 |
| `LayerfsQuotaDO` | 按 `storeKey` 隔离的 LayerFS 配额账本（`v14` 迁移）：维护 `store_state`、`reservations` 与存储请求计数耗时，执行同键串行与原子预留结算，处理列表截断、写入结果未知与定期对账 |
| `CloudflareWorkspaceResourcesDO` | 显式 Cloudflare 工作区资源登记与分配 |

## 4. 执行恢复、查询隔离与模型出站

### 4.1 按需 alarm 与 ModelAlarm 出站约束

QQ、网页、定时任务和事件输入先持久化入队，在同一事务里安排按需 alarm；只有 alarm 调用 `ThreadDO` 的 pump 接纳输入、恢复 Pi 任务并启动模型，`SubagentDO` 同理。恢复时不能把结果不确定的写操作当作未执行重放。

主 agent 与子 agent 共用 `ModelAlarm`：在每次模型 HTTP 请求（Codex、DeepSeek、Gemini）由 SDK 准备完成后，安排原执行 DO 的新 alarm；请求体上限为 18 MiB，字符串与二进制请求体直接传递、流式请求体按上限读取，超限在安排 alarm 前以 `request_too_large` 快速失败。**`ThreadDO.alarm()` 与 `SubagentDO.alarm()` 第一行必须同步调用 `this.modelAlarm.dispatch()`，前面绝不能插入存储读取、配置读取或 RPC 的 `await`**，以隔离入站请求上下文对出站请求的影响。Codex 的 SSE 请求在进入 `ModelAlarm` 前还原 pi-ai 生成的 Zstd 请求体为原始 JSON，并移除压缩标记与旧 `Content-Length`，保留完整上下文、图片、认证、响应流与取消信号，不额外重试模型或工具。对话与切换模型触发的历史压缩在 `capture.ts` 与 `switch-compact.ts` 中收敛摘要提示词（淘汰已解决步骤并将篇幅引导至 5,000 字符内）、在适配时优先路由至已配置的 `backgroundModel`，并在整份输入超过目标压缩模型上下文窗口时保留旧摘要与尾部对话防止超窗。除默认 `20,000` token 保留窗口外，12 MiB 字节阈值会触发历史压缩并按最近约 4 MiB 内容计算保留 token，确保图片占用也能触发压缩；历史前缀和图片在回合间保持追加式。切换模型压缩关闭重试并设置 `60` 秒超时与任务中止兜底，超时后立即完成切换并放行排队消息，不再二次阻塞回退模型。

`ThreadDO` 将新输入、同批子 agent 完成回报的 2.5 秒合并窗口、模型出站、Pi 恢复时间、记忆抽取、子 agent 截止时间以及运行中子 agent 的 3 分钟静默巡检合并到单个 alarm，选择最早到期项；无待办时删除闹钟。同批次仍有活跃兄弟子任务时，首份完成回报最多等待 2.5 秒以便与后续兄弟回报合并为单次父回合唤醒，最后一份完成、超时、取消或普通入站消息到达时立即提前放行，闲置后按同批次、同执行域与同沙箱权限合并接纳。巡检只读取 `SubagentDO.status()` 实时活动快照，对持续 6 分钟未回报的活跃子任务触发进度巡检唤醒（随后 10 分钟冷却），对超过 5 分钟无模型或工具活动的子任务触发停滞提醒，也会修复终态未同步的记录。

父回合结束后，`ThreadDO` 会再次检查尚未接纳的输入。若子任务回报仍在等待后台压缩或模型切换，保留恢复闹钟。运行时转为空闲后，已过合并窗口的回报会立即重新调度。等待 GitHub 授权的事件由事件服务通知重试。

管理台「事件源」的「审计」中，`subagent_wake` 的 `at` 是事件发生的毫秒时间戳。`phase` 区分入队（`enqueue`）、合并窗口放行（`release`）、提前重设闹钟（`rearm`）和批次接纳（`admit`）。`coalesceAt` 是合并截止时间，入队时无需等待则为 `null`。`alarmAt` 是实际设置的闹钟时间，`size` 是本批接纳的回报数。该事件不包含任务或消息内容、昵称和身份标识。

### 4.2 职责分离与遥测写入

本方案复用既有 DO 类与绑定，不新增 Queue，也不按模型请求创建 DO：

| 入口或数据 | 负责对象 | 行为 |
| --- | --- | --- |
| QQ、网页发言、定时与事件命令 | `ThreadDO` / `SubagentDO` | 持久化输入，由原对象 alarm 执行；管理台会话与子任务对话直接读取权威状态 |
| 请求明细、用量、工具轨迹、诊断日志、实时推送 | `RequestsDO` (`main`) | 异步写入 `requests`、`request_details`、`tool_traces`、`ops_logs`、`turn_timings`（元数据 30 天 / 20,000 条，正文与工具详情 7 天 / 128 MiB），并承载 `/admin/live` 实时推送 |

- 模型请求追踪、工具参数摘要与脱敏快照在 DO 执行后通过有界异步上报写入 `RequestsDO`，不保存凭据与原始二进制。
- 管理台视图切换与写操作直接访问权威业务 DO（`ThreadDO`、`SubagentDO`、`MindDO`、`ScheduleDO`、`EventsDO`、`RegistryDO`、`BridgeDO`、`SandboxDO`），不经过中间投影层。

## 5. 请求追踪、执行轨迹与 CodeMode

管理台「用量」与「对话」中的执行轨迹分析统一读取 `RequestsDO`（`workers/src/requests/capture.ts`、`do.ts`），不新增独立采集 Queue、DO 或模型回放层：

- **请求与工具采集**：`capture.ts` 记录脱敏后的请求/响应快照、模型用量、回合耗时与工具调用；`ContextSnapshot.system` 在保留拼接正文的同时记录有序的 `pi-ai` `sections` 字符偏移索引；内部 Code Mode 调用仅计入父工具耗时与子工具轨迹，**内部工具结果不重复膨胀模型上下文**。
- **回合执行轨迹抽屉与详情大页**：在「对话」点击回合上的「轨迹 →」打开「执行轨迹」抽屉，展示该回合关联的模型请求与嵌套工具调用树；点击任意节点直接进入全宽轨迹详情页，并按需拉取 `/admin/requests/:id` 或 `/admin/tools/:id` 查看完整输出、System Prompt、上下文快照与工具参数。轨迹详情页与「用量」快照共用 `workers/browser/modules/trace-format.ts` 渲染与「样式 | 纯文本」切换，支持按 section 分段、拆分 `<turn-context>`、展开 `codemode` 脚本、JSON 着色与工具定义摘要，同时提供「异常」筛选与「↓ OTLP」导出。
- **查询接口**（全部要求管理员 Bearer 或 `HttpOnly` 会话票据）：
  - `GET /admin/usage`、`GET /admin/requests`（按时间、会话、模型、用途与状态汇总用量与请求列表）
  - `GET /admin/requests/:id`（支持 `?summary=1`，读取单次模型请求元数据与脱敏快照）
  - `GET /admin/tools/:id`（读取单个工具调用的参数、状态与结果）
  - `GET /admin/threads/:key/trace?turn=...`（按回合或请求定位调用树与异常明细）

## 6. 外部服务与构建边界

- **外部连接**：模型和 Gmail 由 Worker 直接请求；MCP 支持远程 HTTPS 与节点主动注册的反向 WebSocket；NapCat 独立运行。原生 coding 工具使用 Cloudflare 容器（`workers/sandbox/Dockerfile.layerfs`），其他远程环境通过标准 MCP 接入。个人电脑、持久 VM 与 Android 设备见 [设备与 Android ARC 接入](DEVICE-MCP.md)，临时 WSB 使用 [宿主机 MCP](WINDOWS-MCP.md)。
- **管理台构建**：浏览器逻辑位于 `workers/browser/`（通过 `tsconfig.browser.json` 严格检查，接口响应经运行时类型守卫校验），静态页面模板与内联基础样式位于 `workers/browser/index.html`、`admin.css`，模块化样式位于 `modules.css` 与 `modules/*.css`，Landing 页位于 `site/index.html`、`site/landing.ts`、`site/landing.css` 与 `site/joule.png`。`node workers/scripts/build-admin.mjs` 使用 esbuild 代码分割将静态资源输出至 `workers/public/`（由 `STATIC_ASSETS` 托管），并生成 `workers/src/admin/app.generated.ts`（导出 `ADMIN_PAGE_HTML`、`ADMIN_ENTRY_PATH`、`ADMIN_MODULES_CSS_PATH`、`ADMIN_PRELOAD_PATHS`、`ADMIN_ASSET_PATHS`、`ADMIN_HTML_ETAG`、`JOULE_PNG_PATH`、`LANDING_JS_PATH` 及 Cua `device/join.{sh,ps1}`），生成物不提交 Git。
- **迁移历史**：`workers/wrangler.jsonc` 的 DO migrations 属于线上 schema 历史，即使旧类已删除也必须完整保留。

相关文档：[云端功能与契约](CLOUD-PARITY.md)、[管理台](ADMIN-CONSOLE.md)、[记忆系统](MEMORY-SYSTEM.md)、[GitHub 事件](GITHUB-EVENTS.md)、[部署与验证](DEPLOY.md)。
