# 管理台：空间拓扑总览、网页续聊与运维模块

## 1. 入口与空间拓扑导航

打开 `/admin/` 后，未登录状态在中央像素核心下方显示口令输入表单，使用 `ADMIN_TOKEN` 登录。服务端校验口令后签发 30 天有效期的 `__Host-joule_admin` 会话票据（属性为 `HttpOnly; Secure; SameSite=Strict`），前端不落盘也不留存明文口令。所有管理请求均携带 `X-Joule-Admin: 1` 与同源校验防御 CSRF，遇到 401 时自动退回登录态；脚本调用仍可使用 `Authorization: Bearer`。

登录或恢复会话后，Joule 管理台立即显示会话返回的完整提交哈希。如果会话没有提供完整哈希，管理台采用健康或总览接口最先返回的完整哈希。首屏并行读取健康和总览数据，并申请实时连接票据。通过哈希路由直达模块时，管理台同时加载该模块。其他模块在打开时按需加载。登出或会话失效后，管理台取消未完成的请求，清空会话数据并将版本重置为 `dev`。

登录成功后解锁空间拓扑总览（Hub），界面由中央核心、9 个外围模块节点与顶部悬浮状态栏组成：

- **中央核心与命令栏**：点击中央像素核心打开「对话」（`#v=chat`），点击顶部状态胶囊打开「诊断」（`#v=diag`）。中央命令栏支持直接向 Joule 提问，或输入 `/` 唤起命令面板联想并跳转模块；快捷键 `Ctrl/Cmd + K` 聚焦命令栏，按 `Esc` 退出当前模块并返回总览。
- **9 个外围模块节点**：围绕核心连线分布「IM」、「模型」、「用量」、「提案」、「MCP」、「沙箱」、「定时任务」、「事件源」与「记忆」。支持 `#v=<模块>[/<子标签>]` 哈希路由直达（保留 `#v=qq` 至 `#v=im` 以及 `#v=memory/memory-mind` 至 `#v=memory/mind` 的兼容映射）。
- **顶部 HUD 状态栏**：展示 `/admin/live` 实时连接状态、画布缩放与「归位」控制、完整提交哈希（界面视觉裁剪至前 7 位，悬停显示完整哈希）以及「登出」按钮。本机开发模拟菜单仅在 `localhost` 或 `127.0.0.1` 且探测到 `/__dev/sim` 时展示，线上环境不会发起探测请求。
- **IM 通道状态**：`NAPCAT_TOKEN` 与 `QQ_OWNER` 均为空且无连接时显示「IM 未配置」，已有接入配置且断线时显示「IM 断线」，正常在线时显示「IM 在线」。

11 个模块的具体能力如下：

- **「对话」**（`#v=chat`）：支持查看 `owner` 主会话，并可切换查看子任务历史（含工作区模式、分支、合并与回收状态徽标）及带单行摘要预览的「归档历史」分页。顶部状态栏实时展示「切换模型压缩中」「压缩中」「回复中」「LIVE」或「轮询」，压缩进行期间禁用重复触发按钮并在「记忆 → 会话」同步状态。消息流按回合分组串联同回合的触发输入、步骤进展卡与回复，Joule 回复靠左展示，用户输入与各类入站事件（外部事件批次、来信、子任务汇报、定时任务、已批提案、跨会话来信以及历史「到期承诺」归档卡片）靠右展示，并按来源渲染专属卡片（GitHub 与邮件批次折叠）；附件支持原始字节下载。点击「轨迹 →」在右侧并排展开无遮挡的「执行轨迹」抽屉，点击任意节点直接进入全宽轨迹详情页，并按需拉取 LLM 请求详情（含「样式 | 纯文本」开关、按 `pi-ai` section 分段的 System Prompt、拆分 `<turn-context>` 的上下文快照、模型输出与工具定义）或工具入参与结果（支持 JSON 着色与 Markdown 排版），同时提供「异常」筛选与「↓ OTLP」导出，详见 [架构与运行设计](ARCHITECTURE.md#5-请求追踪执行轨迹与-codemode)。底部多行输入框仅向 `owner` 会话开放，支持 `Enter` 发送与 `Shift + Enter` 换行，并使用稳定 UUID 防重放。清空上下文采用「归档清空」至「确认清空」两段式保护，确认后当前消息流立即切换至新会话代次并展示归档状态与「查看归档历史」入口（产生新消息后顶部保留归档分割条），按 `Esc` 逐层取消清空确认、关闭子任务菜单、收起轨迹大页、关闭抽屉或退出子视图后再返回总览。
- **「模型」**（`#v=model`）：配置默认主对话、子任务委派与后台压缩（`backgroundModel`）三档模型及推理强度（使用 revision CAS 并发保护），已配置的可用轻量 `backgroundModel` 在上下文适配时同时承接对话历史压缩，提供预设组合切换与 `replyGuard` 防漏发开关，并支持 Codex 原生 OAuth 多账号授权、目录刷新与登出。
- **「用量」**（`#v=usage`）：按 `24H`、`7D`、`30D`、会话、模型、用途、状态与「异常」筛选聚合统计，展示 Token 步进波形图、模型占比分布与请求明细列表。在模型下拉框中选择模型或点击模型占比图例，都会按 `provider/model` 同步筛选统计和明细。请求详情会聚合调用工具标签并显示次数，较长列表默认折叠。支持按需拉取脱敏上下文快照（复用 `pi-ai` section 分段与「样式 | 纯文本」开关）、定位对应对话回合与导出 OTLP JSON。
- **「IM」**（`#v=im`）：展示 `BridgeDO (IM)` 信号管线（入站触发策略、白名单门禁与 `NapCat / OneBot` 协议适配器状态）、群聊与私聊策略保存、防刷熔断解除，以及出站投递回执流与「核对」操作。
- **「记忆」**（`#v=memory`）：分「记忆」「大脑」「技能」「会话」四个子标签，涵盖统一长期记忆按 5 领域、可见性与状态的检索筛选、增删改（支持指定归属主体 `subject`、生效/截止有效期与绑定关联联系人）、遗忘恢复与手动整理（自动归档到期条目；编辑或恢复与同范围有效记忆重复时返回 `409`）、`MindDO` 自我认知与主人画像（含投影字数预算提示）和联系人图谱（支持新增、编辑、解绑通道标识、合并档案与删除）、技能 `SKILL.md` 编辑启停与加密登录态清理，以及三级信息墙可见性分布与主会话子任务概览（详见 [记忆系统](MEMORY-SYSTEM.md)）。
- **「事件源」**（`#v=events`）：分「来源」「Joule 邮箱」「审计」三个子标签，涵盖 Gmail 与 Outlook OAuth 绑定和轮询参数配置（含静默时段与过滤规则）、GitHub App 授权连接与能力刷新和仓库事件配置、Joule 自有邮箱收发与 `.eml` 下载，以及线程审计事件时间轴。
- **「定时任务」**（`#v=cron`）：支持一次性公历（`at`）、RRULE 周期规则与农历定时规则（`lunar`：`yearly` 每年、`monthly` 每月、`once` 一次性，按 GB/T 33661-2017 北京时间换算，支持「跳过闰月」「包含闰月」「仅闰月」策略与实时校验预览），提供暂停、恢复、立即触发、编辑与已完成任务「复用新建」。
- **「沙箱」**（`#v=sandbox`）：支持 `?sandboxId=` 同步切换 `owner` 主工作区与隔离沙箱池（新建 `/scratch` 或 `layerfs` 池，回收未占用池；存在运行中子任务或未回收子分支/快照的池禁止删除或降级切换模式），可在 `/scratch` 暂存与 `r2:// LayerFS` 持久化模式间切换，展示当前容器规格、生命周期阶段、资源与进程遥测、LayerFS 活跃子分支挂载点与 `/scratch` / `LayerFS` 双模式冷热分段遥测（冷启动比例、首条工具 P50/P95、CLI 步骤拆分、预热命中及额外容器秒数），支持停止容器、清空 `/scratch`、在 LayerFS 模式下执行「GC」存储回收，或对非借用 `layerfs` 工作区执行「重置 LayerFS 存储」（经二次确认后清空提交历史并切换到全新存储对象，保留 `r2://` 持久文件），并提供目录树浏览、文本在线编辑保存、图片或二进制预览、上传、重命名、下载与删除。
- **「MCP」**（`#v=mcp`）：分「MCP」「设备」「Cloudflare」「外部 Agent」四个子标签，涵盖动态 MCP 服务增删改、凭据配置、工具白名单与 OAuth 登录或登出、Cua 桥接首次启用、配对码签发与桌面或 Android ARC 设备管理（含 ARC OAuth 与连通探测）、Cloudflare 账户 OAuth 授权与资源变更审批，以及 `/mcp/peer` 外部 Agent 令牌管理（展示每个 Peer 的「在线值班」状态与待签收消息数，可搭配仓库内 `skills/joule-peer/` 与 `mcp_tools` 下的 `peer_list` / `peer_send` 完成主动下行投递）。
- **「提案」**（`#v=proposals`）：分「待审」「收件箱」两个子标签，用于审核并批准或拒绝 Tier 2 高风险 `ActionProposal`，以及确认已读或忽略外部通道转交的收件箱条目；空间总览节点与模块标题徽标同步汇总待审提案数与未读收件箱数。
- **「诊断」**（`#v=diag`）：分「健康」「权限」「告警」「配额」四个子标签，涵盖系统组件健康探测与结构化诊断日志筛选、「后台自主能力」「外部通道能力」双卡片工具策略 CAS 配置（`GET/PUT /admin/tool-policy` 的 `background` 与 `external`，旧 `autonomous` 键自动兼容迁移，主人直连能力默认全放行且不再单独占列）、系统告警确认与关闭，以及发送限流、数据保留期与沙箱生命周期或实验对照开关（活动保温、定向预启动、单次内联提交与 `scratch` 容器规格）运维设置。

聊天、大脑与管理配置模块直接向对应权威 DO 查询与提交修改；用量、请求与工具轨迹和诊断日志从 `RequestsDO` 集中读取。

## 2. 管理 HTTP 接口

所有数据与写接口均要求 `Authorization: Bearer <ADMIN_TOKEN>` 或经 `POST /admin/session` 签发的 `__Host-joule_admin` `HttpOnly` 会话票据 + `X-Joule-Admin: 1` 同源头（静态壳 `/admin/`、`/admin/app.<hash>.js`、`/admin/modules.<hash>.css`、`/admin/chunks/*`、下载助手与公开回调页除外；会话查询与退出走 `GET/DELETE /admin/session`）：

| 分组 | 接口 | 用途 |
| --- | --- | --- |
| 管理台会话 | `POST /admin/session`、`GET /admin/session`、`DELETE /admin/session` | POST 登录和 GET 验证成功时返回 `ok: true`、`session` 和 `commit`。其中 `commit` 为服务端配置的 `JOULE_COMMIT`，部署时为完整的 40 位提交哈希。401 响应不含版本信息。DELETE 清除会话票据。 |
| 总览与健康 | `GET /admin/health`、`GET /admin/overview`、`GET /admin/logs`、`POST /admin/live/ticket`、`GET /admin/live` | 组件健康（3 秒超时降级，含 `requests`、`r2`、MCP、沙箱遥测及工作区排队与分段耗时摘要、未确认或未关闭告警计数）、全局总览、分级诊断日志（支持按 `subsystem`/`code`/`fingerprint` 筛选）及实时推送 WebSocket |
| 用量与追踪 | `GET /admin/usage`、`GET /admin/requests`、`GET /admin/requests/:id`、`GET /admin/tools/:id` | 用量汇总、请求分页、单次模型请求详情与工具执行详情 |
| 会话与续聊 | `GET/POST /admin/threads/:key/chat`、`GET /admin/threads/:key/history`、`GET /admin/threads/:key/progress`、`GET /admin/threads/:key/trace`、`POST /admin/threads/:key/{stop,compact,reset}`、`GET /admin/threads/:key/subagents`、`GET /admin/subagents/:id/history`、`POST /admin/subagents/:id/cancel` | 网页续聊（202 入队）与实时压缩态（`compacting`、`switchCompacting`）、历史分页、聊天步骤进度、回合执行轨迹与子任务控制（取消子任务返回 `cancellation` 分阶段确认结论与副作用提示） |
| 模型与设置 | `GET/PUT /admin/settings`、`GET/PUT /admin/model`、`GET /admin/model/oauth/codex/helper.mjs`、`POST /admin/model/oauth/codex/{start,select,catalog,logout}`、`POST /admin/model/oauth/codex/bridge/{begin,complete}`、`POST /admin/send-rules/release` | 运行设置 CAS、主模型 / 子任务默认模型 / 后台模型（`backgroundModel`）选择、Codex 多账号管理、本机辅助脚本与解封发送规则 |
| 大脑与记忆 | `GET /admin/mind/overview`、`PUT /admin/mind/{self,owner}`、`GET/POST /admin/mind/people`、`DELETE /admin/mind/people/:id`、`DELETE /admin/mind/people/:id/identities`、`POST /admin/mind/people/merge`、`GET/POST /admin/mind/memories`、`PUT/DELETE /admin/mind/memories/:id`、`POST /admin/mind/memories/:id/restore`、`POST /admin/mind/consolidate`、`GET /admin/mind/inbox`、`POST /admin/mind/inbox/:id/{ack,dismiss}`、`GET /admin/proposals`、`POST /admin/proposals/:id/{approve,reject}` | `MindDO` 自我认知、主人画像、精确域与可见性分布聚合、联系人增改删与标识解绑和档案合并、统一记忆增删改查（支持按 `domain`、`subject`、`visibility`、`status`、`q` 筛选，支持归属主体与 `validFrom`/`validUntil` 有效期）与整理（到期归档、精确去重、语义合并替代与脱离旧画像重算；重复编辑或恢复返回 `409`）、外部收件箱分诊与 Tier 2 提案审批 |
| 技能与运维 | `GET/PUT/DELETE /admin/skills[/:name]`、`POST /admin/skills/:name/{enable,disable}`、`GET /admin/skill-runtime`、`POST /admin/skill-runtime/:name/state/clear`、`GET/PUT /admin/ops-settings`、`GET/PUT /admin/tool-policy`、`GET /admin/alerts`、`POST /admin/alerts/:id/{ack,resolve}`、`GET /admin/deliveries`、`POST /admin/deliveries/:id/reconcile` | 技能编辑启停与加密登录态清理、运维设置、执行域与工具策略 CAS、告警确认或关闭与发送账本核对 |
| 定时与事件 | `GET/POST /admin/schedules`、`PUT /admin/schedules/:id`、`POST /admin/schedules/:id/{pause,resume,delete,run-now}`、`GET /admin/events`、`GET /admin/event-sources`、`POST /admin/event-sources/:source/{pause,resume}`、`PUT /admin/event-sources/:source/settings`、`POST /admin/github/capabilities/refresh`、`POST /admin/github/connect/{start,complete,sync,disconnect}`、`GET /admin/github/receipts/:id`、`PUT /admin/github/config` | 定时任务增改控（公历、RRULE 与农历）、线程审计事件与 GitHub / Gmail / Outlook / Joule 邮箱事件来源管理 |
| MCP 与设备 | `GET /admin/mcp/servers`、`POST /admin/mcp/manage`、`PUT /admin/mcp/servers/:id/credentials`、`POST /admin/mcp/:server/{login-link,logout,refresh}`、`GET/POST /admin/agent-peers`、`PATCH/DELETE /admin/agent-peers/:id` | 动态 MCP 服务配置与已探测工具名摘要（`discovered` 仅返回 `{ name }`，省略工具描述与参数 Schema）、凭据更新、OAuth 登录登出、目录刷新与 `/mcp/peer` 外部 Agent 令牌管理 |
| Cua 设备目录 | `GET /admin/cua/devices`、`POST /admin/cua/pair`、`PUT /admin/cua/setup`、`PUT /admin/cua/name`、`PUT /admin/cua/android/devices`、`DELETE/POST /admin/cua/android/devices/:space[/test\|oauth/start]` | 查看桥接状态、配对码签发、首次启用、设备改名与桌面/Android ARC 设备管理（仅主人线程使用） |
| Cloudflare 账户管理 | `GET /admin/cloudflare`、`POST /admin/cloudflare/{start,complete}`、`GET /admin/cloudflare/changes`、`POST /admin/cloudflare/changes/:id/{approve,reject}`、`GET /admin/devices/cloudflare/callback` | 查看账户授权、OAuth 回调完成及审核模型提交的资源变更 |
| 工作区与媒体 | `GET/POST /admin/threads/:thread/workspace/resources`、`DELETE /admin/threads/:thread/workspace/resources/:id`、`GET /admin/threads/:thread/workspace[?stats=1]`、`PUT /admin/threads/:thread/workspace/storage`、`GET/PUT/DELETE /admin/threads/:thread/workspace/file?key=...`、`POST /admin/threads/:thread/workspace/{reset-runtime,clear-scratch,gc,reset-layerfs}`、`POST/GET /media/assets/:scope[/:id]` | 隔离沙箱池与活跃分支占用列举/创建/回收、`/scratch` 与 `layerfs` 存储模式切换、活跃 LayerFS 子分支挂载点列表、容器运行规格与资源遥测（含按需 `?stats=1` 查询 daemon 槽位与 overlay 占用）、工作区排队与全阶段分段耗时（`queueMs` / `setupMs` / `executeMs` / `commitMs`）摘要、`/scratch` 与 LayerFS 提交状态及冷热分段计时诊断、工作区生命周期指标与阶段查询、LayerFS 存储回收、非借用工作区重置 LayerFS 并轮转 `storeKey`（保留 `r2://` 持久文件）、`/scratch` 备份查看与清空、`r2://` 持久对象分组查看/在线预览（`inline=1`）/上传编辑/下载/删除、容器停止与私有媒体 |
| Outlook 与 Joule 邮箱 | `POST /admin/outlook/{start,complete}`、`GET/POST /admin/mailboxes`、`GET /admin/mail/messages[/:id[/raw]]`、`POST /admin/mail/send` | 微软 Outlook 授权绑定，以及 Joule 自有邮箱地址创建、收发历史、`.eml` 下载与发信 |

### LayerFS 提交状态与分段计时

在 LayerFS 模式下，`GET /admin/threads/:thread/workspace` 返回 `layerfs.lastColdStart`、`layerfs.warm` 以及当前 `storeEpoch`（借用子沙箱改为返回 `borrowed: true`），在 `scratch` 模式下同步返回 `scratch.lastColdStart` 与 `scratch.warm`，并统一返回 `instance`（当前运行规格、目标规格、`inlineCommit` 开关及是否需要冷重启生效）与 `resources`（容器 cgroup 与进程资源摘要）；管理台「沙箱」模块同步展示五态提交统计、最近冷启动详情、热调用聚合与容器资源指标。冷启动和热调用摘要持久化在对应 `SandboxDO` 的有界 SQLite 记录中，容器空闲重启后仍保留，切换存储模式、重置 LayerFS 存储或回收工作区后清空。若环境设置了 `SANDBOX_COLD_TIMING=0`，则关闭冷启动和热调用详情、助手步骤采样与资源快照采集。工作区排队和挂载锁等基础计时仍保留。所有计时、Trace 与资源字段均仅解析并保存数值指标，不记录原始 Trace 行、命令、文件路径、命令输出、地址或凭据。

- **五态提交语义（`commitStatus`）**：`committed` 表示产生实际新提交；`unchanged` 表示工作区无变更且未生成新提交；`skipped` 表示本次操作未调用持久化提交或检查，例如 `read`、超限或中止的 `exec` 以及向 `/out` 写入；`failed` 表示提交阶段明确失败；`unknown` 表示旧版 CLI 缺少 `unchanged` 与 `outcome` 判据、字段互相冲突或提交跨越容器边界超时。向后兼容字段 `committed` 仅在 `commitStatus === "committed"` 时为 `true`。
- **冷启动详情（`layerfs.lastColdStart` / `scratch.lastColdStart`）**：保留最近一次触发容器启动或挂载的工作区操作，热调用及幂等重放不会覆盖读数。`totalMs` 从操作入队计至工作区操作结束，`phases` 按阶段记录 `reset`、`credentials`、`mount`、`execute` 与 `commit`（`scratch` 模式在 `mount` 阶段计入备份恢复耗时）。`helper` 记录容器拉起与挂载助手分段耗时；若测试镜像附带 `/run/joule-layerfs-timing` 探针还会记录子步 `spans`，默认发布版中挂载步骤 `spans` 为空数组且提交 `spans` 省略。`executeDetail` 与 `commitDetail` 进一步拆分 `containerMs`、`execRequestMs`、`ipcMs`、容器内助手启动 `startupMs`、助手处理 `helperMs`、CLI 调用 `cliMs`、命令或文件系统耗时 `commandMs` / `resolveMs` / `ioMs`、可选 `daemonMs`，以及基于容器内 `LAYERFS_TRACE_STEP=1` 临时文件提取的纯数值 `cliSteps`（`dispatchMs`、`byNameMs`、`recordsMs`、`hostArgsMs`、`storeOpenMs`、`commitRpcMs`、`closeStoresMs`、`closeSessionsMs`，读取后立即删除临时文件）。其中 `--host` 宿主挂载路径输出 `dispatchMs`、`byNameMs`、`closeStoresMs` 与 `closeSessionsMs`，`recordsMs`、`hostArgsMs` 与 `storeOpenMs` 仅出现在经 worker 路由的路径；`commitRpcMs` 为 CLI 总耗时扣除上述已识别步骤后的剩余差值，涵盖 daemon 通信、daemon 执行及未打点启动开销，并非 daemon 内部直接计时。`bash` 在单次 `container.exec` 内联完成提交检查时，容器调用、IPC 与 `startupMs` 记在 `executeDetail`，`commitDetail` 仅记录提交阶段 `helperMs`、`cliMs`、`cliSteps`、`traceReadMs`、`resources` 与可选 `daemonMs`；在「诊断 → 配额」关闭「Bash 单次内联提交（exec+commit）」或设置 `SANDBOX_INLINE_COMMIT=0` 时，回退为独立 `exec` 与 `layerfsCommit` 双调用。某阶段失败时标记 `failedAt`，挂载准备拒绝时保留白名单校验后的 `setupFailure`，提交失败或结果未知时保留白名单校验后的 `commitFailure`（含阶段、错误分类、可选 CLI 公开状态码与提交段、`oomKilled`、`quotaRejected`、退出码或信号）。
- **「最近冷启动失败」**。`layerfs.lastColdStartFailure` 和 `scratch.lastColdStartFailure` 分别保留当前存储模式下最近一次失败的冷启动记录，包括提交失败或结果未知的情况。后续冷启动成功只更新 `lastColdStart`，不会覆盖这条失败记录。管理台「沙箱」仅在「最近冷启动」未展示同一条记录时单独显示「最近冷启动失败」。分支准备失败时，`setupFailure.subStep` 标明失败的子步骤，管理台同时展示可用的 CLI 错误码。切换存储模式、执行「重置 LayerFS 存储」或回收工作区会清空两条记录。
- **热调用有界聚合（`layerfs.warm` / `scratch.warm`）**：按操作分组（`read` / `exec` / `mutate`）与提交状态分组统计总调用次数 `totalOps`、`coldStarts`、`commitCounts`、`coldCommitCounts` 与提交路径分布 `commitModes`（`inline` / `separate` / `skipped`）。每个分组各自维护最多 128 条最近样本的有界滑动窗口，并据此输出总耗时、执行耗时、提交耗时、分段明细（含 `cliSteps` 各阶段、`cgroupMemKb` 与 `daemonRssKb`）与采样开销 `samplingOverheadMs` 的 `p50`、`p95`、`min`、`max` 与全量累计均值 `avg`，同时保留最近一次热样本 `lastSample` 与最近资源快照 `lastResources`。
- **容器资源与实验对照**：在采样开启时，容器内助手随 `exec` 与 `layerfsCommit` 补充当前与峰值 `cgroup` 内存、内存上限、CPU 与限流计数、进程数、助手进程 CPU/RSS，以及按数字 PID 与 `layerfs-daemon` 进程名只读 LayerFS home 下 `sandbox/host/daemon/<store>/record.json` 与 `/proc/<pid>/{status,stat}` 得到的 RSS、HWM、线程数与 CPU（根级存在 `layerfs.json` 时 home 为 `<layerfsRoot>`，否则为 `<layerfsRoot>/home`）；对运行中的 LayerFS 容器调用 `GET /admin/threads/:thread/workspace?stats=1` 时额外按需采集 `layerfs sandbox get host --with stats --json` 的数值槽位与 overlay 占用摘要。管理员可在「诊断 → 配额」或环境变量中切换 `inlineCommit`（立即刷新 `owner` 与隔离沙箱策略缓存，默认开启）与 `scratchInstance`（`lite` 256 MiB 默认，可切 `basic` 1 GiB 用于同规格实验对照；`scratchInstance` 仅在下一次容器冷启动时生效，切换前需先停止或重置当前容器或新建工作区）。
- **工作区排队与全阶段分段耗时（`timing`）**：`WorkspaceSummary.timing` 与 `SandboxDO.telemetry()` 覆盖 `scratch` 与 `layerfs` 双模式，按操作类型拆分排队等待 `queueMs`、挂载或恢复 `setupMs`、执行 `executeMs` 与提交持久化 `commitMs` 均值，并统计并发排队次数 `contendedOps` 与峰值排队耗时 `maxQueueMs`。若入队时前方没有操作，异步调度时间只计入总耗时。单次入队排队达到阈值（默认 1,000 ms）时记录脱敏后的 `workspace_queue_wait` 诊断告警。
- **挂载锁**。默认工作区的 `timing` 和各子挂载的 `subMountTimings[mountKey]` 分别返回最近操作 `lastRun` 和最近挂载 `lastMount`。挂载时记录入队前方操作数 `mountLockQueuedAhead`、等锁 `mountLockWaitMs`、持锁 `mountLockHoldMs` 及助手返回的 `helperMs` 和 `steps`。前方有操作即计一次竞争，空队列等待固定为零。挂载计入 `setupMs`，助手时间包含在持锁期间。管理台「沙箱」的「最近冷启动」展示等锁和持锁时间，助手总耗时和步骤沿用 `layerfs.lastColdStart.helper.ms` 和 `helper.steps`。挂载失败时仍记录锁耗时。
- **挂载统计**。工作区汇总及 `byOp` 按实际持锁次数 `mountLockCount` 统计 `mountLockContendedCount`、`maxMountLockWaitMs`、`avgMountLockWaitMs` 和 `avgMountLockHoldMs`。`avgHelperMs` 按 `helperCount` 求均值，`avgStepMs` 按各步骤的实测样本求均值。热调用不会稀释这些读数。`timing.containerMountLock` 在容器范围按 `mount`、`remount`、`unmount` 汇总。以上内存统计随沙箱对象驱逐而清空。
- **回收诊断**。非外部来源的主人会话可用 `subagent(action="merge", ids=[...])` 或 `subagent(action="reclaim", ids=[...])` 顺序处理 1 至 16 个不同子任务。单项仍用 `id`。两者互斥，其他动作不接受 `ids`。非法参数整批拒绝。批量合并遇首个失败、`conflict` 或 `parent_dirty` 即停止，`details` 提供 `total`、`succeeded`、`failed`、`notRun`、整批 `totalMs` 与有序 `items`。批量回收执行中任一项失败时工具标记 `isError=true`，继续处理后续项。`details` 提供 `total`、`succeeded`、`failed`、整批 `totalMs` 与有序 `items`。单项回收详情和每个回收 `items` 元素均含 `id`、`ok`、`status`、`text`、`error` 和 `timing`。已回收或无需回收的项计入成功。
- **回收分段**。工具文本、详情和逐项审计事件 `subagent_reclaim` 记录毫秒数。`preflightMs` 包括读取、运行状态与引用检查和设置围栏。`verifyMs` 包括挂载状态、合并历史或基线核验。`detachMs` 包括隔离分支停机或共享挂载卸载。`removeBranchMs` 包括处理遗留占用、移除分支和核对移除凭据。`cleanupResourceMs` 包括清空隔离资源及删除登记。单项 `totalMs` 从回收开始计至写入审计前。整批耗时包含逐项审计，不含模型轮次间隔。回收已停止的隔离容器时，`subagent_reclaim` 审计额外记录 `containerLifecycle`（`totalContainerSeconds`、`extraContainerSeconds`、`coldStartCount`），且 `SandboxDO.purge()` 保留该容器内的生命周期账本。
- **父工作区历史队列等待**。`historyQueueWaitMs` 累计合并历史核验、基线核验和移除分支时在父工作区串行队列中的等待时间。入队时前方没有操作，等待记零。`verifyMs` 和 `removeBranchMs` 分别扣除本阶段的排队时间。共享挂载的卸载时间再从 `removeBranchMs` 转入 `detachMs`。各阶段最多扣除本阶段实测耗时。若请求异常退出或未返回相应读数，未拆分的时间保留在原阶段。各阶段耗时与 `historyQueueWaitMs` 之和等于单项 `totalMs`。
- **LayerFS 读取量**。`GET /admin/threads/:thread/workspace` 的 `layerfs.metrics` 按 Store 返回整对象 GET 的请求数 `getRequests` 和字节数 `getBytes`，以及 Range GET 的请求数 `rangeGetRequests` 和响应范围字节数 `rangeGetBytes`。多个沙箱返回相同的 `storeKey` 时，只统计一份。
- **容器运行时长**。工作区的 `lifecycle.totalContainerSeconds` 包含历次已结算和当前仍在运行的容器秒数。`lifecycle.extraContainerSeconds` 只统计其中的保温和预启动增量，汇总时无需再加到总时长上。
- **生命周期状态与空闲停机结算**：`GET /admin/health`、`GET /admin/threads/:thread/workspace` 与管理台状态轮询只读观测容器生命周期，不会续延容器空闲窗口或阻碍 `SandboxDO` alarm 按 `idleExpiresAt` 准时卸载并停止容器。容器到达空闲期限停机或查询发现逾期且无在途操作时，即时回收并结算 `prewarmWasted` 与额外容器秒数；同一回合访问多个工作区时，每个工作区独立统计一次 `firstOp`。

### 在 staging 验证挂载失败

在满足测试环境来源校验且 `SANDBOX_COLD_TIMING=1` 时，管理员可用 `POST /admin/threads/owner/workspace/resources?layerfsProbe=invalid-branch` 新建隔离测试工作区，请求体为 `{"storage":"layerfs","label":"mount-test"}`。其他环境、线程、存储类型或未知探针值返回 400。此选项不适用于已有工作区，探针在工作区内存中保留 2 分钟且仅对首次挂载生效一次。

## 3. 代码结构与构建

| 模块 | 职责 |
| --- | --- |
| `workers/browser/index.html`、`admin.css`、`modules.css`、`modules/*.css` | 空间管理台静态页面壳与样式（`admin.css` 由 esbuild 压缩并内联生成 `ADMIN_PAGE_HTML`，`modules.css` 与 `modules/*.css` 打包至 `workers/public/admin/modules.<hash>.css`，由 `STATIC_ASSETS` 托管并受 `style-src 'self'` 放行） |
| `workers/browser/{main,d7-app,d7-state,d7-sync,d7-modules,d7-pixel,api,ops-format,types}.ts` 与 `workers/browser/modules/*.ts` | 空间画布引擎、全局状态、后台同步控制器、11 个功能模块、响应契约校验与农历/RRULE 格式化（经 `tsconfig.browser.json` 严格检查，由 `workers/scripts/build-admin.mjs` 代码分割打包至 `workers/public/`，`workers/src/admin/app.generated.ts` 仅保存 `ADMIN_PAGE_HTML` 与带哈希路径及预加载常量） |
| `workers/src/admin/routes.ts`、`cua-mail-routes.ts` 及子路由 | 统一 Bearer / `HttpOnly` 会话票据鉴权、参数校验与 DO RPC 转发 |
| `workers/src/requests/` | `capture.ts`（模型请求、脱敏快照与工具执行追踪采集）、`do.ts`（SQLite 索引、聚合、回合轨迹与保留清理）、`live-hub.ts`（`/admin/live` 实时推送中心）、`types.ts`（数据结构定义） |

## 4. 统计口径、保留与轮询边界

- **Token 与性能口径**：输入 token = `input + cacheRead + cacheWrite`；输出已含 reasoning 不重复叠加（同时单独汇总 `reasoningTokens` 与估算 `costUsd`）。估算费用仅累加有单价的请求；全部未定价时显示「—」并注明「未定价」，部分计价时标明「仅已定价 X/Y」。请求采集记录首字延迟 `ttftMs` 与 DO alarm 调度等待 `alarmWaitMs`，回合落定记录端到端耗时 `TurnTiming`（排队等待、投递延迟与总耗时）。缓存命中率仅对已上报 `cacheRead` 的请求按输入加权；未上报显示「—」。字符数仅反映归一化快照文本，不伪造逐段 token。
- **保留期与诊断日志**：请求元数据与回合耗时保留 30 天或最多 20,000 条，已结束子任务保留 14 天。分级诊断日志 `ops_logs` 分别保留最近 1,500 条 `error` 与 500 条 `warn`（最长 30 天），保证必含错误分类码、子系统与安全代码位置或指纹，并对同类错误 60 秒 5 次后聚合抑制，不保存自由异常正文。独立 Tail Consumer Worker `workers/tail-consumer/`（`cs-agent-tail`）通过 `tail_consumers` 绑定将平台级调用终态写入 `ops_logs`。
- **请求快照配额与脱敏**：请求详情（`request_details`）与工具正文（`tool_traces`）共用 7 天或 128 MiB 预算。单次输入采用独立配额：`system ≤ 256,000` 字、`tools ≤ 32,000` 字、`messages ≤ 64,000` 字；输出上限 24,000 字，工具参数与结果各上限 12,000 字。正文中命中凭据模式按原地局部脱敏保留上下文，短元字段整值遮蔽；图片二进制、隐藏推理与认证选项不进入快照。
- **Agent 自观测（仅主人权限）**：仅在 `owner` 命名空间注入 Code Mode `runtime-ops` 命名空间（`tools.ops_health`、`tools.ops_usage`、`tools.ops_requests`、`tools.ops_inspect`、`tools.ops_logs` 及沙箱资源工具）。SQL 层默认过滤当前回合自身请求以避免递归干扰；单次输出限 48 KB，跨会话记录强制仅返回摘要。
- **模型自管理（仅主人权限）**：在主人会话确证 `owner` 的非 `subagent` 交互消息回合中，主 agent 可通过 `codemode`（`model` 命名空间下的 `tools.model_manage`）查询可用模型目录（含推理能力标记）、切换自身模型（`target='self'`）、子任务默认模型（`target='subagent'` / `'both'` / `inheritSelf=true` / `subagentId`）、后台轻量模型（`target='background'`）或开关 `replyGuard`。主线程也可在 `subagent` 的 `spawn` / `message` / `set_model` 中按实例指定或切换子任务模型；子 agent 自身、子任务汇报回合、群聊、非主人成员与自动事件或定时回合一律禁止或隔离，变更记入 `model_change` 审计事件。
- **拓扑简介**：父 agent 在 `spawn` 填写 `summary`（建议 15 到 30 字）；子 agent 在工具调用前写首行 `【进度】...`，最终回答以 `【结果】...` 开头（向父线程汇报时自动剥离前缀），展示限 60 字并脱敏。
- **实时推送与按需轮询**：页面可见时通过 `/admin/live` WebSocket 接收实时推送（80ms 主题防抖合并刷新），并在页面可见且已登录时每 60 秒轮询一次 `/admin/health`；WS 断线时按指数退避重连，同时启用 2.5～10 秒回退轮询刷新总览、健康与当前打开模块；页面隐藏或登出后立即停止上述轮询与重连定时器。
- **网页通道隔离**：网页输入仅开放 `owner` 会话（写入 `inbound`，`reply_channel = "web"`、`user_id = "owner"`），不进入 IM `messages`、`outbox`；自动记忆抽取按消息域分轨执行，仅 `owner` 直连消息（网页与主人 IM 私聊）可写入 `owner_private`，非主人 IM 会话仅在满足最小长度、高置信度与原文 `quote` 核验后保守沉淀为发送者绑定的 `shared_with_person`（`external_unverified`），群聊内主人消息与外部来信不进入抽取；同一子任务不允许跨回复入口追加指令。
- **视觉规范**：系统中文无衬线字体、`tabular-nums` 等宽数字、动态内容使用 `escapeHtml` 或 `textContent` 转义；桌面端空间画布支持缩放平移，窄屏（820px 及以下）切换响应式全宽模块舞台，保持零横向溢出。

## 外部会话隔离与提案审批模型

Joule 采用单主人单会话架构，所有渠道共享 `owner` 会话的静态工具表与只增不减消息前缀以稳定命中提示词缓存；同时在**工具调用鉴权层（`TurnPrincipal`）**、**双范围动态 `toolPolicy`（`background` / `external`）**与**消息出口**隔离三类信任级（`trusted`、`sandboxed`、`readonly`）。管理员可在「诊断 → 权限」的两张卡片中分别开关后台自主与外部通道能力（标记 `Tier 2 IM 审批` 的能力在后台触发时自动挂起生成 `#8位短ID` 提案，主人可在 IM 或管理台批准）。白名单 IM 外部回合与 `sandboxed` Peer 的文件、子任务与生成媒体默认运行于独立的 `ext:<scope>` 沙箱与 `MediaRepository` 中，`mind_recall` 在外部仅返回 `public_self` 与对当前发送者可见的 `shared_with_person` 条目，跨会话目标、主工作区与控制面工具仍被硬拦截；外部邮件与只读事件分诊保持极简只读边界；后台自主回合触发 Tier 2 高风险外发操作时，通过「提案」模块或在 IM 对话中直接用 `#8位短ID` 批准或拒绝。

## 回合执行轨迹

在「对话」模块点击任意回合的「轨迹 →」，会请求 `GET /admin/threads/:key/trace?turn=...` 并在桌面端并排打开右侧「执行轨迹」抽屉（窄屏下转为纵向叠放，不遮挡消息流与底部输入区），展示该回合在 `RequestsDO` 保留期内的完整调用树与时间轴，涵盖模型请求、嵌套工具调用、子任务执行及其汇报或超时巡检后续交付回合的耗时、状态与 Span 详情。

抽屉支持「异常」筛选与「↓ OTLP」导出，点击调用树中的任意节点可直接进入全宽轨迹详情页，通过右上角「样式 | 纯文本」开关切换结构化视图与原文，按需加载查看按 `pi-ai` section 分段的 System Prompt、拆分 `<turn-context>` 的上下文快照、模型输出与工具参数或结果（亦可在「用量」模块的上下文快照中复用）。导出的 OTLP 数据包含该回合的调用树与耗时扩展字段。[OTLP 规范](https://opentelemetry.io/docs/specs/otlp/)

## 用自己的 Outlook 地址发信

完成[微软应用配置](DEPLOY.md#连接主人的-outlook-邮箱)后，在「事件源 → 来源 → Outlook」点击「连接 Outlook」。返回后核对卡片上的发件地址。你可以在主人私聊或管理台主人会话中说“用我的 Outlook 给 alice@example.com 写信，主题是会议，正文是周五可以”，也可以在收到来信提醒后说“用 Outlook 回复刚才那封，告诉她周五可以”。回复沿用原件的回复地址，邮件可在 Outlook 的「已发送邮件」中核对。

## Joule 邮箱

域名接入后，在「事件源 → Joule 邮箱」填写前缀并点击「+」创建邮箱。例如在 `mail.example.com` 下创建 `joule` 后，可把 `joule@mail.example.com` 交给联系人。同名地址已有其他邮件路由时，管理台会提示换名。[域名与令牌配置](DEPLOY.md#启用-joule-邮箱)

在「事件源 → Joule 邮箱」切换地址即可查看收发历史、点击「写信」或点击「回复」回信。点击一封邮件可读正文、查看附件名称并点击「↓ .eml」下载含附件的完整邮件。单封来信支持到 25 MiB，4 MiB 以内提供正文预览。列表中的「已提交」表示 Cloudflare 已接受投递；「结果待核」可通过 Cloudflare 的发信活动日志核对。

原件保存在现有私有 R2 桶的 `joule/v1/mail/owner/` 下，邮箱列表和邮件索引由 EventsDO 的 SQLite 保存。主人可以在管理台或私聊会话中让 Joule 通过 `mail_read` 与 `codemode`（`mail` 命名空间）查看邮箱、发信或回信。陌生或外部联系人的来信经 `owner` 会话的 `readonly` 外部来信受限模式接收入站（`EventsDO.receiveMail()` 对入站触发执行每发件人每小时 5 次频控保护），通过 `external_action(action="mail_reply")` 原路回信并附带 `X-Joule-Loop: 1`，同时将摘要写入 `external_inbox` 并经 `deliverAutonomous` 唤醒 `owner` 通过统一 `sendIM` 通道主动通知主人（送达后自动标为已读）。
