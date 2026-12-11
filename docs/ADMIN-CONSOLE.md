# 管理台：请求统计、网页续聊与运维视图

## 1. 入口与日常视图

打开 `/admin/`，使用 `ADMIN_TOKEN` 登录（服务端校验口令后签发 30 天有效期的 `__Host-joule_admin` `HttpOnly; Secure; SameSite=Strict` 派生签名会话票据，前端不落盘也不留存明文口令，所有请求携带 `X-Joule-Admin: 1` 与同源校验防御 CSRF，401 自动退回登录页；同时保留 `Authorization: Bearer` 兼容脚本调用）。左侧 68px 图标导航栏（悬停或聚焦显示名称）分为两组：

- **与 Joule 共事**：「与 Joule 对话」、「提案与收件箱」、「大脑与记忆」、「工作区」。
- **系统与连接**：「模型与接入」、「任务与事件」、「运维与诊断」、「用量与请求」。

底部集成健康状态指示与登出操作，左上角 Joule 徽标带有随系统健康状况呼吸变色的状态光环。点击徽标、搜索按钮或按 `⌘K` / `Ctrl+K` / `/` 可唤出「命令面板」，支持跳转视图与子标签、定位并高亮设置项、应用筛选条件、执行快捷操作、切换会话及「问 Joule」（仅预填主人会话输入框，不自动发送）。视图切换采用 View Transitions 变形过渡，动效与主题切换均遵循系统「减少动态效果」设置，登录页展示与首页共用的可交互像素朱尔，数据列表统一按每页 10 条分页。

- **用量与请求**按北京时间和所选条件聚合。顶部通过「24h / 7d / 30d」切换时间范围，「筛选」按钮展开会话、模型、用途、状态筛选面板，已选条件以可单击清除的标签显示，「刷新数据」为图标按钮。表格支持「仅看异常」筛选，点开请求详情可查看脱敏后的上下文输入、模型输出、工具参数和结果（详见 [架构与运行设计](ARCHITECTURE.md#5-请求追踪执行轨迹与-codemode)）。
- **与 Joule 对话**：
  - 全视口双栏工作台布局：左侧会话列表按父会话嵌套展示子 agent（默认最近 24 小时内最多 5 个已结束任务，运行中与当前选中始终可见），右侧为主对话舞台与底部输入区。
  - 主会话按回合显示最新的步骤进度（已被后续回合更新的历史未完成步骤卡自动折叠为可展开快照，QQ 入口的中间步骤完成时另通过纯文本进度卡片同步）。点击「查看执行轨迹 →」打开该回合的「执行轨迹」弹窗，查看调用树、节点详情、「只看异常」筛选与「导出 OTLP JSON」。
  - Gmail、Outlook 与 Joule 邮箱卡片显示发件人、主题和摘要，GitHub 卡片显示仓库、关联条目和动作。同批事件默认展开前两条，其余可按需展开。窄屏上使用「切换会话」打开列表，使用「会话工具」进入历史等操作。
  - 选择已有会话继续同一线程，显示最近 100 条消息以及子任务报告、外部事件与模型回答。网页发言使用稳定 UUID（断网重试不重复入队），回复留在网页。点击子 agent 在中间同一对话区只读查看，保留父会话草稿。
- 键盘操作：按 `⌘K` / `Ctrl+K` 或 `/` 打开「命令面板」；就地修改配置时按 `⌘S` / `Ctrl+S` 保存、按 `Esc` 撤销。Tab 进入二级标签栏后，左右方向键移动焦点，Enter 或空格打开所选页面（并支持全局快捷键 `1–8` 切视图、`r` 刷新、`?` 查看快捷键说明）。在会话列表中，上下键浏览会话，左右键展开或收起子 agent，Enter 打开当前行。会话中的「更多操作」支持方向键选择，按 Esc 收起并返回触发按钮。
- **工作与系统分区**（进入对应视图才按需加载，不增加后台轮询；各分区通过顶部二级子标签切换，配置值即编辑器：直接点击数值修改，底部浮现「保存」「撤销」操作条，支持 `⌘S` 保存与 `Esc` 撤销；次要筛选与创建面板默认收起，「刷新」操作统一使用图标按钮）：
  - **提案与收件箱**：分「待审提案」（审核并批准或拒绝 Tier 2 高风险 `ActionProposal`）与「外部收件箱」（确认已读或忽略外部通道转交条目）。
  - **大脑与记忆**：分「长期记忆」「活跃会话」「技能目录」「全局人格」「大脑总览」子标签，涵盖统一长期记忆筛选/增删改/遗忘恢复与触发整理、会话状态与停止/重置、技能 `SKILL.md` 与加密登录态、全局人格设定，以及 `MindDO` 自我认知、主人画像、联系人图谱与承诺待办管理（详见 [记忆系统](MEMORY-SYSTEM.md)）。
  - **工作区**：展示 `owner` 主工作区与 `sandbox_create` 创建的隔离沙箱池（支持自定义标签与存储模式新建、查看绑定任务数与回收闲置沙箱），顶部状态卡片呈现容器运行态、工作区存储模式切换（「切换为持久化 LayerFS」/「切换为暂存 /scratch」）、`/scratch` 备份容量或 LayerFS `/workspace` 占用与 `r2://` 对象占用，并支持停止容器、清空 `/scratch` 或在 LayerFS 模式下「执行存储回收」；下方分栏提供多级可折叠目录树浏览器、文本与图片在线预览、文本在线编辑保存、上传与删除（支持 `?sandboxId=...` 切换不同工作区）。
  - **模型与接入**：分「模型与账号」「MCP 服务」「Cua 设备」「QQ 响应与状态」子标签，涵盖模型切换（CAS）、Codex 原生多账号授权/目录刷新/登出、动态 MCP 服务、反向节点连接状态、Cloudflare 账户授权、桌面/Android Cua 设备接入与 QQ 响应设置。
  - **任务与事件**：分「定时任务」「事件来源」「Joule 邮箱」「审计事件」子标签，涵盖定时任务管理、GitHub App、Gmail 与 Outlook 事件来源配置、Joule 邮箱收发及审计事件（每页 10 条）。
  - **运维与诊断**：分「额度与保留期」「权限与工具」「告警与发送账本」「诊断与健康」子标签，涵盖运维设置 CAS、三大执行域（「主人直连」「后台自主」「外部通道」）的工具能力矩阵配置、告警与 QQ 发送账本/核对、系统组件健康与结构化诊断日志。

聊天、大脑与管理配置视图直接向对应权威 DO 查询与提交修改；用量、请求与工具轨迹和诊断日志从 `RequestsDO` 集中读取。

## 2. 管理 HTTP 接口

所有数据与写接口均要求 `Authorization: Bearer <ADMIN_TOKEN>` 或经 `POST /admin/session` 签发的 `__Host-joule_admin` `HttpOnly` 会话票据 + `X-Joule-Admin: 1` 同源头（静态壳 `/admin/`、`/admin/app.<hash>.js`、`/admin/chunks/*`、下载助手与公开回调页除外；会话查询与退出走 `GET/DELETE /admin/session`）：

| 分组 | 接口 | 用途 |
| --- | --- | --- |
| 总览与健康 | `GET /admin/health`、`GET /admin/overview`、`GET /admin/logs`、`POST /admin/live/ticket`、`GET /admin/live` | 组件健康（3 秒超时降级，含 `requests`、`r2`、MCP、沙箱遥测与未确认/未关闭告警计数）、全局总览、分级诊断日志（支持按 `subsystem`/`code`/`fingerprint` 筛选）及实时推送 WebSocket |
| 用量与追踪 | `GET /admin/usage`、`GET /admin/requests`、`GET /admin/requests/:id`、`GET /admin/tools/:id` | 用量汇总、请求分页、单次模型请求详情与工具执行详情 |
| 会话与续聊 | `GET/POST /admin/threads/:key/chat`、`GET /admin/threads/:key/history`、`GET /admin/threads/:key/progress`、`GET /admin/threads/:key/trace`、`POST /admin/threads/:key/{stop,compact,reset}`、`GET /admin/threads/:key/subagents`、`GET /admin/subagents/:id/history`、`POST /admin/subagents/:id/cancel` | 网页续聊（202 入队）、历史分页、聊天步骤进度、回合执行轨迹与子任务控制 |
| 模型与设置 | `GET/PUT /admin/settings`、`GET/PUT /admin/model`、`POST /admin/model/oauth/codex/{start,select,catalog,logout}`、`POST /admin/send-rules/release` | 运行设置 CAS、主模型 / 子任务默认模型 / 后台模型（`backgroundModel`）选择、Codex 多账号管理与解封发送规则 |
| 大脑与记忆 | `GET /admin/mind/overview`、`PUT /admin/mind/{self,owner}`、`GET/POST /admin/mind/people`、`GET/POST /admin/mind/memories`、`PUT/DELETE /admin/mind/memories/:id`、`POST /admin/mind/memories/:id/restore`、`POST /admin/mind/consolidate`、`GET/POST /admin/mind/commitments`、`POST /admin/mind/commitments/:id/{complete,cancel}`、`GET /admin/mind/inbox`、`POST /admin/mind/inbox/:id/{ack,dismiss}`、`GET /admin/proposals`、`POST /admin/proposals/:id/{approve,reject}` | `MindDO` 自我认知、主人画像、联系人图谱、统一记忆增删改查/整理、承诺管理、外部收件箱分诊与 Tier 2 提案审批 |
| 技能与运维 | `GET/PUT/DELETE /admin/skills[/:name]`、`POST /admin/skills/:name/{enable,disable}`、`GET /admin/skill-runtime`、`POST /admin/skill-runtime/:name/state/clear`、`GET/PUT /admin/persona`、`GET/PUT /admin/ops-settings`、`GET/PUT /admin/tool-policy`、`GET /admin/alerts`、`POST /admin/alerts/:id/{ack,resolve}`、`GET /admin/deliveries`、`POST /admin/deliveries/:id/reconcile` | 技能编辑启停与加密登录态清理、人设、运维设置、执行域与工具策略 CAS、告警确认/关闭与发送账本核对 |
| 定时与事件 | `GET/POST /admin/schedules`、`PUT /admin/schedules/:id`、`POST /admin/schedules/:id/{pause,resume,delete,run-now}`、`GET /admin/events`、`GET /admin/event-sources`、`POST /admin/event-sources/:source/{pause,resume}`、`PUT /admin/event-sources/:source/settings`、`/admin/github/*` | 定时任务增改控、线程审计事件与 GitHub / Gmail / Outlook / Joule 邮箱事件来源管理 |
| MCP 与设备 | `/admin/mcp/servers*`、`POST /admin/mcp/manage`、`POST /admin/mcp/:server/{login-link,logout,refresh}` | 动态 MCP 服务配置、OAuth 登录与目录刷新 |
| Cua 设备目录 | `GET /admin/cua/devices`、`POST /admin/cua/pair`、`PUT /admin/cua/setup`、`PUT /admin/cua/name`、`PUT /admin/cua/android/devices`、`DELETE/POST /admin/cua/android/devices/:space[/test\|oauth/start]` | 查看桥接状态、配对码签发、首次启用、设备改名与桌面/Android ARC 设备管理（仅主人线程使用） |
| Cloudflare 账户管理 | `GET /admin/cloudflare`、`POST /admin/cloudflare/start`、`POST /admin/cloudflare/complete`、`GET /admin/cloudflare/changes`、`POST /admin/cloudflare/changes/:id/{approve,reject}` | 查看账户授权及审核模型提交的资源变更 |
| 工作区与媒体 | `GET/POST /admin/threads/:thread/workspace/resources`、`DELETE /admin/threads/:thread/workspace/resources/:id`、`GET /admin/threads/:thread/workspace`、`PUT /admin/threads/:thread/workspace/storage`、`GET/PUT/DELETE /admin/threads/:thread/workspace/file?key=...`、`POST /admin/threads/:thread/workspace/{reset-runtime,clear-scratch,gc}`、`POST/GET /media/assets/:scope[/:id]` | 隔离沙箱池列举/创建/回收、`/scratch` 与 `layerfs` 存储模式切换、LayerFS 存储回收、`/scratch` 备份查看与清空、`r2://` 持久对象分组查看/在线预览（`inline=1`）/上传编辑/下载/删除、容器停止与私有媒体 |
| Outlook 与 Joule 邮箱 | `POST /admin/outlook/start`、`POST /admin/outlook/complete`、`GET/POST /admin/mailboxes`、`GET /admin/mail/messages[/:id[/raw]]`、`POST /admin/mail/send` | 微软 Outlook 授权绑定，以及 Joule 自有邮箱地址创建、收发历史、`.eml` 下载与发信 |

## 3. 代码结构与构建

| 模块 | 职责 |
| --- | --- |
| `workers/browser/index.html`、`admin.css`、`motion.css` | 静态页面壳、与首页对齐的极简主题样式及克制动效系统，一次性动效仅使用 `transform` 与 `opacity` |
| `workers/browser/*.ts`、`site/pixel-engine.ts` | 浏览器交互、按需加载的「命令面板」 `palette.ts`、筛选徽章与就地编辑保存条 `disclosure.ts`、视图变形过渡与数字缓动 `motion.ts`、按需加载登录像素画 `login-art.ts`、共享像素引擎 `pixel-engine.ts` 及状态管理（经 `tsconfig.browser.json` 严格检查，由 `workers/scripts/build-admin.mjs` 分块打包为 `ADMIN_ASSETS`） |
| `workers/src/admin/routes.ts` 及子路由 | 统一 Bearer / `HttpOnly` 会话票据鉴权、参数校验与 DO RPC 转发 |
| `workers/src/requests/` | `capture.ts`（模型请求、脱敏快照与工具执行追踪采集）、`do.ts`（SQLite 索引、聚合、回合轨迹与保留清理）、`live-hub.ts`（`/admin/live` 实时推送中心）、`types.ts`（数据结构定义） |

## 4. 统计口径、保留与轮询边界

- **Token 与性能口径**：输入 token = `input + cacheRead + cacheWrite`；输出已含 reasoning 不重复叠加（同时单独汇总 `reasoningTokens` 与估算 `costUsd`）。请求采集记录首字延迟 `ttftMs` 与 DO alarm 调度等待 `alarmWaitMs`，回合落定记录端到端耗时 `TurnTiming`（排队等待、投递延迟与总耗时）。缓存命中率仅对已上报 `cacheRead` 的请求按输入加权；未上报显示 `—`。字符数仅反映归一化快照文本，不伪造逐段 token。
- **保留期与诊断日志**：请求元数据与回合耗时保留 30 天或最多 20,000 条，已结束子任务保留 14 天。分级诊断日志 `ops_logs` 分别保留最近 1,500 条 `error` 与 500 条 `warn`（最长 30 天），保证必含错误分类码、子系统与安全代码位置/指纹，并对同类错误 60 秒 5 次后聚合抑制，不保存自由异常正文。独立 Tail Consumer Worker `workers/tail-consumer/`（`cs-agent-tail`）通过 `tail_consumers` 绑定将平台级调用终态写入 `ops_logs`。
- **请求快照配额与脱敏**：请求详情（`request_details`）与工具正文（`tool_traces`）共用 7 天或 128 MiB 预算。单次输入采用独立配额：`system ≤ 24,000` 字、`tools ≤ 32,000` 字、`messages ≤ 64,000` 字；输出上限 24,000 字，工具参数与结果各上限 12,000 字。正文中命中凭据模式按原地局部脱敏保留上下文，短元字段整值遮蔽；图片二进制、隐藏推理与认证选项不进入快照。
- **Agent 自观测（仅主人权限）**：仅在 `owner` 命名空间注入 Code Mode `runtime-ops` 命名空间（`tools.ops_health`、`tools.ops_usage`、`tools.ops_requests`、`tools.ops_inspect`、`tools.ops_logs` 及沙箱资源工具）。SQL 层默认过滤当前回合自身请求以避免递归干扰；单次输出限 48 KB，跨会话记录强制仅返回摘要。
- **模型自管理（仅主人权限）**：在主人会话确证 `owner` 的非 `subagent` 交互消息回合中，主 agent 可通过 `codemode`（`model` 命名空间下的 `tools.model_manage`）查询可用模型目录（含推理能力标记）、切换自身模型（`target='self'`）、子任务默认模型（`target='subagent'` / `'both'` / `inheritSelf=true` / `subagentId`）、后台轻量模型（`target='background'`）或开关 `replyGuard`。主线程也可在 `subagent` 的 `spawn` / `message` / `set_model` 中按实例指定或切换子任务模型；子 agent 自身、子任务汇报回合、群聊、非主人成员与自动事件/定时回合一律禁止或隔离，变更记入 `model_change` 审计事件。
- **拓扑简介**：父 agent 在 `spawn` 填写 `summary`（建议 15–30 字）；子 agent 在工具调用前写首行 `【进度】...`，最终回答以 `【结果】...` 开头（向父线程汇报时自动剥离前缀），展示限 60 字并脱敏。
- **实时推送与按需轮询**：页面可见时通过 `/admin/live` WebSocket 接收实时推送（250ms 防抖）；WS 已连接时活跃对话与用量的兜底轮询降至每 15 秒，WS 断线时回退至 2.5 秒 / 5 秒 / 10 秒；另在页面可见且已登录时每 60 秒轮询一次 `/admin/health`（隐藏或登出后全部停止）。
- **网页通道隔离**：网页输入仅开放 `owner` 会话（写入 `inbound`，`reply_channel = "web"`、`user_id = "owner"`），不进入 QQ `messages`、`outbox`；只有 `owner` 直连消息（网页与主人 QQ 私聊）可进入自动记忆抽取并写入全局 `MindDO`；同一子任务不允许跨回复入口追加指令。
- **视觉规范**：采用极简扁平卡片与「值即编辑器」无边框表单控件，对齐首页的蓝图点阵背景、绿色高亮色板与胶囊按钮，次要信息（副标题、指标说明、消息时间、回合信息）悬停时显示，动态内容一律走 `textContent`。桌面保留 68px 图标导航栏（悬停或聚焦显示名称），820px 及以下窄屏切换顶部横向导航与表格横向滚动。

## 外部会话隔离与提案审批模型

Joule 采用单主人单会话架构，所有渠道共享 `owner` 会话的静态工具表与只增不减消息前缀以稳定命中提示词缓存；同时在**工具调用鉴权层**、**动态 `toolPolicy` 矩阵**与**消息出口**隔离三大执行域（`owner` 主人直连、`autonomous` 后台自主、`external` 外部通道）。管理员可在「运维与诊断 → 权限与工具」开关各能力的域级授权。白名单 QQ 外部回合的文件、子任务与生成媒体默认运行于独立的 `ext:<scope>` 沙箱与 `MediaRepository` 中，`mind_recall` 在外部仅返回 `public_self` 与对当前发送者可见的 `shared_with_person` 条目，跨会话目标、主工作区与控制面工具仍被硬拦截；外部邮件与只读事件分诊保持极简只读边界；`owner` 自主定时或承诺回合触发 Tier 2 高风险外发或控制面操作时，则通过「提案与收件箱」生成 `ActionProposal` 供主人批准或拒绝。

## 回合执行轨迹

在「与 Joule 对话」点击任意回合的「查看执行轨迹 →」，会请求 `GET /admin/threads/:key/trace?turn=...` 并打开「执行轨迹」弹窗，展示该回合在 `RequestsDO` 保留期内的完整调用树与时间轴，涵盖模型请求、嵌套工具调用及各自耗时、状态与节点详情。

弹窗支持「只看异常」筛选、实时「刷新」与「导出 OTLP JSON」。导出的 OTLP 数据包含该回合的调用树与耗时扩展字段，脱敏后的消息快照与工具参数/结果在管理台按需加载查看。[OTLP 规范](https://opentelemetry.io/docs/specs/otlp/)

## 用自己的 Outlook 地址发信

完成[微软应用配置](DEPLOY.md#连接主人的-outlook-邮箱)后，在「任务与事件 → 事件来源 → Outlook」点击「连接 Outlook」。返回后核对卡片上的发件地址。你可以在主人私聊或管理台主人会话中说“用我的 Outlook 给 alice@example.com 写信，主题是会议，正文是周五可以”，也可以在收到来信提醒后说“用 Outlook 回复刚才那封，告诉她周五可以”。回复沿用原件的回复地址，邮件可在 Outlook 的「已发送邮件」中核对。

## Joule 邮箱

域名接入后，在「任务与事件 → Joule 邮箱」填写名称并点击「创建邮箱」。例如在 `mail.example.com` 下创建 `joule` 后，可把 `joule@mail.example.com` 交给联系人。同名地址已有其他邮件路由时，管理台会提示换名。[域名与令牌配置](DEPLOY.md#启用-joule-邮箱)

在「当前邮箱」选择地址即可查看收发历史、写信或回复来信。点击一封邮件可读正文、查看附件名称、下载含附件的完整 `.eml`。单封来信支持到 25 MiB，4 MiB 以内提供正文预览。列表中的「已提交发送」表示 Cloudflare 已接受投递；「发送结果待核实」可通过 Cloudflare 的发信活动日志核对。

原件保存在现有私有 R2 桶的 `joule/v1/mail/owner/` 下，邮箱列表和邮件索引由 EventsDO 的 SQLite 保存。主人可以在管理台或私聊会话中让 Joule 通过 `mail_read` 与 `codemode`（`mail` 命名空间）查看邮箱、发信或回信。陌生或外部联系人的来信经 `owner` 会话的 `external` 外部来信受限模式接收入站，通过 `external_action(action="mail_reply")` 原路回信并附带 `X-Joule-Loop: 1` 与每发件人每小时 5 次回信频控，同时向主人摘要汇报。
