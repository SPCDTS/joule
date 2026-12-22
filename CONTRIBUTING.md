# 贡献流程

仓库当前仅公开源码，尚未提供开源许可证。提交改动前，请先与维护者确认需求和贡献范围。

## 环境

通用检查需要 Node.js 24+ 和 npm。Windows runner 的真实 WSB 验证需要已启用 Windows Sandbox 的 Windows 主机，单独运行 `npm --prefix runner run test:wsb`。Cloudflare 容器镜像发布需要 Docker，日常 Worker 打包检查不构建镜像。

```sh
npm run install:workers
npm run check
```

根目录命令检查 `workers/` 和 `runner/`，各自依赖由各自的 lockfile 固定；`e2e/` 同样拥有独立 lockfile，按需执行 `npm --prefix e2e ci`。每个 worktree 独立安装依赖，Windows 上可用 `scripts/wt.ps1 rm <名称>` 清理 worktree；清理老 worktree 前请先手动检查并断开指向主工作区的 `node_modules` 目录链接，避免递归误删共享依赖。

日常单模块改动先运行 `npm run typecheck` 和相关测试，例如 `npm run test:related -- src/github/app.ts`；路径相对 `workers/`。也可直接指定测试文件：`npm test -- test/github-user-auth.test.ts`。相关测试根据静态 import 关系选择，涉及共享入口、DO 生命周期、配置或跨模块行为时运行完整 `npm run check`。纯说明文档无需运行代码测试。

`npm run check` 由 `scripts/run-check.mjs` 分两阶段并行编排，先构建管理台静态资源与 `runner` 产物，再并行执行类型检查、测试卫生与循环依赖门禁、测试以及打包检查。测试拆分为轻量 `node` 池（`workers/test/projects.mjs` 中的 `NODE_TESTS`）与按文件隔离（`isolate: true`）的 `workers` 池，本机按 CPU 自适应 2～6 并发（可用 `VITEST_MAX_WORKERS` 覆盖），CI 3 并发；排查时可以用 `npm test -- --maxWorkers=1` 或 `--sequence.shuffle` 验证隔离。

管理台的 Web Components 使用项目锁定的 UI SDK。组件接口见安装包内的 `workers/node_modules/@ui-sdk/web/docs/llms.txt`。修改导航、标签、弹出菜单或管理台交互后，运行 `npm --prefix workers run test:admin-ui`（或完整 `npm run e2e:local`），通过本地真实 `workerd` 与 Chromium Headless Shell 验证 11 个模块、键盘焦点、窄屏零横向溢出与实时 WebSocket 推送。

#### DO 后台任务与跨用例竞态规避

`cloudflare:test` 的 `reset()` 底层调用 `deleteAllDurableObjects()`，仅重置仍在 `ActorNamespace` 中活跃的 DO。若在 `reset()` 前调用 `abortAllDurableObjects()`，会把 DO 从活跃映射移除导致存储未清空、脏数据漏给下一用例，并可能引发未捕获的 `Application called abortAllDurableObjects()` 异常；若因 `ctx.waitUntil()`（如模型记账、20ms `pi-telemetry` 上报）提前驱逐 DO 或提前执行 `vi.restoreAllMocks()`，遗留后台任务还会打到真实网络并污染后续用例。因此所有测试遵循以下约定：

1. `workers` 池统一由 [workers/test/setup-workers.ts](workers/test/setup-workers.ts) 在每用例结束后通过 `listDurableObjectIds()` 兜底清理已驱逐 DO 的残留存储和 alarm，并依次执行 `reset()` 与 `vi.restoreAllMocks()`。
2. 任何测试文件自定义 `afterEach` 必须严格按顺序执行：先关闭客户端 WebSocket 与句柄，再 `await reset()`，如确需显式中止活跃 DO 再调用 `await abortAllDurableObjects()`，最后按需 `vi.restoreAllMocks()`；禁止在 `reset()` 前调用 `abortAllDurableObjects()` 或先还原 mock。
3. 业务代码中 DO 内延迟异步工作（如遥测聚合、日志与回执同步）必须挂载 `ctx.waitUntil()` 并控制队列与重试有界，避免无界定时循环长期悬停 DO。

`npm run test:ci` 自动执行测试卫生门禁（禁止过程命名文件、禁止超过 12 秒超时、纯逻辑分流至 `NODE_TESTS`、`workers` 池 36 文件上限，以及 `afterEach` 清理顺序校验）与循环依赖检查（`scripts/check-import-cycles.mjs`）；CI 还会输出 Vitest 耗时摘要并校验耗时预算。仅修改 `docs/` 或根目录 4 个说明文档（`README.md`、`AGENTS.md`、`CONTRIBUTING.md`、`SECURITY.md`）时跳过 `workers` 检查与 `deploy-workers`，也不会触发 VPS 发布。修改 `workers/README.md` 会触发完整检查。主干代码合并进入 [10 分钟发布窗口](docs/DEPLOY.md#发布)，候选提交通过完整 CI 和真实 staging 验收后自动发布生产。

PR 的 `ci` 工作流并行运行静态与单测检查、2 分片 `workers` 测试以及本地 `workerd` 无头浏览器端到端套件（`npm run e2e:local` 与只读守卫自检），共同汇总至合并必需的 `workers check`；「staging e2e」工作流并行运行完整的合成渠道评测，并在改动该工作流、部署脚本或 LayerFS 镜像构建文件时从预构建产物组装测试镜像并检查客户端版本，全程不部署。主干发布在 `staging` 真实验收与生产部署后，自动运行零写副作用的 `npm run e2e:prod` 只读核验。依赖安装见[浏览器端到端验证](docs/EVAL.md#浏览器端到端验证)。

## 测试取舍

测试的价值是捕捉行为回退，不以用例数量或覆盖率数字作为目标。新增或维护时先查已有覆盖：

- 同一行为默认只在一层验证。格式与边界放在解析器/领域层；HTTP、DO 或模型链路保留代表性贯通场景，不重复整套参数矩阵。
- 合并重复测试时，把独有断言移到保留的场景中，明确剩余覆盖位置；不能只删除失败或耗时用例。
- 分页与容量用最小数据跨过真实边界；可配置批次就缩小批次，不把压测塞进每次回归。时间边界用虚拟时钟，保留到期前后断言。
- 授权隔离、撤权竞态、发送幂等、持久化恢复、主/子 agent 的模型续轮隔离属于关键行为，不能仅因耗时而删除。提示词或页面文案只在有实际功能契约时检查，不锁定无关措辞。

## 提交与 PR

1. 从最新 main 创建功能分支，按变更性质使用语义前缀（`feat/`、`fix/`、`docs/`、`refactor/`、`test/`、`chore/`、`ci/`）。Windows 可用 `scripts/wt.ps1 new <前缀/名称>` 创建 `<主工作区>-wt-<名称>` worktree（另允许 `codex/` 前缀，省略前缀默认 `feat/`）。
2. 完成一个逻辑变更，运行相关检查，核对暂存区不含凭据、私有数据或无关文件。
3. 推送功能分支，使用已获授权的 GitHub 身份按 [.github/pull_request_template.md](.github/pull_request_template.md) 创建 PR：重点写明背景与原因、关键方案取舍（为何如此设计）、对外行为与影响范围，以及实际验证与未覆盖边界；不逐文件复述 diff，小改动按需精简。
4. 等待 GitHub Actions 的 `workers check` 成功，再由获授权的人通过 GitHub 合并。main 禁止直接推送、强推和删除。
5. 主工作区使用 `git pull --ff-only` 更新；`scripts/wt.ps1 land` 不再执行本地合并。

合入含代码的 PR 到 main 会进入 10 分钟发布窗口并在通过 staging 验收后自动发布生产，因此合并需要发布授权。不要用跳过 hook、直接更新 Git ref 或其他凭据规避保护。

## 修改边界

模型出站、DO 数据迁移、文件持久化和发送幂等是关键行为；目录整理不得改变这些语义。尽量分开提交功能修复和结构提取。新增测试优先覆盖实际触发条件，无需为普通可逆变更建立大量模拟用例。

安全问题不要公开凭据或用户数据，见 [SECURITY.md](SECURITY.md)。
