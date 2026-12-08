# Agent 内部通信与跨渠道边界

## 1. 当前架构（单主人线程内委派）

随着 Joule 迁移为单主人个人智能体，跨主线程的 `agent_send` 工具与 `AGENT_COMMUNICATION_EDGES` 配置已被移除：

- **父子任务通信（`SubagentDO`）**：主线程（`owner` 或 `work:*`）派出的自有子任务继续通过既有 `subagent` 接口推进（`spawn`、`message` / `steer`、`cancel`、`list`、`set_model`），并保留完整产物冻结与防凭据泄漏机制。
- **外部信息转交（`MindDO`）**：隔离的外部线程（`ext:mail:<hash>`、普通 QQ `group:<id>` / `private:<id>`）不可直接访问其他线程文件或唤醒高危工具，仅通过 `note_observation`（写入 `external_unverified` 记忆）与 `relay_to_owner`（投递到 `external_inbox` 并提醒主人）向上汇报。
- **自主工作流（`work:*`）**：到期承诺或背景任务由 `MindDO.alarm()` 唤醒对应的 `work:*` 线程处理，按 Tier 0/1/2 分级自治策略执行，Tier 2 高风险外发动作生成 `ActionProposal` 交主人审批。

## 2. 子任务附件与凭据安全

子任务汇报或父子传递 `files` 时沿用严格的凭据拦截与有界交付机制：

- 宿主验证来源、当前代次（`generation`）与文件边界（`/scratch/...`、`/out/...` 或 `r2://...`），单次最多 5 个文件、总计不超过 10 MiB。
- 登录凭据禁止转发：所有输出、报告及附件在完整正文上校验已知凭据文件名与模式，命中后原地脱敏；已撤销或已重置代次的旧任务不再接受跨代重放。
- 线程内子任务里程碑同步：自有子任务达到关键里程碑、遇明显卡点或需向父会话传递文件时，可通过限定父子通道的 `agent_send` 向父会话发送简短阶段进展并刷新宿主看门狗计时（不开放跨主线程通信，也不直接发 QQ）。
