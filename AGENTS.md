# Joule 仓库协作指南

Joule 是运行在 Cloudflare Workers 与 Durable Objects 上的单主人 Personal Agent；本文件提供所有 Agent 共享的仓库边界、命令与硬红线，详细流程与测试原理解析见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 仓库地图（顶层边界）

| 目录 | 职责与边界 |
| --- | --- |
| `workers/` | 主应用（独立 `package-lock.json`）：`src/` 服务端与 DO、`browser/` 管理台前端、`sandbox/Dockerfile*` 线上编码沙箱镜像、`device/` 设备配对脚本、`evals/` 离线评测、`tail-consumer/` 独立日志 Worker、`test/` 双池测试 |
| `site/` | 公开 Landing Page（`index.html`、`landing.ts/css`），由 `workers/scripts/build-admin.mjs` 与 `workers/browser/` 一并打包 |
| `runner/` | Windows 宿主机 WSB 临时环境与 Cua 反向 MCP 桥（独立 `package-lock.json`） |
| `e2e/` | Playwright 浏览器与渠道验收套件（独立 `package-lock.json`） |
| `deploy/cua/` | Cua 控制机（VPS）systemd、Caddyfile 与自动发布脚本 |
| `skills/` | 可独立挂载到外部编码 Agent 的配套 Skill 与零依赖脚本（如 `skills/joule-peer/`） |
| `scripts/` | 仓库级工具与门禁（`run-check.mjs`、`ci-scope.mjs`、`check-test-hygiene.mjs`、`check-import-cycles.mjs`、`wt.ps1`、`workshop-local.*`） |
| `docs/` | 架构、契约、接入与运维文档（含 `docs/assets/` 深/浅双色架构图） |

- **禁止手改的生成物**：`workers/src/admin/app.generated.ts`、`workers/public/`、`workers/wrangler.deploy.json`、`workers/sandbox/layerfs-prebuilt/`。
- **禁止清理、提交或上传的本机数据**：`.env`、`secrets/`、`data/`、`workspace/`、`napcat/` 或真实执行环境数据。

## 常用命令

- **独立安装依赖**：每个 worktree 执行 `npm run install:workers`（安装 `workers/` 与 `runner/`）；改动管理台 UI 或浏览器 E2E 时另执行 `npm --prefix e2e ci`。不要共享或清理其他 worktree 的 `node_modules`。
- **定向验证**：单模块改动运行 `npm run typecheck` 与 `npm run test:related -- src/<文件>.ts`（路径相对 `workers/`）；改动管理台 UI 或交互路由时运行 `npm --prefix workers run test:admin-ui` 或 `npm run e2e:local`。
- **门禁与全量检查**：`npm run test:ci` 执行脚本单测、`scripts/check-test-hygiene.mjs` 与 `scripts/check-import-cycles.mjs`。涉及共享入口、DO 生命周期、构建/测试配置或跨模块改动时运行 `npm run check`；CI 对代码变更执行完整检查，不要求每次小改动在本地重复全套。

## 硬红线与架构不变量

- **DO 与运行安全**：不修改 `workers/wrangler.jsonc` 已上线的 DO 迁移历史；主/子 agent 的 `alarm()` 首行必须同步派发已准备好的模型请求；后台异步 RPC 须挂 `ctx.waitUntil()`；凭据与 PII 脱敏须先检测再截断。
- **线上资产与设备边界**：`workers/sandbox/Dockerfile` 与 `workers/sandbox/Dockerfile.layerfs` 属于线上编码沙箱镜像必须保留；`scripts/workshop-local.*` 仍用于连接外部 CS2 Workshop。退役设备接入时保留持久 VM 的工作区和项目盘；WSB 是独立的临时环境，其 session 关闭后销毁。
- **代码禁止写注释**：源码与测试文件一律禁止新增注释（包括行内注释、块注释与 JSDoc），通过清晰命名、类型定义与结构自解释；仅允许脚本首行 shebang 或编译器/检查器必需指令（如 `@ts-expect-error`、`// ci-timeout-exempt:`），不强制顺手清理未改动代码的历史注释。
- **测试分池与清理**：纯逻辑单测须登记到 `workers/test/projects.mjs` 的 `NODE_TESTS`；`workers` 池测试文件数上限为 `36`，禁止新建过程命名测试文件（如 `*-fix`、`*-review`、`*-pr<数字>`），同域测试追加到现有文件。自定义 `afterEach` 须依次关闭连接、调用 `reset()`、按需 `abortAllDurableObjects()`、最后 `vi.restoreAllMocks()`（原理见 [CONTRIBUTING.md](CONTRIBUTING.md#do-后台任务与跨用例竞态规避)）。容量与超时边界用批量预置或可注入小超时，测试针对真实行为并保持精简。

## 文档同步与表达

- **代码与文档同 PR 同步**：凡修改对外契约、默认限额、环境变量或密钥、HTTP 路由、工具名与参数、权限或审批默认策略、管理台导航与按钮文案、设备接入或 CI/构建流程，必须在同一 PR 中同步更新对应文档，不得留待后续补写：
  - 架构、入口路由与 DO 职责：`docs/ARCHITECTURE.md`、`README.md`
  - 资源预算、沙箱、Skill 状态、MCP 与子任务委派：`docs/CLOUD-PARITY.md`、`docs/MCP-SETUP.md`
  - 管理台分区、按钮文案、HTTP 接口与保留口径：`docs/ADMIN-CONSOLE.md`、`workers/README.md`
  - 记忆、技能早报、Agent 通信、附件诊断、GitHub、部署与密钥：`docs/MEMORY-SYSTEM.md`、`docs/NEWS-SKILL.md`、`docs/AGENT-COMMUNICATION.md`、`skills/joule-peer/SKILL.md`、`docs/ATTACHMENT-DIAGNOSTICS.md`、`docs/GITHUB-EVENTS.md`、`docs/DEPLOY.md`
  - 评测、CI 与协作流程：`docs/EVAL.md`、`CONTRIBUTING.md`
  - 设备与外部环境（Cua / Android ARC / WSB / Workshop）：`docs/DEVICE-MCP.md`、`deploy/cua/README.md`、`docs/android-arc-setup.md`、`docs/WINDOWS-MCP.md`、`docs/WORKSHOP-LOCAL.md`
  - 架构图同步：改动 `site/index.html` 的物理部署或事件循环图时，同步检查 `docs/assets/{deployment,event-loop}-{light,dark}.svg` 与 `README.md`（保持深/浅双色与 `<picture>` 浅色兜底）。
- **文档术语与表达一致**：中文说明采用中文正文；编辑已有文本前检查编码、BOM 和换行并原样保留。产品正文统一称 `Joule`（仅真实文件系统路径、systemd 单元与既有 Worker 名保留 `cs-agent`），产品定位统一称 `Personal Agent`（不用 `个人智能体控制面` 或 `个人智能体`，仅在管理或权限边界语境保留 `控制面`）；管理界面统一称 `管理台`（不用 `管理页` 或 `管理面板`），界面路径与按钮统一用 `「...」`；禁用营销套话、未定义内部缩写（如 `Harness`）、破折号连接句子与多层嵌套括号长句，保持一句一事，并核对跨文件相对路径与 `#anchor` 有效。

## 开发、提交与 PR 流程

- 在独立 worktree 和功能分支开发，分支按变更性质使用语义前缀（`feat/`、`fix/`、`docs/`、`refactor/`、`test/`、`chore/`、`ci/`）；主工作区仅用于读取和 `git pull --ff-only` 更新 main。
- 功能更新必须提交 PR，等待 `workers check` 成功后通过 GitHub 合并；禁止直推 main，不得用关闭 hook、强推或 API 更新分支绕过此流程。合并含代码的 PR 到 main 会在空闲时立即派发发布，若已有在途主干发布则进入 10 分钟合批窗口，通过完整 CI 与 staging 验收后自动发布生产；创建 PR 不等于获准合并或部署。
- 每个提交只包含一项完整逻辑变更及其必要测试和文档。提交前检查暂存区，排除私有数据和凭据；使用当前操作者已获授权的 GitHub 身份，不把个人凭据或环境特定的 App 私钥路径写进公共说明。
- **Co-author 署名**：执行 `git commit` 时保留当前操作者的 Author/Committer，在提交信息末尾空一行追加**与自身 Agent 身份匹配**的唯一一条 `Co-authored-by` trailer（不得冒用其他 Agent，也不要重复追加同类 trailer）：
  - Antigravity：`Co-authored-by: Google Antigravity <242056456+google-antigravity@users.noreply.github.com>`
  - Claude Code：`Co-authored-by: Claude <noreply@anthropic.com>`
  - Codex：`Co-authored-by: OpenAI Codex <codex@openai.com>`
  - Pi / 其他 Agent：`Co-authored-by: <Agent Name> <noreply@local>`
- 创建或大幅更新 PR 时按 [.github/pull_request_template.md](.github/pull_request_template.md) 填写说明：讲清背景与原因、关键方案取舍、变更与影响范围（如全局或单会话生效）及验证与未覆盖边界；不逐文件复述 diff，小改动可精简。
- 每次创建或更新 PR 并推送后，跟进最新提交的 CI 直到完成；失败时读取日志、修复可处理的问题，重新推送后再次核验。不得仅以“CI 运行中”结束任务；如受权限或外部故障阻塞，明确报告原因及所需行动。

## PR 评审清单

不因 PR 体积小而跳过系统级核查；评审必须跳出局部 diff，核验上下游完整链路：

- **端到端闭环**：涉及读取、导入、持久化或工具输出时，一路追到最终消费者（Agent 工具、`/scratch` / `r2://` 沙箱、管理台 UI 或出站投递），确认写入的数据下游真正可读可用，没有「写入即死胡同」。
- **外部协议与真实契约**：修改或替换外部接口（OneBot / NapCat、模型供应商、Cloudflare API、MCP）时，不以 mock 测试等同真实服务端行为；核对真实请求参数、返回边界（空串、缺省字段、错误码）与事件形态。
- **删除能力回归面**：移除旧分支或回退路径时，逐一核对旧路径覆盖的全部入口与历史数据（私聊、群聊、通知事件、过期缓存、已有持久化数据），确认新路径完整承接或明确取舍。
- **运行时硬边界与并发**：涉及大对象编解码、并发 `Promise.all` 或经过全局单例 DO（`BridgeDO`、`RequestsDO`、`RegistryDO`）的路径，核算峰值内存（DO 128 MiB 上限）、WS 帧上限（32 MiB）、RPC 超时与 CPU 预算，防止单点 OOM 或打断共享连接。
- **红线与卫生复核**：核查授权与命名空间隔离、上述硬红线与架构不变量、CI Summary 慢测榜（确认无 >3s 新慢测、未私自拉高超时、未突破 `workers` 池 `36` 文件上限或重复搭建全栈 DO 夹具）、代码无新增注释，以及对应文档已同步且无断链。
