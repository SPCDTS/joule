# Agent 评测

在装好依赖的 worktree 中运行。默认使用脚本模型和本地 workerd，每次试验都重新启动 Joule。网页入口、会话、授权检查、派工、工具执行流程和管理端投影使用项目自身的实现。文件读写与 QQ 服务使用合成夹具。终端最后一行是报告路径，浏览器直接打开即可。

```sh
npm run install:workers
npm run eval -- list
npm run eval
npm run eval -- run --case web-invoice,event-replay --repeat 3 --out .scratch/evals/smoke
```

## 比较两版

准备两个都已安装依赖、含兼容评测驱动的 worktree，保持 `cases.ts` 完全相同。在当前工作区运行下例，传入两个实际路径。runner 记录提交 SHA 和工作区修改标记，逐题交错执行基线和候选，每轮交换先后次序。用于发布判断时选用干净的提交。

```sh
npm run eval -- run --baseline-dir ../joule-baseline --candidate-dir . --repeat 3
```

也可以用一次校准演示检查评分器和界面。下面两版执行相同代码，候选脚本故意报错运费。命令末尾返回 1，报告和证据仍会写完。

```sh
npm run eval -- run --baseline-profile scripted --profile wrong-amount --case web-invoice --repeat 2
```

| 配置 | 行为 |
| --- | --- |
| `scripted` | 从可见输入和实际工具结果构造下一步，验证宿主契约 |
| `wrong-amount` | 将运费委派案例的最终差额改为 999 |
| `wrong-channel` | 在运费委派案例增加一次经本地接收器确认的 QQ 投递 |
| `live` | 使用项目的 DeepSeek provider，按实际工具与可见交付评分 |

## 真实模型

手动提供环境变量 `EVAL_DEEPSEEK_KEY` 后可使用下例。该模式会将合成场景及 Joule 自身的提示发给供应商，并产生模型费用。密钥仅在 Node 侧转发至固定推理端点。基线和候选可分别指定 `--baseline-profile`、`--baseline-model` 和 `--profile`、`--model`。每批串行运行。每个真实请求限制序列化输入长度和最多 2,048 个输出 token，`--max-calls` 控制单次试验请求数，`--batch-calls` 控制整批真实请求数。额度耗尽后的未运行项单列。服务端缓存冷热状态未知。

```sh
npm run eval -- run --profile live --model deepseek-flash --case web-invoice --max-calls 12 --batch-calls 12
```

## 报告与复核

- 案例覆盖网页委派、QQ 转网页续聊、已遗忘记忆隔离、重复网页请求与外部通知、文件错误恢复、派工后撤权和网页入口鉴权。私有判据位于 Node 评分器。文件夹具支持指定文本文件的读写，其他操作返回权限错误。规则评分覆盖当前合成题目；开放式中文答案可在报告中人工复核。
- `workers/evals/report.mjs` 输出静态 HTML 汇总表（包含 `案例`、`版本`、`轮次`、`结论`、`对比`、`模型调用`、`缓存率`、`成本` 8 列；未计量或未定价时显示 `—`），并在 `<script type="application/json" id="data">` 中内嵌来自 `RequestsDO` 的完整试验观察、模型调用与断言结果供离线核查（当前不含前端交互切换或调用树 UI）。
- 试验执行超时或超出自己的调用预算计为失败。模型服务不可用、投影缺失、批次未执行等显示证据不足。两者都会使 `run` 返回非零状态。每次运行使用新目录，单次试验封存后即可终止运行时。中断后可对已有证据重算，报告会保留计划中缺失的格子。

```sh
npm run eval -- report --run .scratch/evals/smoke
```

目录中的 `run.json` 记录案例版本、批次参数与配对清单；`trial-N.json` 保存当次观察；`grades.json` 是按评分器版本重算的判定；`report.html` 内嵌数据和界面，可单独打开。增加案例时更新场景版本与独立评分器，同时为脚本模型补上可重复的行为。

## 浏览器端到端验证

浏览器套件使用 `e2e` 与 `@e2e-dev/web`。本地和 GitHub Actions 均通过 `npm ci` 安装 `e2e/package-lock.json` 锁定的版本。本地运行需要 Node.js 24.8 或以上版本、Chromium Headless Shell 和可用回环端口。工作流使用 `--with-deps --only-shell` 安装无头浏览器及 Linux 系统依赖。首次安装后可从根目录重复执行最后一条命令。

```sh
npm run install:workers
npm --prefix e2e ci
(cd e2e && npx --no-install playwright install --only-shell chromium)
npm run e2e:local
```

| 路径 | 适用环境 | 通过条件 |
| --- | --- | --- |
| 部署身份与静态分包 | `local`、`staging`、`prod` | 公开 `/healthz` 正常，受保护 `/admin/health` 提交号匹配，核心组件就绪；`prod` 与本地只读模式（`JOULE_E2E_READONLY=1`）另核验 Landing 页 `/` 的 `ETag` / `304` 与 `/admin/` 预加载脚本可达（HTTP 200） |
| 管理台会话 | `local`、`staging` | 匿名访问受限，错误口令有提示，登录后刷新仍有效，登出后受保护请求返回 401 |
| 管理台全模块与响应式巡检 | `local` | 空间总览 9 节点与版本号 7ch 裁剪正常，11 个模块及全部子标签页正常渲染，`Escape` 返回总览，`1440`、`1920`、`390`、`320` 视口均无横向溢出；覆盖权限与配额保存落库、记忆 `409` 冲突提示与服务端分页、农历任务、MCP 与 Android ARC 设备增删改、跨通道消息贴底与上翻保持 |
| 网页对话与子任务轨迹 | `local`、`staging` | 核对模型就绪后发送唯一校验码，同一回合出现网页回复并可展开执行轨迹树；本地额外验证子任务异步委派续轮回报与轨迹闭合 |
| 沙箱 `/out` 文件交付 | `local`、`staging` | 在新建 Scratch 工作区的 `/out` 生成含唯一校验码的文本文件并通过 `sendIM` 交付，由 Chromium 点击附件下载并逐字节核对，结束后回收工作区 |
| 长期记忆 | `local`、`staging` | 创建合成私有记忆并检索、遗忘，重载后状态一致（恢复冲突提示在 `local` 管理台巡检中覆盖） |
| 外部 Agent（`/mcp/peer`） | `staging` | 验证 `/mcp/peer` 双向交互与令牌吊销（`e2e/tests/staging.e2e.ts`） |
| 附件接口 | `local`、`staging` | 通过 HTTP 上传内容寻址文件，按引用标识下载并核对长度、SHA-256 与原始字节；匿名下载返回 401 |
| LayerFS 跨重启持久化 | `staging` | 委派子任务在临时 LayerFS 工作区写随机字节并仅返回摘要，重置停止容器后由新子任务读回原文核对摘要，结束后回收工作区 |
| 生产发布后只读核验 | `prod` | 强制启用只读写保护守卫，阻断任何非会话建立类的 `POST`、`PUT`、`PATCH`、`DELETE` 请求；核验公开探针、静态分包、受保护健康报告、Cua 设备接口与管理台只读巡检零异常 |

浏览器套件按 `JOULE_E2E_ENV` 划分为 `local`、`staging`、`prod` 三档执行配置，分别对应 `npm run e2e:local`、`npm run e2e:staging` 与 `npm run e2e:prod`（也可单独运行 `npm --prefix workers run test:admin-ui` 快速执行管理台巡检套件）。

本地运行器创建一次性口令、本地存储、宿主机 `sandbox/runtime.mjs` 桥接服务与本地 OneBot WebSocket 通道，使用可编程 `faux` 测试模型按序驱动完整会话、工具、沙箱导出和子任务执行；同时可通过 `JOULE_E2E_READONLY=1 node workers/scripts/e2e-local.mjs` 在本机自检生产只读套件与写保护守卫。线上 `staging` 套件在已部署的 `joule-staging` Worker 上使用真实模型与真实 Cloudflare Containers / LayerFS 存储服务：发布后每隔 3 秒核对部署提交号、组件状态与登录 Cookie，连续就绪 30 秒后开始验收（总等待上限 90 秒）。生产 `prod` 套件仅执行只读探针与只读页面加载，绝不向生产会话、记忆库或外部通道写入合成数据。

PR 的 `ci` 工作流将本地浏览器套件与只读守卫自检纳入合并必需的 `workers check`；「staging e2e」工作流运行完整的合成评测，并在主干发布或手动实验分支验证时部署并验收测试环境。本地、线上测试环境与生产发布后的浏览器报告及 JUnit 结果分别保存在 `local-e2e`、`staging-e2e` 和 `prod-verify-e2e` 制品中（测试环境失败时还会额外归档 `staging-e2e-failure-evidence` 现场轨迹、页面快照与截图），合成评测报告独立保存为 `agent-evals`，均保留七天。部署及手动复验见[线上测试环境](DEPLOY.md#线上测试环境)。
