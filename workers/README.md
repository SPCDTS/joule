# Workers 应用目录

此目录包含部署在 Cloudflare Workers 的 Joule 主应用（独立 `package-lock.json`）。完整说明按单一事实源维护在根目录与 `docs/` 下：

- 总览与快速开始：[根 README](../README.md)
- 架构、入口与 DO 职责：[ARCHITECTURE.md](../docs/ARCHITECTURE.md)
- 资源预算、媒体诊断、沙箱、Skill、联网/生图与委派契约：[CLOUD-PARITY.md](../docs/CLOUD-PARITY.md)
- 管理台分区、接口与保留口径：[ADMIN-CONSOLE.md](../docs/ADMIN-CONSOLE.md)
- 部署档案、密钥、Codex 登录与发布流程：[DEPLOY.md](../docs/DEPLOY.md)
- MCP、Peer、Cua / Android ARC 与 WSB：[MCP-SETUP.md](../docs/MCP-SETUP.md) · [DEVICE-MCP.md](../docs/DEVICE-MCP.md) · [WINDOWS-MCP.md](../docs/WINDOWS-MCP.md)

## 目录结构

| 子目录 | 职责 |
| --- | --- |
| `src/` | Worker 入口、Durable Objects、模型传输层、记忆、事件源与管理台后端路由 |
| `browser/` | 管理台前端 TypeScript 源码（`tsconfig.browser.json` 严格检查，由 `scripts/build-admin.mjs` 打包至 `public/`） |
| `sandbox/` | 编码沙箱容器镜像（`Dockerfile` 与 `Dockerfile.layerfs`）与运行时脚本（`runtime.mjs` / `workspace.mjs`） |
| `device/` | 桌面端 Cua 一键配对脚本（`join.sh` / `join.ps1`） |
| `evals/` | 本地 Agent 评测驱动与离线 HTML 报告生成器（见 [EVAL.md](../docs/EVAL.md)） |
| `tail-consumer/` | 独立日志 Worker（`cs-agent-tail`） |
| `deployments/` | 部署档案（`example.json`、`staging.json` 与生产档案） |
| `codex-protocol/` | 固定的 Codex 客户端协议版本清单（由 Dependabot 每周检查） |
| `test/` | `node` 池纯逻辑单测、`workerd` 业务测试与独立 `*.node.mjs` 测试 |

## 本地开发与验证

从仓库根目录运行 `npm run dev` 启动本地开发服务，运行 `npm run check` 执行全套检查；单独运行本目录测试可使用：

- `npm --prefix workers run typecheck`：先构建管理台静态资源，再检查 `tsconfig.browser.json` 与 `tsconfig.json`。
- `npm --prefix workers test`：通过 `vitest.config.ts` 运行 `node` 与 `workers`（`@cloudflare/vitest-plugin` + `wrangler.test.jsonc`）双池测试。
- `npm --prefix workers run test:node`：运行 `test/*.node.mjs` 独立 Node 测试（部署配置、沙箱脚本等）。
- `npm --prefix workers run test:admin-ui`：在本地 `workerd` 与 Chromium Headless Shell 验证管理台 11 个模块。

本地测试配置不启动 Cloudflare 容器，`wrangler.jsonc` 的 dry-run 不验证远端容器镜像构建；锁文件中的运行时版本勿随意升级。
