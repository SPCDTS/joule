# 记忆系统设计

Joule 采用全局单例 `MindDO` 作为唯一长期记忆与认知事实源；管理台与所有 `ThreadDO("owner")` 回合均直接读写 `MindDO`，不再保留独立会话的旧版分片记忆表。

## 1. 统一大脑 MindDO 与存储检索

- **数据结构**：`MindDO`（`workers/src/mind/`）维护 `self_identity`（自我名字、设定、边界与表达风格）、`owner_profile`（主人概况与偏好，含 4 KiB 核心画像正文）、`people` 与 `person_identities`（跨 QQ / 邮箱 / GitHub / Web 联系人图谱）、`memories`（按领域 `domain` 与可见性分类存储）、`commitments`（支持 `active` / `done` / `cancelled` 状态并可带 `due_at`）、`external_inbox`（外部来信与汇报分诊队列）以及 `action_proposals`（Tier 2 动作审批单）。
- **分级可见性与信任级别**：
  - `visibility` 分为 `owner_private`（仅主人与自主工作回合可见）、`shared_with_person`（在与对应绑定联系人的外部对话及主人上下文中投影）与 `public_self`（Joule 对外公开的身份设定）。
  - `trust` 分为 `owner_direct`、`joule_verified` 与 `external_unverified`（外部通道记录的未核实观察）。
- **去重、取代与遗忘抑制**：按 `(domain, visibility, subject_person_id, 规整正文)` 精确去重（折叠大小写、全半角与标点空白差异）；传 `supersedesId` 可取代旧条目。被软删除（`forgotten`）的同指纹条目会阻止后台 `extractor` 再次写入，管理台支持恢复（`POST /admin/mind/memories/:id/restore`）。
- **中文分词检索与凭据拦截**：使用 `Intl.Segmenter` 结合虚词切分做字面与关键词混合打分（`segmentQueryTokens`），仅实际命中关键词的条目进入评分排序并给予显式来源加权；所有记忆与画像写入口均经 `containsSecret()` 拦截凭据与 Token。

## 2. 上下文投影、工具与自动化维护

- **信息墙投影（Context Projection）**：`workers/src/mind/projection.ts` 按每轮来访者域构建隔离的 `<turn-context>` 段落：
  - 主人交互与自主回合（`kind: "owner"`）注入 `mind-self`、`mind-owner`、`mind-memory`、`mind-commitments` 与待处理 `external-inbox`。
  - 外部受限回合（非主人私聊、群聊与来信，`kind: "external"`）仅注入公开自我设定、当前联系人的 `<mind-person>`（含称呼、关系与经凭据脱敏的画像备注 `notes`）及该发送方的 `shared_with_person` 记忆，严禁投影 `commitments`、`owner_private` 记忆与主人敏感画像；管理台「大脑与记忆 → 联系人图谱」支持行内编辑联系人画像与备注。
- **静态挂载与回合级权限**：所有会话均在 `ThreadDO("owner")` 内保持 11 个固定顶层工具以稳定前缀缓存：
  - `owner` 与启用记忆权限的 `autonomous` 回合可直接调用 `mind_recall` 只读检索，并在 `codemode`（`mind` 命名空间）调用 `mind_remember`、`mind_forget`、`mind_person`、`mind_commitment`、`mind_inbox`、`propose_action`、`proposal_list` 与 `proposal_decide`（其中 `proposal_decide` 仅限 `owner` 交互；子 agent 通过父线程只读 `mind_recall`）；`self_identity` 与 `owner_profile` 通过管理台 `PUT /admin/mind/{self,owner}` 维护。
  - `external` 外部回合永久锁定 `mind_write` 与 `mind_admin`：仅可通过 `external_action(action="note")` 记入 `external_unverified` 观察与 `external_action(action="relay")` 转交主人；白名单 QQ 启用 `mind_recall` 时由 `MindDO.searchExternalMemories` 在 SQL 层过滤仅返回 `public_self` 与对当前发送者可见的 `shared_with_person` 条目；外部邮箱来信回合额外允许 `external_action(action="mail_reply")`。
- **后台自动抽取（主人直接消息与外部 QQ 联系人分轨）**：`ThreadDO("owner")` 回合 `settle()` 时将主人直接发送的消息（管理台 Web 或 `QQ_OWNER` 私聊）以及非主人 QQ 会话消息（排除外部邮箱来信与主人在群聊中的发言）入队 `extract_queue`（上限 50，共享每日 200 次预算）。`alarm()` 异步抽取时，主人直接消息校验来源与 `confidence >= 0.6` 后写入 `owner_private`（`joule_verified`）；外部 QQ 消息（有效正文满 6 字）仅提取 `preference` 与 `fact`，且必须满足 `confidence >= 0.7` 与逐字 `quote` 原文核验后方按发言者绑定联系人并写入 `domain="person"`、`visibility="shared_with_person"`、`trust="external_unverified"`（每回合最多 3 条，`supersedes` 仅限取代同一联系人的非显式自动抽取条目）。
- **夜间整理与到期承诺闹钟**：每日 UTC 19:30（北京 03:30）由 `owner` 执行 `dedupMemories()` 去重并按至少 5 条有效记忆合成更新 `MindDO` 主人画像（支持超长二次压缩与 `POST /admin/mind/consolidate` 手动触发）。`MindDO.alarm()` 在 `commitments.due_at` 到期后自动向 `ThreadDO("owner")` 派发自主提醒或跟进回合。
