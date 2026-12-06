# 记忆系统设计

长期记忆按 `owner`、群聊（`group:<群号>`）、私聊（`private:<QQ号>`）分片存放在各自 `ThreadDO` 的 SQLite 中；管理台列表从 `RequestsDO` 展示副本读取，写操作直接落到目标 `ThreadDO` 并刷新展示副本。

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
