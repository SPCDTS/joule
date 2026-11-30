# Agent 评测

在装好依赖的 worktree 中运行。本地有可用的 Codex 订阅文件登录时，默认使用 `gpt-6.2-astra` 并消耗订阅额度。未登录时默认运行脚本模型；CI 显式使用 `scripted`。默认的 Joule harness 在独立的本地 workerd 中执行每次试验。网页入口、会话、授权检查、派工、工具执行流程和管理端投影使用项目自身的实现。文件读写与 QQ 服务使用合成夹具。终端最后一行是报告路径，浏览器直接打开即可。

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

## 与原生 Codex CLI 比较

`--harness` 选择候选的执行器，`--baseline-harness` 选择基线。默认均为 `joule`。以下命令使用相同的本地订阅和模型，自动选择两边都能运行的题，在 Joule 和原生 `codex exec` 中各跑一次。也可以只传 `--harness codex-cli` 单独运行 CLI。

```sh
npm run eval -- run --baseline-harness joule --baseline-profile codex --harness codex-cli --model gpt-6.2-astra --max-calls 12 --batch-calls 48
```

选择原生 CLI 时，两边使用同一版本的文件恢复规则。每次试验独立建立只读虚拟工作区。两边均可用文件读取工具或简单的 `cat <路径>`（可带 `/work/` 前缀）；实际读取共用同一套故障注入逻辑。评分要求最终答案只有编号，并核对真正发生的两次读取的路径、顺序和结果。Joule 从网页投递取答案，CLI 从最终消息取答案。HTTP、QQ 和派工回执留在 Joule 自身的端到端评分中。每道题在 `cases.ts` 声明所需能力，适配器在 `capabilities.ts` 声明可提供的操作和证据。runner 只调度所有参与方都满足要求的题。报告保留完整题单，逐题标明哪个 harness 缺什么能力；这些题不消耗调用预算，也不进入通过率。显式传 `--case` 时，同样的规则只应用于选中的题。若没有共同可运行题，仍生成一份仅含能力差异的报告。

CLI 使用临时工作目录与配置，在只读沙箱中运行。工作区工具通过本地 MCP 提供。模型请求经过与 Joule 相同的限额网关，使用当前 Codex 的文件登录。文件内容和故障状态只在评测进程内存中保存。报告记录 CLI 版本、实际模型请求数及 CLI 回合的汇总 token。比较表中的 Joule 调用树和网页交付耗时仅涵盖 Joule；CLI 的文件操作证据可以从评分断言展开。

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
