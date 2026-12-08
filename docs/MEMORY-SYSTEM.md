# 记忆系统设计

长期记忆按 `owner`、群聊（`group:<群号>`）、私聊（`private:<QQ号>`）分片存放在各自 `ThreadDO` 的 SQLite 中；管理台直接读取与修改目标 `ThreadDO` 及 `MindDO`，不经过中间展示副本。

## 1. 存储与检索

- **条目模型（`memories`）**：支持 `fact`、`preference`、`rule`、`commitment`、`episode` 五类与 `active`、`superseded`、`retired`、`orphaned`、`forgotten` 五种状态。除 `episode` 的 `since/until` 表示发生区间外，非 `episode` 条目超出 `until` 即退出默认召回（`mem_search history=true` 可查历史）。
- **去重与遗忘抑制**：按 `(ns, kind, 规整正文)` 计算 `hash`，结合 `subject`、`episode` 区间和 `commitment` 截止时间去重；用户再次显式记入或修改自动抽取条目时，将 `author` 升级为显式来源。软删除（`forgotten`）会阻止后台 `extractor` 重新写入同指纹内容，显式记住或管理台恢复可解除抑制。
- **中文分词检索**：使用 `Intl.Segmenter` 结合虚词切分做字面与关键词混合打分（`rankMemoryCandidates`），精确匹配与显式记录优先；无直接命中时标记为关键词降级结果。
- **凭据拦截**：所有记忆与画像写入口均经 `containsSecret()` 硬拦截，防止 Token/密码/认证头进入持久化存储。

## 2. 上下文注入、工具与后台流程

- **上下文注入**：系统提示注入 `<memory>` 段，包含 4 KiB 上限的核心画像正文与近期新增/更新（`deltas`，最多 10 条 / 1024 字）；未完成承诺独立注入每轮用户上下文（`turnContext` 的 `commitments` 段，最多 10 条），以保护系统提示前置缓存。
- **模型工具**：暴露 `mem_search`、`mem_remember`、`mem_update`、`mem_forget`（单回合写上限 20 次；`owner` 私聊及 `owner` 网页管理会话支持通过 `subject=group:/private:` 跨会话写入，目标 DO 反向核验 `owner` 当前代次消息后落库；子 agent 仅通过父线程 RPC 只读 `mem_search`）。
- **后台自动抽取**：回合 `settle()` 后对已启用命名空间（默认 `owner`）入队 `extract_queue`（上限 50，每日每会话预算 200 次），`alarm()` 异步执行，已禁用自动抽取 `commitment`（仅由显式工具管理）；抽取时校验消息来源（单条消息可回退关联）与可选 `quote` 原文存在性及 `confidence >= 0.6`，遇到显式记忆直接跳过不覆盖。
- **夜间整理（UTC 19:30 / 北京 03:30）**：执行精确去重、将超 14 天无截止时间的历史自动抽取待办归档为 `retired`，并在有效条目达到至少 5 条（`PROFILE_SYNTHESIS_MIN = 5`）且有增量变更时自动合成更新 4 KiB 核心画像（支持超长二次压缩）；显式遗忘记忆会异步触发画像自愈重建。

## 3. 统一大脑 MindDO 与信息墙投影

Joule 通过全局单例 `MindDO`（`workers/src/mind/`）将跨通道的人格、主人认知与长期记忆统一到一个事实源：

- **数据结构**：包括 `self_identity`（自我名字、设定、边界与表达风格）、`owner_profile`（主人概况与偏好）、`people` 与 `person_identities`（跨 QQ / 邮箱 / GitHub / Web 联系人图谱）、`memories`（按 `domain` 与可见性存储）、`commitments`（支持 `active` / `done` / `cancelled` 状态并可带 `due_at`）、`external_inbox`（外部来信与汇报分诊队列）以及 `action_proposals`（Tier 2 动作审批单）。
- **分级可见性与信任级别**：
  - `visibility` 分为 `owner_private`（仅主人与工作流可见）、`shared_with_person`（仅在与绑定联系人的外部会话及其主人上下文中投影）与 `public_self`（Joule 对外公开的身份设定）。
  - `trust` 分为 `owner_direct`、`joule_verified` 与 `external_unverified`（外部通道记录的未核实观察）。所有写入同样经过 `containsSecret()` 凭据拦截。
- **信息墙投影（Context Projection）**：`workers/src/mind/projection.ts` 按当前线程构建隔离视图：
  - `owner` 与 `work:*` 注入 `mind-self`、`mind-owner`、`mind-commitments` 与待处理 `external-inbox`。
  - `ext:mail:*` 与普通 `group:*` / `private:*` 仅注入公开自我设定与该联系人的 `shared_with_person` 记忆，严禁投影 `commitments`、`owner_private` 记忆与主人敏感画像。
- **主人与外部工具集**：主人工作线程注册 `mind_remember`、`mind_recall`、`mind_forget`、`mind_person`、`mind_commitment`、`mind_inbox`、`propose_action`、`proposal_list` 与 `proposal_decide`（`self_identity` 与 `owner_profile` 通过管理台 `PUT /admin/mind/{self,owner}` 维护，不向模型暴露工具）；外部邮件与群/私聊仅注册低权限的 `note_observation`（标记为 `external_unverified`）与 `relay_to_owner`（投入 `external_inbox` 并唤醒主人摘要；自有邮箱会话额外开放 `mail_thread_reply`）。
- **幂等非破坏性回填与到期闹钟**：`MindDO.ensureBackfill()` 可从 `ThreadDO("owner").legacyMindSnapshot()` 幂等同步旧版画像、未过期活跃记忆与待办承诺而不删除原表；`MindDO.alarm()` 在 `commitments.due_at` 到期后自动派发工作流回合（`work:commitment:<id>`）提醒或跟进承诺。
