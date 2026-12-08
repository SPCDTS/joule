# 管理台：请求统计、网页续聊与运维视图

## 1. 入口与日常视图

打开 `/admin/`，使用 `ADMIN_TOKEN` 登录（服务端校验口令后签发 30 天有效期的 `__Host-joule_admin` `HttpOnly; Secure; SameSite=Strict` 派生签名会话票据，前端不落盘也不留存明文口令，所有请求携带 `X-Joule-Admin: 1` 与同源校验防御 CSRF，401 自动退回登录页；同时保留 `Authorization: Bearer` 兼容脚本调用）。左侧固定 232px 导航栏分为两组：

- **与 Joule 共事**：「与 Joule 对话」、「提案与收件箱」、「大脑与记忆」、「数字家园」。
- **系统与连接**：「模型与接入」、「任务与事件」、「运维与诊断」、「用量与请求」。

底部集成 Worker / QQ / 模型健康状态卡与登出操作。数据列表统一按每页 10 条分页。

- **用量与请求**按北京时间和所选会话、模型、用途、状态聚合。点击「查看匹配的执行链路」会携带当前筛选条件。
- **执行链路**集中查询模型请求和工具明细。用量与请求、聊天回合、子会话和上下文中的工具结果都能定位到对应执行。请求详情按需读取模型输入、输出和上下文差异。
- **与 Joule 对话**：
  - 全视口三栏工作台布局：左侧按父会话嵌套展示子 agent（默认最近 24 小时内最多 5 个已结束任务，运行中与当前选中始终可见），中间为主对话舞台与底部输入区。
  - 主会话按回合显示最新的步骤进度（已被后续回合更新的历史未完成步骤卡自动折叠为可展开快照，QQ 入口的中间步骤完成时另通过纯文本进度卡片同步），点击「查看执行轨迹 →」可打开该回合所属的执行追踪。
  - Gmail、Outlook 与 Joule 邮箱卡片显示发件人、主题和摘要，GitHub 卡片显示仓库、关联条目和动作。同批事件默认展开前两条，其余可按需展开。窄屏上使用「切换会话」打开列表，使用「会话工具」进入历史等操作。
  - 左侧会话树内联展示最近 24 小时 Agent 活跃拓扑（状态点、徽章、子任务摘要及活跃节点提示；全量返回 24 小时活跃会话，折叠默认显示前 5 个已结束子任务）；右侧可折叠观测抽屉由顶部「上下文」按钮按需展开，查看按当前 agent 隔离的上下文监控趋势（详见 [架构与运行设计](ARCHITECTURE.md#5-上下文监控与-codemode-执行组)）。
  - 选择已有会话继续同一线程，显示最近 100 条消息以及子任务报告、外部事件与模型回答。网页发言使用稳定 UUID（断网重试不重复入队），回复留在网页。点击子 agent 在中间同一对话区只读查看，保留父会话草稿。
- 键盘切换管理分区时，Tab 进入标签栏，左右方向键移动焦点，Enter 或空格打开所选页面（并支持全局快捷键 `1–8` 切视图、`r` 刷新、`?` 看快捷键说明）。在会话列表中，上下键浏览会话，左右键展开或收起子 agent，Enter 打开当前行。会话中的「更多操作」支持方向键选择，按 Esc 收起并返回触发按钮。
- **工作与系统分区**（进入对应视图才按需加载，不增加后台轮询；各分区通过顶部二级 Sub-tabs 切换，低频大表单默认折叠收起）：
  - **提案与收件箱**：分「待审提案」（审核并批准或拒绝 Tier 2 高风险 `ActionProposal`）与「外部收件箱」（确认已读或忽略外部通道转交条目）。
  - **大脑与记忆**：分「长期记忆」「活跃会话」「技能目录」「全局人格」「大脑总览」子标签，涵盖长期记忆筛选/增删改/遗忘恢复、会话画像直编与整理合成、会话状态与停止/重置、技能 `SKILL.md` 与加密登录态、全局人格设定，以及 `MindDO` 自我认知、主人画像、联系人图谱与承诺待办管理（详见 [记忆系统](MEMORY-SYSTEM.md)）。
  - **数字家园**：展示容器状态、`/scratch` 临时工作台备份摘要、持久家园 `r2://home/` 与其他 `r2://` 对象列表（支持下载与删除）及停止容器操作。
  - **模型与接入**：分「模型与账号」「MCP 服务」「Cua 设备」「QQ 响应与状态」子标签，涵盖模型切换（CAS）、Codex 原生多账号授权/目录刷新/登出、动态 MCP 服务、反向节点连接状态、Cloudflare 账户授权、MCP 逐次审批、桌面/Android Cua 设备接入与 QQ 响应设置。
  - **任务与事件**：分「定时任务」「事件来源」「Joule 邮箱」「审计事件」子标签，涵盖定时任务管理、GitHub App、Gmail 与 Outlook 事件来源配置、Joule 邮箱收发及审计事件（每页 10 条）。
  - **运维与诊断**：分「额度与保留期」「告警与发送账本」「诊断与健康」子标签，涵盖运维设置 CAS、告警与 QQ 发送账本/核对、系统组件健康与结构化诊断日志。

聊天、大脑与管理配置视图直接向对应权威 DO 查询与提交修改；用量、执行链路与诊断日志从 `RequestsDO` 集中读取。

## 2. 管理 HTTP 接口

所有数据与写接口均要求 `Authorization: Bearer <ADMIN_TOKEN>` 或经 `POST /admin/session` 签发的 `__Host-joule_admin` `HttpOnly` 会话票据 + `X-Joule-Admin: 1` 同源头（静态壳 `/admin/`、`/admin/app.<hash>.js`、`/admin/chunks/*`、下载助手与公开回调页除外；会话查询与退出走 `GET/DELETE /admin/session`）：

| 分组 | 接口 | 用途 |
| --- | --- | --- |
| 总览与健康 | `GET /admin/health`、`GET /admin/overview`、`GET /admin/logs`、`POST /admin/live/ticket`、`GET /admin/live` | 组件健康（3 秒超时降级，含 `requests`、`r2`、MCP、沙箱遥测与未确认/未关闭告警计数）、全局总览、分级诊断日志（支持按 `subsystem`/`code`/`fingerprint` 筛选）及实时推送 WebSocket |
| 用量与上下文 | `GET /admin/usage`、`GET /admin/requests/:id`、`GET /admin/requests/:id/context[/:part]`、`GET /admin/requests/:id/codemode`、`GET /admin/context-timeline`、`GET /admin/tools/:id`、`GET /admin/agent-topology` | 用量趋势、单次请求与工具详情、Code Mode 目录快照、上下文分析与拓扑 |
| 执行链路 | `GET /admin/agent-traces`、`GET /admin/agent-traces/{detail,analysis,runtime}` | 按会话、子 agent、回合或请求筛选，查看调用树、分组分析与 Pi 原生阶段 |
| 会话与续聊 | `GET/POST /admin/threads/:key/chat`、`GET /admin/threads/:key/history`、`GET /admin/threads/:key/progress`、`POST /admin/threads/:key/{stop,compact,reset}`、`GET /admin/threads/:key/subagents`、`GET /admin/subagents/:id/history`、`POST /admin/subagents/:id/cancel` | 网页续聊（202 入队）、历史分页、聊天步骤进度与子任务控制 |
| 模型与设置 | `GET/PUT /admin/settings`、`GET/PUT /admin/model`、`POST /admin/model/oauth/codex/{start,select,catalog,logout}`、`POST /admin/send-rules/release` | 运行设置 CAS、主模型 / 子任务默认模型 / 后台模型（`backgroundModel`）选择、Codex 多账号管理与解封发送规则 |
| 大脑与提案 | `GET /admin/mind/overview`、`PUT /admin/mind/{self,owner}`、`GET/POST /admin/mind/people`、`GET/POST /admin/mind/commitments`、`POST /admin/mind/commitments/:id/{complete,cancel}`、`GET /admin/mind/inbox`、`POST /admin/mind/inbox/:id/{ack,dismiss}`、`GET /admin/proposals`、`POST /admin/proposals/:id/{approve,reject}` | `MindDO` 自我认知、主人画像、联系人图谱、承诺管理、外部收件箱分诊与 Tier 2 提案审批 |
| 记忆与画像 | `GET /admin/memory/list`、`POST /admin/memory/{entries,consolidate}`、`PUT/DELETE /admin/memory/:id`、`POST /admin/memory/:id/restore`、`PUT /admin/memory/profile` | 线程记忆增删改查、遗忘/恢复、画像编辑与手动整理合成 |
| 技能与运维 | `GET/PUT/DELETE /admin/skills[/:name]`、`POST /admin/skills/:name/{enable,disable}`、`GET /admin/skill-runtime`、`POST /admin/skill-runtime/:name/state/clear`、`GET/PUT /admin/persona`、`GET/PUT /admin/ops-settings`、`GET /admin/alerts`、`POST /admin/alerts/:id/{ack,resolve}`、`GET /admin/deliveries`、`POST /admin/deliveries/:id/reconcile` | 技能编辑启停与加密登录态清理、人设、运维设置、告警确认/关闭与发送账本核对 |
| 定时与事件 | `GET/POST /admin/schedules`、`PUT /admin/schedules/:id`、`POST /admin/schedules/:id/{pause,resume,delete,run-now}`、`GET /admin/events`、`GET /admin/event-sources`、`POST /admin/event-sources/:source/{pause,resume}`、`PUT /admin/event-sources/:source/settings`、`/admin/github/*` | 定时任务增改控、线程审计事件与 GitHub / Gmail / Outlook / Joule 邮箱事件来源管理 |
| MCP 与设备 | `/admin/mcp/servers*`、`POST /admin/mcp/manage`、`POST /admin/mcp/:server/{login-link,logout,refresh}`、`GET /admin/mcp/approvals`、`POST /admin/mcp/approvals/:id/{approve,reject}` | 动态 MCP 服务、节点在线状态与主人工作线程审批 |
| Cua 设备目录 | `GET /admin/cua/devices`、`POST /admin/cua/pair`、`PUT /admin/cua/setup`、`PUT /admin/cua/name`、`PUT /admin/cua/capabilities`、`PUT /admin/cua/android/devices`、`DELETE/POST /admin/cua/android/devices/:space[/test\|oauth/start]` | 查看桥接状态、配对码签发、首次启用、设备改名与桌面/Android ARC 设备管理（仅主人线程使用） |
| Cloudflare 账户管理 | `GET /admin/cloudflare`、`POST /admin/cloudflare/start`、`POST /admin/cloudflare/complete`、`GET /admin/cloudflare/changes`、`POST /admin/cloudflare/changes/:id/{approve,reject}` | 查看账户授权及审核模型提交的资源变更 |
| 工作区与媒体 | `GET /admin/threads/:thread/workspace`、`GET/DELETE /admin/threads/:thread/workspace/file?key=...`、`POST /admin/threads/:thread/workspace/reset-runtime`、`POST/GET /media/assets/:scope[/:id]` | `/scratch` 备份摘要与 `r2://` 持久对象查看/下载/删除、容器停止与私有媒体 |
| Outlook 与 Joule 邮箱 | `POST /admin/outlook/start`、`POST /admin/outlook/complete`、`GET/POST /admin/mailboxes`、`GET /admin/mail/messages[/:id[/raw]]`、`POST /admin/mail/send` | 微软 Outlook 授权绑定，以及 Joule 自有邮箱地址创建、收发历史、`.eml` 下载与发信 |

## 3. 代码结构与构建

| 模块 | 职责 |
| --- | --- |
| `workers/browser/index.html`、`admin.css` | 静态页面壳与样式（构建时由 esbuild 压缩 CSS 并内联生成 `ADMIN_PAGE_HTML`） |
| `workers/browser/*.ts` | 浏览器交互、状态管理与 TypeBox 响应契约校验（经 `tsconfig.browser.json` 严格检查，由 `workers/scripts/build-admin.mjs` 代码分割打包为 `ADMIN_ASSETS`） |
| `workers/src/admin/routes.ts` 及子路由 | 统一 Bearer / `HttpOnly` 会话票据鉴权、参数校验与 DO RPC 转发 |
| `workers/src/requests/` | `capture.ts`（模型请求采集）、`snapshot.ts`（白名单投影与脱敏）、`trace.ts`（Pi 运行时回合与工具钩子）、`do.ts`（SQLite 索引、聚合与保留清理） |

## 4. 统计口径、保留与轮询边界

- **Token 与性能口径**：输入 token = `input + cacheRead + cacheWrite`；输出已含 reasoning 不重复叠加（同时单独汇总 `reasoningTokens` 与估算 `costUsd`）。请求采集记录首字延迟 `ttftMs` 与 DO alarm 调度等待 `alarmWaitMs`，回合落定记录端到端耗时 `TurnTiming`（排队等待、投递延迟与总耗时）。缓存命中率仅对已上报 `cacheRead` 的请求按输入加权；未上报显示 `—`。字符数仅反映归一化快照文本，不伪造逐段 token。
- **保留期与诊断日志**：请求元数据与回合耗时保留 30 天或最多 20,000 条，已结束子任务保留 14 天。分级诊断日志 `ops_logs` 分别保留最近 1,500 条 `error` 与 500 条 `warn`（最长 30 天），保证必含错误分类码、子系统与安全代码位置/指纹，并对同类错误 60 秒 5 次后聚合抑制，不保存自由异常正文。独立 Tail Consumer Worker `workers/tail-consumer/`（`cs-agent-tail`）通过 `tail_consumers` 绑定将平台级调用终态写入 `ops_logs`。
- **请求快照配额与脱敏**：请求快照（含内容寻址去重块 `snapshot_blobs`）与工具正文共用 7 天或 128 MiB 预算。单次输入采用独立配额：`system ≤ 24,000` 字、`tools ≤ 32,000` 字、`messages ≤ 64,000` 字；输出上限 24,000 字，工具参数与结果各上限 12,000 字。正文中命中凭据模式按原地局部脱敏保留上下文，短元字段整值遮蔽；图片二进制、隐藏推理与认证选项不进入快照。
- **Agent 自观测（仅主人权限）**：仅在 `owner` 命名空间注册顶层只读工具 `ops_health` 与 Code Mode `runtime-ops` 命名空间（`tools.ops_usage`、`tools.ops_requests`、`tools.ops_inspect`、`tools.ops_logs`、`tools.ops_traces`、`tools.ops_context` 及沙箱资源工具）。SQL 层默认过滤当前回合自身请求以避免递归干扰；单次输出限 48 KB，跨会话记录强制仅返回摘要。
- **模型自管理（仅主人权限）**：在主人会话确证 `owner` 的非 `subagent` 交互消息回合中，主 agent 可通过 `model_manage` 查询可用模型目录（含推理能力标记）、切换自身模型（`target='self'`）、子任务默认模型（`target='subagent'` / `'both'` / `inheritSelf=true` / `subagentId`）、后台轻量模型（`target='background'`）或开关 `replyGuard`。主线程也可在 `subagent` 的 `spawn` / `message` / `set_model` 中按实例指定或切换子任务模型；子 agent 自身、子任务汇报回合、群聊、非主人成员与自动事件/定时回合一律禁止或隔离，变更记入 `model_change` 审计事件。
- **拓扑简介**：父 agent 在 `spawn` 填写 `summary`（建议 15–30 字）；子 agent 在工具调用前写首行 `【进度】...`，最终回答以 `【结果】...` 开头（向父线程汇报时自动剥离前缀），展示限 60 字并脱敏。
- **实时推送与按需轮询**：页面可见时通过 `/admin/live` WebSocket 接收实时推送（250ms 防抖）；WS 已连接时兜底轮询降至：活跃对话/用量每 15 秒、拓扑每 30 秒，WS 断线时回退至 2.5 秒 / 5 秒 / 10 秒；上下文趋势展开后最多每 10 秒随活跃会话刷新；另在页面可见且已登录时每 60 秒轮询一次 `/admin/health`（隐藏或登出后全部停止）。
- **网页通道隔离**：网页输入写入 `inbound`（`reply_channel = "web"`、`user_id = "admin:web"`），不进入 QQ `messages`、`outbox`；`owner` 会话的网页对话可进入自动记忆抽取，群聊与非主人私聊的网页管理会话保持记忆抽取隔离；同一子任务不允许跨回复入口追加指令。
- **视觉规范**：系统中文无衬线字体、`tabular-nums` 数字、动态内容一律走 `textContent`；桌面 232px 侧栏，窄屏（820px 及以下）顶部横向导航 + 表格横向滚动。

## 外部会话隔离与提案审批模型

Joule 采用单主人架构，**已移除**外部 `group:<群号>` / `private:<QQ号>` 的高危能力授权与跨会话 `agent_send`。普通 QQ 群聊与外部私聊继续保留纯对话能力，但不授予工作区、设备、MCP、技能执行或定时任务权限；主人工作线程（`owner` 与 `work:*`）的 Tier 2 高风险外发动作则通过「提案与收件箱」生成 `ActionProposal` 供主人批准或拒绝。

## Agent 执行链路

侧栏「执行链路」按时间、会话、模型、工具、请求 ID 或结果查询。点选执行后，调用树和时间轴共用起点，能看到主 agent、每次派工对应的子回合、报告回合、模型请求和嵌套工具。派工与追问使用宿主实际返回的子任务输入 ID 关联。旧记录保留原回合，历史缺边时可单独查询子回合。

展开「按 agent、模型与首轮 / 续轮分析」可比较调用数、输入输出、耗时、成本和缓存命中率。命中率分母只计有缓存读数的输入，计价与缓存均显示覆盖数。列表摘要按所选窗口汇总，点入执行后可查看整次执行中仍在保留期内的记录。节点支持查看现有的上下文差异、模型输出、工具参数 / 结果与回合耗时。

主线程与子任务运行时通过 Pi telemetry 记录提交、阶段、恢复、重试、模型调用和事件。节点按需加载运行时数据，已结束的原生 span 主线程最多保留 2,048 条、每个子 agent 最多 256 条、单根会话总上限 8,192 条（最长 7 天）。批量写入失败或超出采集额度时，部分明细可能缺失。原生记录只收白名单元数据。模型计量仍取请求账本，原生 span 不重复计费。

「导出执行链路 · OTLP JSON」会读取整次执行仍在保留期内的所有分页，包含调用树和对应的 Pi 原生阶段。原生 span 保留自己的 trace ID、父子关系、事件与跨 span 链接，通过 span link 关联到执行树中的模型调用或 agent。进行中的节点标记为快照。导出复用 GenAI 的操作、模型、工具与 token 字段，本地回合、首流事件和调度等待等扩展放在 `joule.*` 属性中。消息与工具正文仅在管理台按需读取。[OTLP 规范](https://opentelemetry.io/docs/specs/otlp/)

## 用自己的 Outlook 地址发信

完成[微软应用配置](DEPLOY.md#连接主人的-outlook-邮箱)后，在「任务与事件 → 事件来源 → Outlook」点击「连接 Outlook」。返回后核对卡片上的发件地址。你可以在主人私聊或管理台主人会话中说“用我的 Outlook 给 alice@example.com 写信，主题是会议，正文是周五可以”，也可以在收到来信提醒后说“用 Outlook 回复刚才那封，告诉她周五可以”。回复沿用原件的回复地址，邮件可在 Outlook 的「已发送邮件」中核对。

## Joule 邮箱

域名接入后，在「任务与事件 → Joule 邮箱」填写名称并点击「创建邮箱」。例如在 `mail.example.com` 下创建 `joule` 后，可把 `joule@mail.example.com` 交给联系人。同名地址已有其他邮件路由时，管理台会提示换名。[域名与令牌配置](DEPLOY.md#启用-joule-邮箱)

在「当前邮箱」选择地址即可查看收发历史、写信或回复来信。点击一封邮件可读正文、查看附件名称、下载含附件的完整 `.eml`。单封来信支持到 25 MiB，4 MiB 以内提供正文预览。列表中的「已提交发送」表示 Cloudflare 已接受投递；「发送结果待核实」可通过 Cloudflare 的发信活动日志核对。

原件保存在现有私有 R2 桶的 `joule/v1/mail/owner/` 下，邮箱列表和邮件索引由 EventsDO 的 SQLite 保存。主人可以在管理台或私聊会话中让 Joule 查看邮箱、发信或回信。陌生或外部联系人的来信自动接入 `ext:mail:<16hex>` 独立对话线程继续往来，附带 `X-Joule-Loop: 1` 与每发件人每小时 5 次回信频控，同时向主人摘要汇报。
