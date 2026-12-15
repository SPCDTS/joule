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

- 案例覆盖网页委派、QQ 转网页续聊、跨会话记忆隔离、重复网页请求与外部通知、文件错误恢复、派工后撤权和网页入口鉴权。私有判据位于 Node 评分器。文件夹具支持指定文本文件的读写，其他操作返回权限错误。规则评分覆盖当前合成题目；开放式中文答案可在报告中人工复核。
- 案例矩阵每格对应计划中的一次试验。退步、改进按同题同序号比较。点选案例后，切换基线、候选或试验序号。展开断言可查看期望、实际值并定位网页回复、QQ 回执、源文件前后快照、授权或具体调用节点。
- 调用树沿实际派工和回合关联展示主 agent、子 agent、模型、工具与结果汇报。每个根节点另有 Pi 原始 span。报告中的模型用量来自同一批 trace。缓存命中率按可测调用的缓存读取 token 之和除以输入 token 之和。价格、缓存计量缺失时显示覆盖数。网页交付时间从用户提交到最后一条网页回复计算。脚本模型的时延与 token 只适用于本地契约验证。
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

| 路径 | 通过条件 |
| --- | --- |
| 部署身份 | 公开探针正常，受保护健康报告中的提交号匹配，Worker、请求账本和 R2 就绪 |
| 管理台会话 | 匿名访问受限，错误口令有提示，登录后刷新仍有效，登出后受保护请求返回 401 |
| 网页对话 | 核对模型就绪后发送本次唯一校验码，同一回合出现带码的网页回复，可打开执行轨迹，重开页面仍能读到回复 |
| 记忆与承诺 | 打开「记忆 → 承诺」按需展开表单，创建唯一标题的承诺，翻页找到并完成该条记录，重新载入后再次定位并核对完成状态 |
| 附件 | 通过 HTTP 上传合成文件，从返回的资源标识下载，核对长度、SHA-256 和全部字节；匿名下载返回 401 |

本地和线上均创建合成私有记忆，按原文检索并遗忘。线上还会要求 Joule 在新建 Scratch 容器的 `/out` 生成一个含唯一校验码的文本文件，通过 `send_file` 交付，再由 Chromium 点击附件并核对文件名及原始字节。

线上发布后，每隔 3 秒核对部署提交号、组件状态和登录接口签发 Cookie 的结果。连续就绪 30 秒后开始验收，总等待上限为 90 秒。用例通过登录表单建立管理会话，在各自的浏览器上下文恢复 Cookie。登出用例单独验证浏览器再次访问受保护接口时需要登录。

本地运行器创建一次性口令和本地存储，使用现有脚本模型驱动真实的会话和工具执行。线上套件在已部署的 Worker 上使用测试环境当前选用的真实模型，可使用已授权的 ChatGPT 订阅或配置了密钥的 DeepSeek。线上还会委派子任务在临时 LayerFS 工作区写随机字节，只返回摘要。重启容器后由新子任务读回原文，核对摘要和网页回报。验收后回收本轮新建的工作区。每轮完整验收提交四条合成网页消息，附件重复使用同一个内容寻址对象，已完成的合成承诺和聊天记录保存在测试环境供复核。

「staging e2e」并行运行本地浏览器用例和完整的合成评测，覆盖 QQ 跨渠道续聊、委派、重放、撤权与文件错误恢复。浏览器套件复用已配置的模型凭据，不执行首次 OAuth 授权。真实 QQ、设备和 Windows Sandbox 需要相应账户或设备。本地和线上浏览器报告及 JUnit 结果分别保存在 `local-e2e` 和 `staging-e2e` 中。合成评测报告独立保存为 `agent-evals`。三份报告均保留七天。部署及手动复验见[线上测试环境](DEPLOY.md#线上测试环境)。
