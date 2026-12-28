# Cloudflare 部署与验证

唯一应用部署目录是 `workers/`。旧常驻 Node 服务、Docker Compose、Datasette 和 Gmail 侧车的部署方式已移除。

## 本地准备

安装 Node.js 24+，在仓库根运行：

```sh
npm run install:workers
npm run check
```

根目录没有运行依赖；不需要安装根目录旧 lockfile 中的包。`npm run install:workers` 会分别安装 Workers 与 runner 的固定依赖。`npm run build` 先构建 `runner` 的 guest 执行器、WSB 启动助手与 Cua 反向桥，再执行主 Worker（`--containers-rollout=none`）与 `tail-consumer` 的 Wrangler dry-run，只验证 Worker 打包，不发布也不构建镜像。

公共基础配置位于 `workers/wrangler.jsonc`，默认仅供本地开发与 dry-run，不指向维护者的域名、R2 桶或 Gmail 项目。DO 绑定与全部迁移、定时触发和沙箱镜像只在这一份配置维护。`workers/wrangler.test.jsonc` 用于隔离测试。不要删除已上线的 DO migration 历史，包括已经删除的类。

部署必须显式选择档案。复制 `workers/deployments/example.json` 为被 Git 忽略的 `my.local.json`，填写自己的 Worker 名称、PUBLIC_ORIGIN、routes 和 R2 桶；可在 vars 中补 Gmail 推送配置，生产也可配置可选 `tail_consumers`。`production.json` 只描述本仓库既有生产实例，CI 显式选择它，既有 Worker、R2 和 DO 数据身份保持不变。新部署不能直接沿用该档案。

正式部署会为档案中的 PUBLIC_ORIGIN 登记或复用 Cloudflare 私有 OAuth 客户端。首次登记需提供部署账户的 `CLOUDFLARE_ACCOUNT_ID` 和含 OAuth Clients Write 权限的 `CLOUDFLARE_API_TOKEN`。已登记的实例可以把公开的 `DEVICE_CLOUDFLARE_OAUTH_CLIENT_ID` 固定在档案 vars 中，后续发布可使用日常部署权限。生成的 `workers/wrangler.deploy.json` 含本次使用的 client ID。实例主人上线后在「MCP → Cloudflare」授权账户。保留原 OAuth 回调 `/admin/devices/cloudflare/callback` 供既有客户端使用。主人会话可查询授权范围内的 DNS、Tunnel、Workers 与 R2 摘要。创建 DNS 记录、R2 桶或清缓存由主人在管理台逐项批准。

`npm run deploy -- deployments/my.local.json` 会合并基础配置生成被 Git 忽略的 `workers/wrangler.deploy.json`，然后调用 Wrangler。漏填档案或保留示例域名会在联网前失败。不要手改生成文件或删迁移。

实际部署编码沙箱需要可用的 Docker；这是构建 Cloudflare coding 镜像的依赖，不是恢复旧 Docker Compose 服务。

## 启用 Joule 邮箱

1. 在 Cloudflare Email Service 为选定域名接入 Email Routing 和 Email Sending，并按控制台提示验证 DNS。已有其他邮箱服务的域名应先核对 MX 记录。[接入收信](https://developers.cloudflare.com/email-service/get-started/route-emails/) · [接入发信](https://developers.cloudflare.com/email-service/get-started/send-emails/)
2. 在 GitHub 的 `workers` 部署环境设置变量 `MAIL_DOMAIN`（例如 `mail.example.com`）和 `MAIL_ZONE_ID`（所属 DNS 区域的 ID）。本地部署也可在部署档案的 `vars` 中填写。部署脚本根据实际 Worker 名称配置路由目标，并添加 `MAILER` 发信绑定。
3. 创建仅限目标 Zone、具有 **Email Routing Rules Write** 权限的 API 令牌，在 Joule Worker 的 Secrets 中保存为 `MAIL_ROUTING_TOKEN`。此令牌用于管理员点击创建时登记精确地址规则。[路由 API](https://developers.cloudflare.com/api/resources/email_routing/subresources/rules/methods/create/)
4. 完成部署后，进入「事件源 → Joule 邮箱」，填写邮箱前缀并点击「+」创建邮箱。之后每个新地址均在此创建。Workers Free 可主动发给账号内已验证的目的地址，主动发给其他收件人需要 Workers Paid。[套餐说明](https://developers.cloudflare.com/email-service/platform/pricing/)

## 连接主人的 Outlook 邮箱

1. 在 Microsoft Entra 的「应用注册」中新建应用。若选择「任何组织目录中的账户和个人 Microsoft 账户」，使用默认登录入口即可。若选择仅个人 Microsoft 账户（Outlook.com 或 Hotmail），将 Worker 的 `OUTLOOK_TENANT_ID` 设为 `consumers`；组织单租户应用则填该组织的目录（租户）ID。在「身份验证」添加 **Web** 平台，重定向 URI 精确填写 `https://<PUBLIC_ORIGIN 的主机名>/admin/`，保留末尾斜杠。使用授权码流程与 PKCE。[注册应用](https://learn.microsoft.com/entra/identity-platform/quickstart-register-app)
2. 在「API 权限」选择 Microsoft Graph **委托权限**。申请 `User.Read` 核验本人邮箱、`Mail.Read` 读取收件箱、`Mail.Send` 从本人地址发送；登录时还会请求 `offline_access` 以便后台续期。组织禁用了用户同意时，由租户管理员批准。此集成绑定一个主人邮箱。[Graph 权限](https://learn.microsoft.com/graph/permissions-reference)
3. 在「证书和密码」创建客户端密码。对目标 Worker 分别执行 `npx wrangler secret put OUTLOOK_CLIENT_ID --config wrangler.deploy.json` 和 `npx wrangler secret put OUTLOOK_CLIENT_SECRET --config wrangler.deploy.json`，按提示粘贴应用程序（客户端）ID 和密码的**值**。需要指定登录入口时，同样用 `wrangler secret put OUTLOOK_TENANT_ID --config wrangler.deploy.json` 设置。沿用当前 `OAUTH_STORE_KEY`。应用凭据齐全后，「事件源 → 来源」显示 Outlook。
4. 点击「连接 Outlook」，用希望作为发件人的账号登录并同意授权。返回管理台核对显示的发件地址。令牌加密保存在 EventsDO，重新授权限于最初绑定的账号。

首次同步按绑定时间忽略历史邮件；已有 Cron 每五分钟拉取收件箱增量。可以在主人私聊中让 Joule 使用 Outlook 地址发新邮件，或回复最近提醒中的原件。暂停事件来源只暂停收信分诊。发信结果为「已受理」表示 Microsoft 已接受提交；已受理回执保留 30 天。结果待核实的发送标识会继续保留，请先查该账号的「已发送邮件」。授权失效时，管理台会标记降级，并按主人告警设置投递提醒；重新授权后自动关闭对应告警。[增量同步](https://learn.microsoft.com/graph/delta-query-messages) · [Graph 发信](https://learn.microsoft.com/graph/api/user-sendmail)

## 凭据与 NapCat

私有配置不进入 Git。`.env.example` 只列上传脚本使用的配置名；真实 `.env`、`secrets/` 继续由 Git 忽略。

- 管理台登录使用 `ADMIN_TOKEN`，加密保存 OAuth 凭据使用 `OAUTH_STORE_KEY`。
- 接入 QQ 时配置 `NAPCAT_TOKEN` 和 `QQ_OWNER`。两项都留空且无连接时，管理台显示「IM 未配置」，QQ 通道不影响整体健康状态。
- 模型：DeepSeek 使用 `DEEPSEEK_API_KEY`（`workers/scripts/put-secrets.sh` 从 `.env` 读取 `DEEPSEEK_APIKEY` 上传），Gemini 使用 `GEMINI_API_KEY`；ChatGPT 订阅在管理台用一次性本机助手完成 Codex 原生授权。流程与诊断见 [模型与 ChatGPT 登录](#模型与-chatgpt-登录)。
- Gmail：按需提供 `GMAIL_CLIENT_ID`、`GMAIL_CLIENT_SECRET`、`GMAIL_REFRESH_TOKEN`，推送来源配置在 Wrangler vars。
- LayerFS 持久化工作区（云端编码沙箱必需）：部署绑定相同 R2 桶的 `layerfs-store-worker` 并在 `deployments/<档案>.json` 的 `services` 中绑定 `LAYERFS_STORE`，同时配置相同口令 `LAYERFS_STORE_TOKEN`（与 `layerfs-store-worker` 的 `LAYERFS_AUTH_TOKEN` 一致）及 `LAYERFS_SIGNING_KEY`；单工作区存储上限默认 1 GiB，可通过 `LAYERFS_MAX_BYTES` 调整。版本配套与旧对象升级边界见 [LayerFS 存储服务与升级条件](#layerfs-存储服务与升级条件)。
- 工作区生命周期与实验对照开关（可选）：可在 `deployments/<档案>.json` 的 `vars` 中配置 `SANDBOX_KEEPALIVE_ENABLED`（设为 `"true"` 或 `"1"` 开启活动延长保温）、`SANDBOX_PREWARM_ENABLED`（设为 `"true"` 或 `"1"` 开启模型推理期定向预启动）及 `SANDBOX_INLINE_COMMIT`（设为 `"0"` 或 `"false"` 时切回 `exec` 与独立 `layerfsCommit` 双调用，默认开启单次内联提交）；以上配置均可通过管理台「诊断 → 配额」动态覆盖，策略口径见 [云端功能与契约](CLOUD-PARITY.md#32-沙箱工作区与持久文件)。
- MCP：默认服务目录为空，全局限额位于 `workers/src/mcp/config.ts`（`DEFAULT_MCP_LIMITS`）。已有 Registry 中保存的服务与凭据不会被新部署覆盖；新实例通过主人会话或管理台接入，Token 加密保存在 Registry，无需逐个上传 Cloudflare Secret。见 [动态 MCP 接入](MCP-SETUP.md)。

批量上传脚本会校验两项 QQ 配置。接入 QQ 时，在仓库根目录准备好 `.env` 和私有 `secrets/` 目录，使用 Bash、Node.js 和已登录的 Wrangler 执行 `bash workers/scripts/put-secrets.sh deployments/my.local.json`。脚本仅在本机密钥文件缺失时生成管理员口令和 OAuth 加密密钥，并通过标准输入上传。

未接入 QQ 时，在 `workers/` 目录执行 `node scripts/deploy.mjs deployments/my.local.json --prepare-only` 生成部署配置，核对 Worker 名称后用 `npx wrangler secret put <名称> --config wrangler.deploy.json` 逐项设置密钥。所有凭据操作都要显式指向同一档案。不要覆盖既有 `OAUTH_STORE_KEY`，否则已有凭据无法解密。

NapCat 独立运行，在其反向 WebSocket 客户端中配置 `wss://<Worker 域名>/onebot` 和相同的 `NAPCAT_TOKEN`。图片回传设置见 [云端功能与契约](CLOUD-PARITY.md#31-私有媒体与-napcat-附件回传)。仓库不再负责启动或重建 NapCat 容器。

## LayerFS 存储服务与升级条件

`layerfs-store-worker`（Durable Object 类 `LayerfsStoreDO`）与客户端同步逻辑位于独立仓库 [SPCDTS/layerfs](https://github.com/SPCDTS/layerfs)。Joule 本仓的 [LayerFS 沙箱镜像](../workers/sandbox/Dockerfile.layerfs) 默认构建参数校验并下载 `v2.0.0-cf.1` 发布包。部署或升级 LayerFS 时，沙箱镜像内置客户端须与目标环境 `layerfs-store-worker` 的提交或发布版本匹配。

- **旧存储对象升级边界**：由 `v2.0.0-cf.1`（提交 `dad89e87`）初始化的存储对象在 `"commit"` 表中使用 `author` 列，历史 `change_log` 与 R2 快照中也保存 `"author"` 字段，新版（例如 `SPCDTS/layerfs` 提交 `b948a70e`）则使用 `caller` 列，且两版均声明 `schema_version = 1`。`SPCDTS/layerfs` 不支持对旧存储对象执行原地升级。禁止用新版客户端或未带旧表结构的 `layerfs-store-worker` 直接接入由 `v2.0.0-cf.1` 初始化的旧 `LayerfsStoreDO` 实例。
- **存量工作区迁移步骤**：从 `v2.0.0-cf.1` 升级至新版客户端与 `layerfs-store-worker` 时，应先一次性导出文件，再切换全新存储实例并重建工作区：
  1. **导出需要保留的文件**：在旧版本环境中，将 `/workspace` 内需要保留的文件通过 `write` 或 `file_copy` 写入 `r2://home/...` 持久存储，或从管理台「沙箱」下载到本地。
  2. **回收隔离沙箱并重置既有 LayerFS 存储**：先删除非默认临时或隔离 LayerFS 沙箱（在管理台「沙箱」删除隔离池或调用 `sandbox_delete`，`SandboxDO.purge()` 会清理旧 R2 前缀并轮转 `store_epoch`）。对于默认工作区或需要保留工作区 ID 与 `r2://` 持久文件的既有 `layerfs` 沙箱，确认没有运行中子任务或未回收分支与快照后，在管理台「沙箱」点击「重置 LayerFS 存储」并确认（对应 `POST /admin/threads/:thread/workspace/reset-layerfs`）。该操作会卸载并销毁容器、清空旧 `storeKey` 下的 LayerFS 对象与提交历史、保留 `r2://` 持久文件，并将 `store_epoch` 加 1 以切换到全新的 `storeKey` 与独立 `LayerfsStoreDO` 实例。如需彻底更换外部存储服务实例，也可同步修改 `deployments/<档案>.json` 中绑定的 `layerfs-store-worker` Worker 服务名或使用独立前缀。
  3. **升级服务端与沙箱镜像**：部署新版 `layerfs-store-worker` 与配套版本的 LayerFS 沙箱容器镜像。
  4. **初始化新存储实例并导入文件**：升级完成后首次读写 `/workspace` 时会在新 `storeKey` 上按新版 `caller` 表结构初始化全新 `LayerfsStoreDO` 实例。随后通过 `file_copy` 或管理台「沙箱」上传将此前导出的文件写回 `/workspace`。
- **新建工作区与回滚边界**：在空 R2 前缀和尚未初始化的 `LayerfsStoreDO` 存储对象上，可直接配套部署新版客户端镜像与同提交 `layerfs-store-worker`。一旦新版客户端开始写入新 `storeKey`，不可再将 `layerfs-store-worker` 或客户端降级回 `v2.0.0-cf.1` 继续读写同一存储对象。需要保留独立验证或回退路径时，应创建新的隔离工作区或绑定独立的测试存储服务与测试 R2 桶。

## 发布

仅在用户明确授权发布时执行。GitHub 仓库配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`，部署 job 使用 `workers` environment。

- 代码变更时，PR 和 main 的 CI 拆分为并行 `workers checks`（含 `typecheck`、`deploy/cua/ci` Python 单测、`test:ci`、Vitest `node` 池、`eval` 冒烟、`test:node` 及 `build`）、`browser e2e on local workerd`（运行 `npm run e2e:local` 与生产只读守卫自检）与 2-shard `workers tests`（含耗时预算汇总）；runner 或 CI 改动还会在 Windows 上运行 WSB runner 测试；纯文档改动（`docs/` 与根目录 4 个说明文件）跳过 `workers` 与浏览器检查。合并必需的 `workers check` 汇总相关检查结果。
- 合并涉及代码的 PR 到 `main` 会启动 [release window](../.github/workflows/release-window.yml)。若当前没有在途的 `main` 发布（即 `ci` 在 `main` 上的 `workflow_dispatch` 运行均已结束），则立即派发 [ci](../.github/workflows/ci.yml)；若已有在途 `main` 发布，则从该推送的工作流创建时起计时 10 分钟合批，期间的新合并不延长窗口。纯文档推送不触发发布，也不单独发布 VPS。窗口任务只在 `main` 运行，通过临时 `GITHUB_TOKEN` 的 `actions: write` 权限派发 [ci](../.github/workflows/ci.yml)，无需额外令牌。
- 立即派发或窗口到期后，由 GitHub 在派发时固定当时的 `main` SHA。队列延迟可能推迟实际派发。已包含在此前候选中的推送直接跳过，包括候选检查失败的情况。新推送进入下一批。同一时间只运行一条主干发布流程，繁忙时保留最新待发布批次。
- 每批运行完整 CI，包括 Windows 检查。`workers check`（已含本地 `workerd` 浏览器验收）通过后调用 [staging e2e](../.github/workflows/staging-e2e.yml)，并行运行合成评测和 LayerFS 预构建，两项均成功后部署至独立的测试环境并执行 `npm run e2e:staging`。远端测试环境验收成功且回传的提交号与候选一致，才会先发布 Tail Consumer、再发布生产 Worker 和沙箱、核对 [Cua VPS](../deploy/cua/README.md#通过-github-actions-发布反向桥)，最后运行零写副作用的 `npm run e2e:prod` 只读生产验收。两个环境按同一 Joule 提交分别构建，资源和 LayerFS 版本按各自档案选择。
- **紧急发布或失败重试**。在「Actions」选择「ci」和 `main`，点击「Run workflow」。只跳过等待，保留所有检查。自动窗口会识别已经派发的提交。失败时查看「ci」里的失败步骤和验收报告，修复后合并新 PR 或在 `main` 重新派发。禁止直推主干，合并 PR 仍需发布授权。
- 手动发布在 `workers/` 运行 `npm run deploy -- deployments/my.local.json --var JOULE_COMMIT:<已批准的提交号>`；检查待发布差异和目标账号，不上传私有本机目录。

## 上线核对

管理台状态与记忆配置直接读取各权威 DO，用量趋势与请求明细从 `RequestsDO` 读取；详见 [架构与运行设计](ARCHITECTURE.md#42-职责分离与遥测写入)。

公开 `/healthz` 只返回 `{ "ok": true }`，不读取 DO，也不代表 QQ 或模型可用。携带 `Authorization: Bearer <ADMIN_TOKEN>` 读取 `/admin/health`，核对提交号、`overall` 和 `components` 中独立的 Worker / Bridge / 模型状态；详情查询成功返回 HTTP 200，依赖异常由各组件状态表达。登录 `/admin/` 检查请求统计、会话、MCP 与工作区，点击顶部状态胶囊打开「诊断」核对 Worker、QQ 和模型状态。部署成功不能代替模型实际可用性验证。真实 QQ 发送与邮件发送需要相应授权；常规自动测试使用模拟服务。

## 模型与 ChatGPT 登录

模型选择保存在 Registry，后续回合读取当前配置。DeepSeek 使用 `DEEPSEEK_API_KEY`，Gemini 使用 `GEMINI_API_KEY`。Gemini 默认内置 `@earendil-works/pi-ai` 目录；在管理台「模型」点击「刷新 Gemini」（调用 `POST /admin/model/providers/google/catalog`）会使用 `GEMINI_API_KEY` 通过 `x-goog-api-key` 请求 Google `GET /v1beta/models`，筛选可用对话模型并与内置目录合并后持久化到 Registry（`.github/dependabot.yml` 每周检查 `workers/codex-protocol` 与 `workers/` 下 `@earendil-works/*` 分组依赖更新）。ChatGPT 订阅使用 Codex 原生 OAuth（provider id `openai-codex`），推理走 `chatgpt.com/backend-api/codex/responses` 并复用 pi-ai 的 Codex SSE 适配：

1. 在管理台「模型」中添加账号或选择已有账号，开始授权。
2. 下载本机助手，用 Node.js 24+ 执行页面给出的命令并输入一次性配对码（10 分钟有效，单次使用）。
3. 助手监听 `127.0.0.1:1455`（固定回调 `http://localhost:1455/auth/callback`），完成交换后经 HTTPS 提交凭据并退出；该端口须空闲。
4. 回到管理台刷新状态和模型目录。首次真实推理成功前，不能仅凭“已登录”判定推理恢复。

账号注册与稳定 host id 保存在 Registry，凭据使用 `OAUTH_STORE_KEY` 加密；本机助手不保存令牌文件，页面不会收到访问令牌。Thread 经 Registry 租锁串行续期，切换账号不会把旧请求的续期结果写给新账号。新登录验证通过后若目录暂时失败，会显示「目录待恢复」并保留旧活动账号，直接点击新账号即可重试目录。请独立登录 Joule，不复制正在使用的 Codex CLI 或桌面端凭据。实现位于 `workers/src/models/` 与 `workers/src/admin/routes.ts`（`GET /admin/model/oauth/codex/helper.mjs`）；Codex 客户端协议版本固定在 `workers/codex-protocol/package.json`（Dependabot 每周检查更新）。

## ChatGPT 刷新故障排查

管理台的登录状态来自账号凭据元数据，不会为了读取状态发起 OAuth 请求：

- “凭据有效”：access token 距到期超过 5 分钟，且没有未恢复的刷新故障。
- “目录待恢复”：账号已通过授权验证并保存，但拉取模型目录暂时失败（保留旧活动账号，切换选中即可重试目录）。
- “到期待刷新”：已进入 pi-ai 的 5 分钟刷新窗口，下次模型请求会尝试刷新；这不等同于授权失效。
- “刷新失败”：最近一次刷新失败，但尚无需要重新授权的明确证据。
- “需重授权”：上游返回 `invalid_grant`、`invalid_client`、`unauthorized_client`、`refresh_token_reused`、`refresh_token_expired` 或 `refresh_token_invalidated` 等明确拒绝凭据的 OAuth 错误码（其余如缺少订阅权限归为“刷新失败”）。

点击「刷新」可以验证现有凭据及刷新路径，不会发起模型生成或 QQ 发送。失败时弹出错误码与 HTTP 状态提示，完整脱敏诊断字段（HTTP 状态、已知 OAuth 错误码、响应类型、请求 ID 和 Cloudflare Ray）保存在接口响应 `diagnostic`、`RegistryDO` 账号元数据与 `model_oauth_refresh_failed` 日志中；重新加载模型面板后展示最新账号状态，凭据保留以便临时故障后重试。重新授权或刷新成功会清除旧故障。

模型请求列表保留相同的脱敏诊断；Workers 日志事件名是 model_oauth_refresh_failed。账号状态保存在 Registry 的凭据元数据中，DO 重启后仍可读取；跨会话失败按当时的账号和凭据版本写回，不影响后来切换或更新的账号。错误正文、错误描述、认证头和令牌均不写日志；未知错误码显示为 unrecognized。

HTTP 403 的 HTML 响应和 Cloudflare challenge 属于接入失败证据，不能据此断言 refresh token 已失效；429、5xx、网络错误和超时同样不应直接要求重新授权。模型健康检查会暴露待刷新或失败状态，但不会阻止下一次正常请求尝试恢复。读取模型目录失败时，已经刷新并轮换的令牌仍会保存。

## 本地旧文件

代码清理不删除既有 `data/`、`workspace/`、`napcat/`、`secrets/` 或其他 worktree。老 worktree 可能通过目录链接共享根 node_modules，不能直接递归删除这份共享缓存。新 checkout 安装 `workers/` 和 `runner/` 各自的依赖；不能共享其他 worktree 的 node_modules。

旧设备的收据、Tunnel/DNS、登录任务和本地凭据需在切换时分别核对。部署新版前先结清旧任务，再撤销设备并清理专用云资源。[设备清退与验收](DEVICE-MCP.md#从旧设备服务切换)

Windows Sandbox 沿用原 Windows MCP 服务与任务账本。[WSB 配置](WINDOWS-MCP.md) Cloudflare 资源由 v12 DO class rename 保留，部署时必须连同迁移发布。

## 线上测试环境

常规发布只使用 `main`。PR 在 GitHub 运行器上验证，不部署。测试环境支持手动部署受信任的实验分支，实验不会触发生产发布。

1. 压测前在「Settings」→「Environments」→「joule-staging」的「Environment variables」将 `STAGING_PAUSED` 设为 `true`。等待在途部署结束。后续发布会在写入测试环境前停止，生产保持原版本。
2. 在「Actions」→「staging e2e」选择包含本工作流的受信分支，点击「Run workflow」。手动和自动部署共用同一把并发锁。不要再推送到保留旧工作流的历史 `staging` 分支。
3. 压测结束后删除变量或设为 `false`。若有积压变更，在 `main` 手动运行「ci」一次即可。清除变量本身不会触发部署。

| 测试资源 | 用途 |
| --- | --- |
| `joule-staging.spcdts.dev` | 测试入口，管理台路径为 `/admin/` |
| `joule-staging` | 独立 Worker，使用自己的 Durable Object 命名空间和沙箱容器 |
| `joule-staging-assets` | 独立 R2 桶，部署时检查并在缺失时创建 |
| `joule-staging-layerfs-store` | 测试存储服务与沙箱客户端使用同一提交 [SPCDTS/layerfs@a6c64995](https://github.com/SPCDTS/layerfs/commit/a6c6499591f57085d6ba4274e0d1d6b13ec7b4b8)。生产仍使用校验过的 `v2.0.0-cf.1` |
| GitHub Environment「joule-staging」 | 保存测试部署和浏览器登录所需的密钥 |

在「Settings」→「Environments」创建「joule-staging」，仅允许 `main` 和可信的实验分支。工作流会执行所选分支的部署脚本。Cloudflare 两项凭据由仓库提供，测试专用密钥放在该环境中。[复用工作流](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)要求调用方逐项传递密钥名。主干工作流显式传递下列六项，部署作业优先读取同名环境密钥。传名和配置非空值是两项独立检查，使用 ChatGPT 订阅时仍可省略 DeepSeek 的值。

| Secret | 内容 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 托管测试 Worker 的账户 ID |
| `CLOUDFLARE_API_TOKEN` | 可在目标账户发布 Workers、容器，读写测试 R2 桶，并在目标 zone 绑定自定义域名的令牌 |
| `STAGING_LAYERFS_STORE_TOKEN` | 与测试存储服务一致的独立口令 |
| `STAGING_LAYERFS_SIGNING_KEY` | 测试专用签名密钥，不能与口令相同 |
| `STAGING_ADMIN_TOKEN` | 主干发布必需。缺失时停止发布并保留原口令。仅单独运行「staging e2e」时允许缺省，此时随机生成的临时口令会替换原值，仅供本次浏览器验收 |
| `STAGING_DEEPSEEK_API_KEY` | 使用 DeepSeek 时提供的测试专用密钥。通过 ChatGPT 订阅验收时可以留空 |

Joule 工作流只构建沙箱客户端。升级测试环境时，先从[构建脚本指定的提交](../workers/scripts/staging-layerfs.mjs) 单独发布 `cloudflare/worker` 到 `joule-staging-layerfs-store`，保留原有的 `LAYERFS_AUTH_TOKEN` 和 `LayerfsStoreDO`，将 `PACKS_BUCKET` 绑定到 `joule-staging-assets`。再运行「staging e2e」验证部署。

从 `b948a70e` 升级到 `a6c64995` 时，新服务同时写入 NDJSON 和二进制快照。客户端请求二进制快照时，服务仍能从已有的 NDJSON 快照恢复。这条升级路径无需重置存储，不适用于生产的 `v2.0.0-cf.1`。

测试环境使用固定提交的 Linux amd64 客户端和守护进程。工作流按[预构建脚本](../workers/scripts/staging-layerfs.mjs)和[镜像构建文件](../workers/sandbox/Dockerfile.layerfs)的内容缓存这两个文件、提交号和摘要。首次运行、构建输入变化或缓存失效时，按指定 Rust 工具链和锁文件从源码编译。普通 Joule 提交可复用已校验的缓存。更新 fork 时同时核对测试存储服务的提交。生产继续校验并下载发布包。

预构建任务没有部署密钥。它检查架构、提交号和 SHA-256 摘要，将产物上传为 `staging-layerfs-<运行尝试号>`，保留七天。部署任务只读取本次工作流指定的产物，用任务输出 `STAGING_LAYERFS_DIGEST` 重新校验，校验失败即停止。该值无需手工配置。缓存损坏时，删除对应的 `staging-layerfs-linux-amd64-` 缓存条目后重新运行。产物已过期时须连同预构建任务一起重跑。直接从本机部署且未传入该变量时，测试镜像仍从固定提交编译。

账户须已启用 R2、Containers，并托管测试域名所在的 zone。部署入口为 `node workers/scripts/deploy-staging.mjs`，使用仓库中的测试档案，构建并发布沙箱镜像。该入口下发管理口令，有测试模型密钥时一并设置。

线上验收使用测试环境当前选用的模型，会消耗该账号的额度。使用 ChatGPT 订阅时，先为测试 Worker 单独配置 `OAUTH_STORE_KEY`，再从测试管理台按[模型与 ChatGPT 登录](#模型与-chatgpt-登录)完成授权并选择模型。部署脚本不生成此密钥。已有实例请保留原值，否则已保存的凭据将无法解密。模型不可用时，对话与容器交付用例会失败，其余用例照常验证。

测试环境默认不接入 QQ。`NAPCAT_TOKEN` 和 `QQ_OWNER` 均为空且无连接时，健康报告中的 `components.bridge` 为 `unconfigured`。邮箱、设备和 GitHub App 的真实账户接入另行配置。恢复旧版本时，可在专用分支用常规回退提交重新发布，再核对浏览器报告。若在测试环境验证新版 LayerFS 镜像与存储服务，须遵循 [LayerFS 存储服务与升级条件](#layerfs-存储服务与升级条件) 中的新建对象隔离与回滚边界。

已有部署可独立复验。把要核对的部署 SHA 写入 `JOULE_E2E_COMMIT`，在本机环境提供 `STAGING_ADMIN_TOKEN` 后运行 `npm run e2e:staging` 复验测试环境；或提供可选的 `PROD_ADMIN_TOKEN`（要求必须通过受保护探针时加 `JOULE_E2E_REQUIRE_AUTH=1`）运行 `npm run e2e:prod` 对生产环境执行只读核验。浏览器依赖与覆盖范围见[端到端验证](EVAL.md#浏览器端到端验证)。
