# Agent 内部通信与跨渠道边界

## 1. 当前架构（单主人线程内委派）

随着 Joule 迁移为单主人个人智能体，跨主线程的 `agent_send` 工具与 `AGENT_COMMUNICATION_EDGES` 配置已被移除：

- **父子任务通信（`SubagentDO`）**：`owner` 主会话、`autonomous` 自主任务及已启用 `subagent` 策略的白名单 QQ 外部回合均可通过既有 `subagent` 接口推进子任务（`spawn`、`message` / `steer`、`cancel`、`list`；`set_model` 仅限 `owner` 交互），外部子任务强制隔离在 `ext:<scope>` 工作区且无 MCP、技能状态与 `owner_private` 记忆。
- **外部信息转交（`MindDO`）**：`external` 外部回合仅可按域策略运行隔离能力，不能读写主人记忆图谱、个人设备或跨会话目标；需记录外部观察或提醒主人时，使用 `external_action(action="note")`（写入 `external_unverified` 记忆）与 `external_action(action="relay")`（写入 `external_inbox`，并通过 `deliverAutonomous` 唤醒 `owner` 经统一 `sendIM` 通道通知主人；成功送达后自动标为已读，未送达或失败时保留未读）。
- **后台自主回合（`autonomous`）**：定时任务与提案审批恢复直接在 `owner` 会话的 `autonomous` 域执行；启用 `toolPolicy.autonomous.mcp_tools` 时，主人自主回合及其派出的子任务可直接执行已授权的 MCP 与设备工具；Tier 2 邮件外发与控制面动作仍由 `beforeTool` 拦截并生成 `ActionProposal` 交主人审批。

## 2. 子任务附件与凭据安全

子任务汇报或父子传递 `files` 时沿用严格的凭据拦截与有界交付机制：

- 宿主验证来源、当前代次（`generation`）与文件边界（`/scratch/...`、`/out/...` 或 `r2://...`），单次最多 5 个文件、总计不超过 10 MiB。
- 登录凭据禁止转发：所有输出、报告及附件在完整正文上校验已知凭据文件名与模式，命中后原地脱敏；已撤销或已重置代次的旧任务不再接受跨代重放。
- 线程内子任务里程碑同步：自有子任务达到关键里程碑、遇明显卡点或需向父会话传递文件时，可通过限定父子通道的 `agent_send` 向父会话发送简短阶段进展并刷新宿主看门狗计时（不开放跨主线程通信，也不直接发 QQ）。
