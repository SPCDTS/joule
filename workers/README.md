# Workers 开发与管理

此目录包含项目部署在 Cloudflare Workers 的应用。开发、测试和部署入口见 [根 README](../README.md) 与 [部署说明](../docs/DEPLOY.md)。当前能力见 [云端功能与资源预算](../docs/CLOUD-PARITY.md)，管理台交互见 [管理台说明](../docs/ADMIN-CONSOLE.md)。

主干发布使用 [部署窗口和 staging 验收](../docs/DEPLOY.md#发布)。测试实例绑定独立的 LayerFS Store，凭据和压测暂停变量见[线上测试环境](../docs/DEPLOY.md#线上测试环境)。

## 管理台

打开 `/admin/` 并输入 `ADMIN_TOKEN`，经 `POST /admin/session` 校验后签发 30 天有效期的 `__Host-joule_admin` 会话票据（本地 HTTP 为 `joule_admin`；属性为 `HttpOnly; SameSite=Strict`）。前端不留存明文口令，所有请求携带 `X-Joule-Admin: 1` 同源头校验并在 401 时清除登录态退回登录页，同时保留 `Authorization: Bearer` 兼容脚本调用。浏览器源码通过 esbuild 代码分割构建为带哈希的 `/admin/app.<hash>.js` 与 `/admin/chunks/*.js`；静态资源不包含私有数据，数据接口在 `src/admin/routes.ts` 等路由模块中鉴权。

`GET /admin/session` 与 `POST /admin/session` 验证成功后返回 `ok`、`session` 和 `commit`。管理台立即显示完整提交哈希，并行加载健康、总览与当前路由对应的模块。其他模块在打开时加载。401 响应不含版本信息。

`GET /admin/usage` 和 `GET /admin/requests` 的 `model` 参数均按 `provider/model` 精确匹配。用量汇总的 `choices[]`、`models[].model` 和请求列表的 `requests[].model` 使用同一标识。请求列表保留独立的 `provider` 字段。

当 `NAPCAT_TOKEN` 和 `QQ_OWNER` 均为空且无连接时，`GET /admin/health` 的 `components.bridge` 返回 `unconfigured`（界面显示「IM 未配置」）。此状态不影响整体健康。配置了接入信息后断线仍会降级（显示「IM 断线」）。

登录后进入空间拓扑总览（Hub），共包含 11 个模块：
- **中央核心与状态**：点击像素核心进入「对话」（`#v=chat`，支持 `owner` 续聊、执行轨迹抽屉与归档历史），点击顶部状态胶囊进入「诊断」（`#v=diag`，分「健康」「权限」「告警」「配额」子标签），中央命令栏支持提问与 `/` 快速跳转模块。
- **9 个外围节点**：「IM」（`#v=im`，兼容 `#v=qq`）、「模型」（`#v=model`）、「用量」（`#v=usage`）、「提案」（`#v=proposals`，含 Tier 2 `#8位短ID` 审批与外部收件箱）、「记忆」（`#v=memory`，分「记忆」「大脑」「技能」「会话」子标签）、「事件源」（`#v=events`，含来源配置、Joule 邮箱与审计）、「定时任务」（`#v=cron`，支持公历、RRULE 与农历规则）、「沙箱」（`#v=sandbox`，支持隔离池、`/scratch` 与 `layerfs` 切换、GC 与文件编辑）与「MCP」（`#v=mcp`，分「MCP」「设备」「Cloudflare」「外部 Agent」子标签，支持 `/mcp/peer` 与 `/peer/watch`）。

管理台与 `QQ_OWNER` 私聊共用统一的主人身份（见 `src/identity.ts`）；网页续聊共享所选会话上下文，网页回复默认留在网页（主人显式指定 `target` 时可发往 IM）。`QQ_OWNER` 改为可选配置，未接入 IM 通道时仅使用管理台与外部邮箱、事件来源即可运行。

设置与权限策略均使用 revision CAS；保存时发生冲突会返回 409，不能覆盖别人刚写入的版本。普通 IM 群聊、非主人私聊与 Joule 来信统一进入 `owner` 会话共享只增不减的前缀以最大化提示词缓存复用，外部消息统一包裹在 `<untrusted-external-message>` 中。权限按 `TurnPrincipal`（`trusted` / `sandboxed` / `readonly`）与双范围动态 `toolPolicy`（`background` / `external`）判定：管理员可在「诊断 → 权限」调整后台自主与外部通道的工具开关，白名单 IM 与 `sandboxed` Peer 启用的编码沙箱、子任务、附件读取与生图均严格隔离在独立的 `ext:<scope>` 命名空间，与 `owner` 主工作区、控制面和 `owner_private` 记忆隔离；外部来信与只读事件分诊维持严格只读边界。

## 最终答复与进度消息

本轮工作完成或已派出异步子任务时，调用 `sendIM({text, final: true})`。只有网页写入成功或普通 QQ 回合投递回执为 `sent` 时才请求结束本轮（网页回合显式指定 `target` 发往 QQ 时，即使 QQ 回执为 `sent` 也不终止本轮，以便模型继续向网页回复）；仅入队、结果未知或失败时继续处理。`final` 为必填布尔参数；进度消息或发完仍需继续调查询或工作区工具时显式传 `final: false`。同一 QQ 会话的 `sendIM` 正文或图片末尾会自动附加会话状态行（`⏳ 状态：运行中` / `⏳ 状态：后台运行中` / `✓ 状态：已结束`），Web 与跨会话投递不附加。同一回合内可将 `sendIM(final: true)` 与 `update_steps` 或 `subagent` 的 `spawn`、`message`、`cancel`、`set_model` 动作并行调用，全部无错且投递回执均为 `sent` 后经 `afterTools` 钩子直接结束本轮；若同批混入 `read_skill`、`mind_recall`、`readIM`、`mail_read`、`web_page`、`codemode`、`subagent(list)` 等只读工具、任一调用失败或存在非 `sent` 的投递回执，仍继续进入下一轮推理。下一条用户消息仍会开启新回合。

## 模型与 ChatGPT 登录

模型选择保存在 Registry，后续回合读取当前配置。DeepSeek 使用 `DEEPSEEK_API_KEY`，Gemini 使用 `GEMINI_API_KEY`。ChatGPT 订阅使用 Codex 原生 OAuth，provider id `openai-codex` 和已有会话模型选择保留，推理走 `chatgpt.com/backend-api/codex/responses`，复用 pi-ai 的 Codex SSE 适配。

1. 在管理台的模型设置中添加账号或选择已有账号，开始授权。
2. 下载本机助手，用 Node.js 24+ 执行页面给出的命令并输入一次性配对码。
3. 助手监听 `127.0.0.1:1455`，用固定回调 `http://localhost:1455/auth/callback` 打开 Codex 授权页面，完成交换后经 HTTPS 提交凭据并退出。该端口需要空闲。
4. 回到管理台刷新状态和模型目录。首次真实推理成功前，不能仅凭“已登录”判定推理恢复。

配对码有效期为 10 分钟，只授权一次凭据导入。账号注册与稳定 host id 保存在 Registry，凭据使用 `OAUTH_STORE_KEY` 加密；本机助手不保存令牌文件，页面不会收到访问令牌。Thread 经 Registry 租锁串行续期，切换账号不会把旧请求的续期结果写给新账号。

管理台可切换账号、刷新目录和登出。登录固定使用 Codex client id 与 `/oauth/authorize`、`/oauth/token`。新登录身份验证通过后先加密保存；模型目录暂时失败会显示「目录待恢复」并保留旧活动账号，直接点击新账号即可切换并重试目录，无需重复登录。模型目录由 Registry 的按需 alarm 请求，使用 DO 自身的执行上下文；不固定出口 IP 或国家。管理台只显示 HTTP 状态、错误分类和请求标识，不显示上游正文或凭据。请独立登录 Joule，不复制正在使用的 Codex CLI / 桌面端凭据，以免多端争用轮换令牌。实现位于 `src/models/` 与 `src/admin/routes.ts`（`GET /admin/model/oauth/codex/helper.mjs`）。

点击「刷新」后，当前账号在 Codex 目录中可见的模型即可供管理台、主 agent 和子 agent 使用。上下文窗口、输入类型和推理能力取自目录，内置定义补充缺失字段。Codex 客户端协议版本固定在 `codex-protocol/package.json`，Dependabot 每周检查更新并提交 PR。这个独立清单只提供版本号，Worker 构建无需安装 CLI。验证协议更新时，应从账号目录选择型号并做一次真实推理。

## 订阅生图

DeepSeek、Gemini 和 GPT 的普通聊天、网页聊天都能通过 `codemode`（`media` 命名空间）调用同一个 `tools.generate_image`；工具独立解析当前 Codex 账号凭据，刷新仍经 Registry 串行租约。未完成原生登录时返回明确的登录提示，不会改用 API key 付费或自动切换对话模型。

工具参照 [Magpie 图片实现](https://github.com/yetone/magpie/blob/main/internal/gateway/draw.go) 直连 Codex 的 `/images/generations`，填写本会话图片路径（`r2://...` 或容器路径）时使用 `/images/edits`。协议模型为 `gpt-image-2`；实际可用性和额度由订阅后端决定。支持画幅、质量、透明背景与 PNG / JPEG / WebP。生成图片大小与同次编辑参考图总大小分别沿用媒体的 10MiB 上限；不额外启动容器、轮询任务或中转代理。

生成原图保存在当前会话的私有临时对象 `r2://.tmp/...` 中；模型收到路径引用，调用 `sendIM({text, attachments: [{path}], final: true})` 展示图片。网页入口默认只显示在网页（显式指定 `target` 时可发往授权 QQ 会话），QQ 入口复用既有图片投递。对话不重复保存 Base64；普通请求详情记录工具参数和结果引用，事件记录结果、耗时和脱敏错误，不将生图折算成对话 token 用量。

生成有额度副作用，标记为不可自动重放；连接中断、超时或保存失败时不自动重新生成。事件触发和子 agent 仍不开放该工具。真实可用性须在部署并完成新登录后验证：先执行一轮 GPT 工具调用，再分别用 DeepSeek、GPT 在网页生成图片，最后用已生成的资产测试编辑；QQ 发送另外由用户确认。

## 联网与外部工具

- **服务端联网搜索**：主 agent 和子 agent 使用当前模型的服务端搜索，GPT 走 ChatGPT 账号的 `web_search`，Gemini 走原生 `googleSearch`，DeepSeek Pro 走 Responses API 的 `web_search`，Flash 走 `deepseek_web_search`（未指定推理强度或设为 `none` 时自动开启 `low` 思考）。是否搜索由模型判断，管理台请求详情记录实际调用；后台提取与上下文压缩不启用搜索，`web_page` 仍可读取指定 URL。
- **MCP 与远程设备接入**：管理员在管理台「MCP」模块配置 MCP 服务、凭据与工具白名单（仅对 `trust: "trusted"` 回合开放；后台 `schedule` / `peer` 需在 `toolPolicy.background` 启用 `mcp_tools`，`sandboxed` 与 `readonly` 永久锁定禁止调用）。全局默认 MCP 限额位于 `src/mcp/config.ts`（`DEFAULT_MCP_LIMITS`），默认服务目录为空；升级不会覆盖已保存的服务。远程执行环境由各自服务提供，个人电脑与持久 VM 见 [Cua 设备接入](../docs/DEVICE-MCP.md)，Android 手机见 [Android ARC 配置](../docs/android-arc-setup.md)，临时 WSB 宿主机见 [Windows Sandbox](../docs/WINDOWS-MCP.md)；OAuth 登录、目录刷新、资源读取与子任务委派见 [云端功能与契约](../docs/CLOUD-PARITY.md#4-mcp-与子-agent-能力委派)。

CS2 Workshop 是外部项目。此仓库的 `scripts/workshop-local.*` 只维护连接它的本机 MCP 与 Cloudflare Tunnel；录制、合成、投稿和资源状态由 Workshop 自己管理，见 [本机接入](../docs/WORKSHOP-LOCAL.md)。

## 聊天、记忆与技能

单主会话 `ThreadDO("owner")` 保存聊天记录与线程摘要，全局 `MindDO`（`MIND` DO 绑定）统一保存 Joule 自我认知、主人画像、联系人图谱、分级记忆与外部收件箱；管理台列表展示 `owner` 主会话及其子任务，并在「记忆 → 记忆 / 大脑」管理统一记忆与跨通道条目。后台维护负责摘要、保留期与记忆整理。

技能在 Registry 存储，目录只向模型提供名称与描述，正文通过 `read_skill` 按需读取，并在主人工作区中经 `skill_inspect` 与 `skill_publish` 检查和双版本 CAS 发布，见 [云端功能与契约](../docs/CLOUD-PARITY.md#3-私有媒体持久工作区与-code-mode-文件环境)。

## 定时、事件与子任务

ScheduleDO 管理定时规则、下次触发和运行状态；EventsDO 管理外部事件（Gmail、Outlook、GitHub App 与 Joule 邮箱）的来源、游标、预算与投递。Gmail 由 Worker 直接调用 OAuth / Gmail / Pub/Sub API，不运行本机 Gmail 侧车。

每 5 分钟的触发用于外部事件兜底；每日 UTC 19:30（北京时间 03:30）执行聊天摘要、记忆整理与保留清理。维护任务由 `src/maintenance/` 分段处理。

子任务使用独立 SubagentDO，并保存派出者身份与父线程状态；MCP、技能和工作区权限在使用时重新检查。Cloudflare 子任务默认继承父线程工作区（同一 `sandboxId` 非分支挂载共享文件与串行队列）。对于已切换为 `layerfs` 的工作区，主会话可传入 `sandbox="branch"`（支持 `sandboxPlacement="shared"` 同容器 `/workspaces/m/<hash>` 多挂载并发或 `"isolated"` 独立容器绑定同 Store 分支）或 `sandbox="snapshot"`（只读固定提交快照）在同一 Store 上并行开发或审阅，并通过 `subagent` 的 `diff` / `merge` / `reclaim` 动作检视差异、三方合并与安全回收。回收时传单个 `id` 或用 `ids` 按序处理 1 至 16 个不同子任务，逐项返回结果和耗时。完全独立的工作区仍可传 `sandbox="isolated"` 或 `sandboxId`。传 `mcpTools` 可以把子任务的 MCP 工具收窄到指定服务和原始工具名。当前配额与身份规则以 [云端功能与契约](../docs/CLOUD-PARITY.md) 为准。

## 编码沙箱与持久文件

`sandbox/Dockerfile` 与 `sandbox/Dockerfile.layerfs` 属于当前 Cloudflare 部署：前者为默认 `scratch` 模式，后者额外集成 LayerFS FUSE 客户端（仅在工作区切换或创建为 `layerfs` 时使用）。SandboxDO 按需启动容器，通过原生 `container.exec` 调用 `/opt/sandbox/runtime.mjs`，并经 `@cloudflare/sandbox` 的 `Files`（`sandbox-shim`）操作文件；执行命令的用户为 sandbox（uid 1000）。`bash` 默认 60 秒、最长 120 秒（子任务委派最长同样 120 秒），容器内单流缓冲保留末尾 64 KiB，返回模型的合并输出上限为 48 KiB。镜像含 Python、Node、Git 和 curl，具体版本及软件以 Dockerfile 为准；`scratch` 容器规格可通过 `SANDBOX_SCRATCH_INSTANCE` 或「诊断 → 配额」在 `lite` 与 `basic` 间切换，LayerFS 卸载与提交恢复边界见 [云端功能与契约](../docs/CLOUD-PARITY.md#32-沙箱工作区与持久文件)。

主人可以在 Code Mode 中调用 `sandbox_list({})` 查看默认工作区 ID 和已分配资源，用 `sandbox_create({label?,storage?})` 创建新的独立工作区（`scratch` 为 48 小时 `/scratch`，`layerfs` 为永久 `/workspace`），任务完成后用 `sandbox_delete({sandboxId})` 回收释放配额；管理台「沙箱」模块也可直接切换沙箱工作区与存储模式、清空 `/scratch`、触发 LayerFS 存储回收或执行「重置 LayerFS 存储」（清空旧存储对象并切换至新 `storeKey`，同时保留 `r2://` 持久文件），并在线预览、编辑或上传 `r2://home/` 持久文件。

容器的 `/scratch` 是 `scratch` 模式下 48 小时 TTL 的临时工作台，停止容器时通过 `DirectoryBackup` 将非缓存内容（上限 32 MiB / 5,000 文件，不含符号链接）压缩备份至 R2，重启时恢复。切换为 `layerfs` 模式后，工作区永久持久化于 `/workspace` 且无 48 小时自动过期，受 R2 前缀与 `LAYERFS_MAX_BYTES` 上限保护。每次工作区写操作或 `bash` 后会调用 `layerfsCommit` 检查并按需提交至 `layerfs-store-worker`，区分实际提交、无变更、未调用、失败与结果未知五态，并在管理台展示最近冷启动与热调用有界分段计时，详见 [LayerFS 提交状态与分段计时](../docs/ADMIN-CONSOLE.md#layerfs-提交状态与分段计时)。`/out` 中的交付物在命令正常退出后自动导出至 7 天 `r2://.tmp/...`；`r2://home/...` 跨模式长期保留（单文件上限 10 MiB）。存储版本兼容与旧对象切换步骤见 [LayerFS 存储服务与升级条件](../docs/DEPLOY.md#layerfs-存储服务与升级条件)，完整协议见 [云端功能与契约](../docs/CLOUD-PARITY.md#32-沙箱工作区与持久文件)。

本地测试配置不启动 Cloudflare 容器。`test/sandbox-*.node.mjs` 在普通 Node 环境测试运行时脚本与文件操作；workerd 测试使用沙箱接口替身。Worker dry-run 不验证远端容器构建。

## 验证

从仓库根运行 `npm run check`，由 `scripts/run-check.mjs` 先构建管理台资源与 `runner` 产物，再并行执行：

1. `workers`（服务端与浏览器端）与 `runner` 的 TypeScript 类型检查。
2. `npm run test:ci`（仓库脚本单测、测试卫生门禁与循环依赖检查）。
3. `vitest run`，覆盖 `node` 池纯逻辑（含管理台会话与同步状态机）与 `workers` 池 Worker / DO 业务与权限（本机按 CPU 自适应 2～6 并发，可用 `VITEST_MAX_WORKERS` 覆盖，CI 3 并发）。
4. `npm run test:node`，运行 `workers/test/*.node.mjs`（部署配置、沙箱脚本与登录助手等）与 `runner` 测试；管理台界面交互统一在本地 `workerd` 与 Chromium 套件（`npm run test:admin-ui`）中验证。
5. Wrangler 默认开发配置（`wrangler.jsonc`）与 `tail-consumer` 的 dry-run 打包检查，不发布容器。

`vitest.config.ts` 通过 `@cloudflare/vitest-plugin`（`wrangler.test.jsonc`）运行 `workers` 池以匹配部署兼容日期。锁文件中的运行时版本保持原样；更换测试工具版本需要单独验证。CI 使用 Ubuntu 与 Node.js 24。
