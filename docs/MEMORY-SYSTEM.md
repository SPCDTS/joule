# 记忆系统设计

Joule 采用全局单例 `MindDO` 作为唯一长期记忆与认知事实源；管理台与所有 `ThreadDO("owner")` 回合均直接读写 `MindDO`，不再保留独立会话的旧版分片记忆表。

## 1. 统一大脑 MindDO 与存储检索

- **数据结构**：`MindDO`（`workers/src/mind/`）维护 `self_identity`（自我名字、设定、边界与表达风格）、`owner_profile`（主人概况与偏好，含 4 KiB 核心画像正文）、`people` 与 `person_identities`（跨 QQ / 邮箱 / GitHub / Web 联系人图谱）、`memories`（按领域 `domain` 与可见性分类存储）、`commitments`（支持 `active` / `done` / `cancelled` 状态并可带 `due_at`）、`external_inbox`（外部来信与汇报分诊队列）以及 `action_proposals`（Tier 2 动作审批单）。
- **分级可见性与信任级别**：
  - `visibility` 分为 `owner_private`（仅主人与自主工作回合可见）、`shared_with_person`（在与对应绑定联系人的外部对话及主人上下文中投影）与 `public_self`（Joule 对外公开的身份设定）。
  - `trust` 分为 `owner_direct`、`joule_verified` 与 `external_unverified`（外部通道记录的未核实观察）。
- **去重、取代与遗忘抑制**：按 `(domain, visibility, subject_person_id, 规整正文)` 对有效（`active`）记忆精确去重（折叠大小写、全半角、空白与句子标点差异，保留 `+`/`-`/`−` 正负号及数学、货币、单位等语义符号）。创建写入（`MindDO.remember`）遇到同范围有效条目时返回已有条目并按需合并 `author` 与 `supersedesId`；管理台编辑（`PUT /admin/mind/memories/:id`）与恢复（`POST /admin/mind/memories/:id/restore`）若会与同范围已有有效条目重复则返回 `409`（`mind_memory_conflict`）。被软删除（`forgotten`）的同指纹条目会阻止后台 `extractor` 再次写入，显式新建仍可创建新有效条目。
- **中文分词检索与凭据拦截**：使用 `Intl.Segmenter` 结合虚词切分做字面与关键词混合打分（`segmentQueryTokens`），在 `MindDO` 中维护 NFKC 小写规整正文并在 SQL 层先过滤全库候选（结合精确短语优先、词频 IDF 加权与高频公共词溢出分项召回，避免超过 300 条后漏召回旧记录），同时给予显式来源加权；所有记忆与画像写入口均经 `containsSecret()` 拦截凭据与 Token。

## 2. 上下文投影、工具与自动化维护

- **信息墙投影（Context Projection）**：`workers/src/mind/projection.ts` 按每轮来访者域构建隔离的 `<turn-context>` 段落：
  - 主人交互与自主回合（`kind: "owner"`）注入 `mind-self`、`mind-owner`、`mind-memory`、`mind-commitments` 与待处理 `external-inbox`。
  - 外部受限回合（非主人私聊、群聊与来信，`kind: "external"`）仅注入公开自我设定、当前联系人的 `<mind-person>`（含称呼、关系与经凭据脱敏的画像备注 `notes`）及该发送方的 `shared_with_person` 记忆，严禁投影 `commitments`、`owner_private` 记忆与主人敏感画像；管理台「记忆 → 大脑」的联系人图谱支持行内编辑联系人画像与备注。
- **静态挂载与回合级权限**：所有会话均在 `ThreadDO("owner")` 内保持 11 个固定顶层工具以稳定前缀缓存：
  - `owner` 与启用记忆权限的 `autonomous` 回合可直接调用 `mind_recall` 只读检索，并在 `codemode`（`mind` 命名空间）调用 `mind_remember`、`mind_forget`、`mind_person`、`mind_commitment`、`mind_inbox`、`propose_action`、`proposal_list` 与 `proposal_decide`（其中 `proposal_decide` 仅限 `owner` 交互；子 agent 通过父线程只读 `mind_recall`）；`self_identity` 与 `owner_profile` 通过管理台 `PUT /admin/mind/{self,owner}` 维护。
  - `external` 外部回合永久锁定 `mind_write` 与 `mind_admin`：仅可通过 `external_action(action="note")` 记入 `external_unverified` 观察与 `external_action(action="relay")` 转交主人；白名单 QQ 启用 `mind_recall` 时由 `MindDO.searchExternalMemories` 在 SQL 层过滤仅返回 `public_self` 与对当前发送者可见的 `shared_with_person` 条目；外部邮箱来信回合额外允许 `external_action(action="mail_reply")`。
- **后台自动抽取（主人直接消息与外部 QQ 联系人分轨）**：`ThreadDO("owner")` 回合 `settle()` 时将主人直接发送的消息（管理台 Web 或 `QQ_OWNER` 私聊）以及非主人 QQ 会话消息（排除外部邮箱来信与主人在群聊中的发言）入队 `extract_queue`（上限 50，共享每日 200 次预算）。`alarm()` 异步抽取时，主人直接消息校验来源与 `confidence >= 0.6` 后写入 `owner_private`（`joule_verified`）；外部 QQ 消息（有效正文满 6 字）仅提取 `preference` 与 `fact`，且必须满足 `confidence >= 0.7` 与逐字 `quote` 原文核验后方按发言者绑定联系人并写入 `domain="person"`、`visibility="shared_with_person"`、`trust="external_unverified"`（每回合最多 3 条，`supersedes` 仅限取代同一联系人的非显式自动抽取条目）。
- **夜间整理与到期承诺闹钟**：每日 UTC 19:30（北京 03:30）由 `owner` 按三步执行整理，也支持通过管理台 `POST /admin/mind/consolidate` 手动触发并写入 `memory_consolidate` 审计事件。第一步执行 `dedupMemories()` 做精确规整去重。第二步执行 `semanticConsolidateMemories()` 开展语义整理：先核对有效记忆签名与水位并在无变化或无相似候选时零模型调用跳过，再按 `(domain, visibility, subject_person_id)` 分桶以词元与字符 n-gram 相似度构造限额候选簇（单次最多 12 簇、每簇至多 6 条、提示词上限 24,000 字节并优先覆盖近期变更条目）；模型输出经严格 JSON 与服务端规则校验，仅允许 `duplicate` 语义重复合并与 `supersede` 新事实替代旧事实（强制要求 `keepId` 更新时间不早于被替代条目），其余不确定或正负对比读数一律保留共存；所有非 `extractor` 来源记忆（包含管理台录入、编辑、恢复以及主人显式保存的条目，其中管理台恢复会将原 `extractor` 来源转为 `dashboard`）均受保护，不会被 `extractor` 条目替代或遗忘；淘汰条目统一软遗忘为 `status = 'forgotten'` 并在 `MindDO` 事务内二次校验有效性与同作用域约束，遇到超时或模型异常时仅记录 `semantic` 降级状态，不阻塞后续画像合成。第三步执行 `synthesizeMindProfile()` 按至少 5 条有效记忆合成更新 `MindDO` 主人画像并支持超长二次压缩。`MindDO.alarm()` 在 `commitments.due_at` 到期后自动向 `ThreadDO("owner")` 派发自主提醒或跟进回合。
