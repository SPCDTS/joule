# Agent 评测

在装好依赖的 worktree 中运行。本地有可用的 Codex 订阅文件登录时，默认使用 `gpt-6.2-astra` 并消耗订阅额度。未登录时默认运行脚本模型；CI 显式使用 `scripted`。每次试验都在独立的本地 workerd 中启动 Joule。网页入口、会话、授权检查、派工、工具执行流程和管理端投影使用项目自身的实现。文件读写与 QQ 服务使用合成夹具。终端最后一行是报告路径，浏览器直接打开即可。

```sh
npm run install:workers
npm run eval -- list
npm run eval -- run --case web-invoice
npm run eval -- run --profile scripted --case web-invoice,event-replay --repeat 3 --out .scratch/evals/smoke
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
| `projection-timeout` | 注入投影不可确认故障，结果显示证据不足 |
| `codex` | 使用本机 Codex 的 ChatGPT 文件登录；默认模型为 `gpt-6.2-astra` |
| `deepseek` | 使用 `EVAL_DEEPSEEK_KEY`，报告沿用已有的 `live` 标识 |
| `live` | 优先使用本地 Codex 订阅；指定 DeepSeek 模型，或仅提供 DeepSeek 密钥时走 DeepSeek |

## 真实模型

确认 `codex login status` 显示 ChatGPT 登录，然后运行单个案例。主 agent 和子 agent 共用所选模型。省略 `--case` 会执行完整案例集。终端会在运行前打印所选配置和模型。

```sh
npm run eval -- run --profile codex --case web-invoice --max-calls 12 --batch-calls 12
```

Node 网关只读本机 Codex 的 `auth.json`（遵循 `CODEX_HOME`），取当前访问令牌发往固定的官方 Codex 推理端点。workerd 中使用合成账号和所选模型的目录条目。登录刷新由 Codex 管理，过期时请先更新 Codex 登录。仅使用系统钥匙串保存凭据的环境目前需要改用 Codex 支持的文件登录才能使用此配置。订阅用量按模型请求和 token 展示；美元成本显示为缺失。

使用 DeepSeek 时，在当前 shell 提供 `EVAL_DEEPSEEK_KEY`。两种真实模型都会将合成场景及 Joule 的提示发给供应商。基线和候选可分别指定 `--baseline-profile`、`--baseline-model` 和 `--profile`、`--model`。每批串行运行，`--max-calls` 限制单次试验请求数，`--batch-calls` 限制整批真实请求数；额度耗尽后的未运行项单列。两者都限制输入长度。DeepSeek 每个请求最多 2,048 个输出 token，Codex 原生协议使用调用数和超时预算。

```sh
npm run eval -- run --profile deepseek --model deepseek-flash --case web-invoice --max-calls 12 --batch-calls 12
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

## 用 Harbor 运行公开题库

Harbor 负责按题目配置创建容器、传入原始题面，并运行原题的 verifier。Joule 使用本地 workerd 中的主会话、子任务和生产模型 provider，默认工作区的 bash、read、write、edit 接到本次 trial 的容器。适配器面向带 bash 和 GNU coreutils 的单容器 Linux 文件任务。Joule 的 `/work` 指向镜像的工作目录，题面中的绝对路径照常使用。每次 trial 启动独立 workerd，部署实例与真实聊天记录不参与评测。

在本机安装 Harbor 0.27.0 和 Docker Compose，确认 `docker info`、`docker compose version` 和 `codex login status` 均成功。将 Harbor 的可执行文件加入 PATH，再运行：

```sh
npm run install:workers
git clone https://github.com/harbor-framework/terminal-bench-2.git .scratch/terminal-bench-2
git -C .scratch/terminal-bench-2 checkout 2fd12b88aafdd04a52c298e3940bcb189f9766d6
node workers/evals/harbor_adapter/compare.mjs \
  --model gpt-6.2-astra --out .scratch/harbor-jobs \
  .scratch/terminal-bench-2/log-summary-date-ranges \
  .scratch/terminal-bench-2/cancel-async-tasks \
  .scratch/terminal-bench-2/polyglot-c-py
```

默认每题两次独立运行，轮换先后次序。修复环境故障后可用 `--agent joule` 或 `--agent codex` 只补跑受影响的一侧。两边均使用本地订阅，推理强度设为 medium，每次最多 64 次模型请求，时间限制沿用题目设置。面向原生 CLI 的模型代理仅监听宿主回环地址，容器拿到一次性的评测口令。Docker Desktop 使用默认的 `host.docker.internal`，Colima 传入 `--container-host host.lima.internal`，需要容器能访问宿主回环服务。可通过 `HARBOR_CODEX_LINUX_PACKAGE` 指向与容器宿主 Linux 内核架构匹配的官方静态 CLI npm 压缩包，适配器将其复制到临时容器。省略时由 Harbor 安装 CLI。在 Apple Silicon 上运行官方 amd64 镜像时，可选 Linux ARM64 CLI 包，使 Codex 和 Code Mode 辅助进程原生执行；题目程序仍使用原镜像。使用 Colima 时将 `--out` 位于的目录挂载进虚拟机，用于 Harbor 的日志卷。

终端打印本批目录。逐题对照表在 `report.md`。机器可读结果在 `comparison.json`，含原始 trial 路径、verifier 奖励、执行异常、耗时起止和用量。每个 trial 的 `verifier/` 保存官方测试日志，`agent/` 保存对应 agent 证据。评测产物仅保留在本地。选择同格式的其他题时直接传入题目目录。
