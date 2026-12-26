# Agent 内部通信与跨渠道边界

## 1. 当前架构（单主人线程内委派）

随着 Joule 迁移为单主人 Personal Agent，跨主线程的 `agent_send` 工具与 `AGENT_COMMUNICATION_EDGES` 配置已被移除：

- **父子任务通信（`SubagentDO`）**：`trusted` 会话（主人直连、定时任务、可信 Peer）及已启用 `subagent` 策略的白名单 QQ 与 `sandboxed` Peer 外部回合均可通过既有 `subagent` 接口推进子任务（`spawn`、`message` / `steer`、`cancel`、`list`；`set_model` 仅限主人直连交互），外部子任务强制隔离在 `ext:<scope>` 工作区且无 MCP、技能状态、可信 `McpAuthority` 与 `owner_private` 记忆。
- **外部信息转交（`MindDO`）**：外部回合不能读写主人记忆图谱、个人设备或跨会话目标；`readonly` 外部来信与事件回合遵循固定最小白名单（不走动态 `toolPolicy` 开关）。`external_action` 仅向 `sandboxed` QQ（支持 `note` / `relay`）与 `readonly` 邮件（支持 `note` / `relay` / `mail_reply`）开放，不含 `sandboxed` Peer 与 `readonly` 事件回合：`external_action(action="note")` 写入 `external_unverified` 记忆，`external_action(action="relay")` 与 `mail_reply` 写入 `external_inbox`，并通过 `deliverAutonomous` 唤醒 `owner` 经统一 `sendIM` 通道通知主人；成功送达后自动标为已读，未送达或失败时保留未读。
- **后台自主回合（`trust: "trusted", mode: "schedule"`）**：定时任务与提案审批恢复直接在 `owner` 会话的 `background` 策略范围执行；启用 `toolPolicy.background` 的 `mcp_tools` 时，主人定时回合及其派出的子任务可直接执行已授权的 MCP 与设备工具；Tier 2 邮件外发仍由 `beforeTool` 拦截并生成带 `#8位短ID` 的 `ActionProposal` 交主人审批（支持直接在 IM 或管理台批准）。

## 2. 子任务附件与凭据安全

子任务汇报或父子传递 `files` 时沿用严格的凭据拦截与有界交付机制：

- 宿主验证来源、当前代次（`generation`）与文件边界（`/scratch/...`、`/workspace/...`、`/out/...` 或 `r2://...`），单次最多 5 个文件、总计不超过 10 MiB。
- 登录凭据禁止转发：子任务最终报告正文在完整文本上校验凭据模式并原地脱敏（`redactReport`）；`agent_send` 正文与所有转发附件的路径和正文均校验已知凭据文件名与模式，命中即抛出 `agent_credentials_forbidden` 阻断发送。已撤销或已重置代次的旧任务不再接受跨代重放。
- 线程内子任务里程碑同步：自有子任务达到关键里程碑、遇明显卡点或需向父会话传递文件时，可通过限定父子通道的 `agent_send` 向父会话发送简短阶段进展并刷新宿主看门狗计时（不开放跨主线程通信，也不直接发 QQ）。

## 3. 外部 Agent 双向 MCP 接入

外部 Agent 可通过无状态远程 MCP 端点 `POST /mcp/peer` 调用 `ask_joule` 与 `poll_joule` 与 `ThreadDO("owner")` 开展多轮交互（令牌由 `RegistryDO` 的 `agent_peers` 表管理，详见 [动态 MCP 接入](MCP-SETUP.md#外部-agent-接入peer-mcp-server)）。

- `trusted` 信任级复用主人会话上下文并锁定控制面与技能发布，允许跨会话 `readIM` 查阅历史与向主人 QQ 私聊通知，禁止向第三方群或好友跨会话发消息，Tier 2 动作自动挂起并生成 `#8位短ID` 提案待主人审批。
- `sandboxed` 信任级强制包裹 `<untrusted-external-message>`，限制在独立 `ext:private:peer:<id>` 沙箱与公开记忆视图，并经出站隐私安检。
- 所有返回正文先执行 `redactInPlace` 脱敏，`jp_` 接入令牌本身亦纳入脱敏规则；`poll_joule` 仅允许查询调用方自身发起的回合。
- **Joule 主动下行与离线信箱**：`trusted` 回合（后台 `schedule` / `peer` 需在 `toolPolicy.background` 开启 `mcp_tools`）可通过 `codemode` 的 `peer_list` 查看各 Peer 在线状态与待收条数，并通过 `peer_send` 向已启用的 `trusted` Peer 投递消息（先经 `redactInPlace` 脱敏再写入 `agent_peer_messages` 离线信箱，禁止主动发往 `sandboxed` Peer）。本机侧使用同一把 `jp_` 令牌连接 `GET /peer/watch`（按 Peer 独立的 `BridgeDO("peer-watch:<id>")` 休眠 WebSocket）实时接收，或通过 `GET /peer/inbox`、`POST /peer/inbox/:id/ack` 拉取与签收；配套零依赖 Skill 与 CLI 见 `skills/joule-peer/`。
