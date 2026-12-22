# 记忆系统设计

Joule 采用全局单例 `MindDO` 作为唯一长期记忆与认知事实源。管理台与所有 `ThreadDO("owner")` 回合均直接读写 `MindDO`，不再维护分会话的独立记忆表。

## 1. 统一大脑 MindDO 与存储检索

- **数据结构**：`MindDO`（`workers/src/mind/`）维护以下核心表：
  - `self_identity`：自我名字与统一自我设定（含人格定位、风格与边界，投影上限 `3,200` 字），全通道共用同一份自我认知。
  - `owner_profile`：夜间合成的主人画像摘要（上限 `2,500` 字，UTF-8 `4 KiB`），仅保留协作角色、技术关注与工作习惯，排除具体住址、财务金额与私人账号细节。
  - `people` 与 `person_identities`：跨 QQ、邮箱、GitHub 与 Web 的联系人档案及多通道身份绑定，支持新增、修改、解绑通道标识、合并重复档案与删除清理。
  - `memories`：去掉 `fact/preference/rule/episode` 类型枚举，按归属域 `domain`（`self`、`owner`、`person`、`world`、`project`，`commitment` 仅作历史与管理台 6 域兼容）、可选归属主体 `subject`（如 `DNF`、`cs-agent`、`CS2`，NFKC 规整上限 60 字）、三级可见性 `visibility`、关联联系人 `subject_person_id` 与真实时间有效期 `valid_from` / `valid_until`（毫秒时间戳，纯日期截止按北京时间当日 `23:59:59.999` 闭区间解析）存储，并通过 `forgotten_reason` 区分手动遗忘墓碑（`manual`）、演进替代（`superseded`）、语义合并（`merged`）、去重归档（`duplicate`）与过期归档（`expired`）。
  - `commitments`：独立承诺与待办表，支持 `active`、`done`、`cancelled` 状态与可选截止时间 `due_at`，按归一化标题自动合并同作用域活跃待办，并支持完整 UUID 或上下文中的 8 位短 ID 前缀（`#1eb9dcab`）更新、办结、取消与重开。
  - `external_inbox` 与 `action_proposals`：外部通道转达收件箱（同样支持 8 位短 ID 确认或忽略）与 Tier 2 高风险动作审批单。
  - `mind_meta`：记录遗忘、过期或订正 `owner_private` 记忆后的 `profile_rebuild_needed` 重算标记；`MindDO.overview()` 直接在 SQL 层聚合未过期活跃记忆按 `domain` 与 `visibility` 的精确分布。
- **分级可见性与信任级别**：
  - `visibility` 分为 `owner_private`（仅主人与后台自主回合可见）、`shared_with_person`（仅在与对应绑定联系人的外部对话及主人检索中可见）与 `public_self`（Joule 对外公开的身份设定）。
  - `trust` 分为 `owner_direct`、`joule_verified` 与 `external_unverified`（外部通道记录的未核实观察）。
- **去重、有效期实时过滤与手动墓碑隔离**：按 `(domain, visibility, subject_person_id, 规整正文)` 对未过期有效（`active`）记忆精确去重（折叠大小写、全半角、空白与句子标点差异，保留 `+`/`-`/`−` 正负号及数学、货币、单位等语义符号）。所有实时投影、默认检索（`includeHistory=false`）、画像合成、语义聚类、总览统计与管理台活跃列表均默认排除 `valid_until <= now` 的已过期记忆（出站隐私安检的 `owner_private` 红线保持按 `status='active'` 兜底，避免会话中途过期的旧上下文漏检）；传入 `mind_recall(includeHistory=true)` 可回溯 `superseded`、`merged` 与 `expired` 历史条目。写入遇到同范围有效条目时返回已有条目并按需升级 `author`、保留未传入的主体/有效期或应用 `supersedesId`。管理台编辑（`PUT /admin/mind/memories/:id`）与恢复（`POST /admin/mind/memories/:id/restore`，恢复已过期条目时自动清除过期 `valid_until`）若与同范围有效条目冲突则返回 `409`（`mind_memory_conflict`）。仅手动遗忘未过期条目（`forgotten_reason = 'manual'`）作为永久防重抽墓碑拦截后台 `extractor`；对未归档的已过期条目执行归档/遗忘时写入 `forgotten_reason = 'expired'`，与演进替代（`superseded`）、语义合并（`merged`）一样不拉黑日后合法抽取。
- **中文分词、主体与联系人检索及凭据拦截**：使用 `Intl.Segmenter` 结合虚词切分做字面与关键词 IDF 加权打分（`segmentQueryTokens`），维护合并 `subject` 与正文的 NFKC 小写规整列 `text_norm`，并支持超过 300 条后的罕见词溢出分项召回与按 `subject` 过滤。主人调用 `mind_recall` 时默认仅在查询词或 `personId` 命中 `people` 姓名与渠道账号时放行对应联系人的 `external_unverified` 观察记忆（无需预先反查联系人 UUID）；显式传 `includeExternal=true` 可跨全库纳入未核实观察，显式传 `includeExternal=false` 则严格排除全部 `external_unverified` 条目。所有记忆、主体名、画像、联系人备注与承诺写入口均经 `containsSecret()` 拦截凭据与 Token。

## 2. 上下文差异投影、工具与自动化维护

- **System Prompt 窗口锚定、按人出场差异冻结、LLM 自主检索与出站隐私安检**：
  - `workers/src/thread/runtime.ts` 与 `workers/src/mind/projection.ts` 不对用户原话做机械关键词硬塞，也不拼接易抖动的分域条数索引或单独常驻规则块，而是将静态与准静态记忆统一收进会话 System Prompt：`<mind-self>` 承载 `self_identity` 与未过期的 `public_self` 公开自我原则（上限 3 条），`<mind-owner>` 承载 `owner_profile.summary` 与快照时刻尚未合入夜间画像的近期未过期新记忆（上限 6 条，附归属主体与有效期标注），并附带外部回合仅供内部知晓且严禁外泄非公开信息的边界说明。活跃对话期间固定复用已展示段落而不做中途改写，仅在新开会话、会话重置、上下文压缩或闲置满 65 分钟后通过 `MindDO.systemPromptSnapshot()` 刷新，其余过往事实、特定任务流程与项目细节全部交由模型按意图主动调用 `mind_recall` 检索。
  - `workers/src/thread/turn-context.ts` 在单一 `ThreadDO("owner")` 连续会话内按发言者身份（`speakerKeyOfRow`）对回合动态段落执行**只增不改差异冻结**：主人回合不再向 `<turn-context>` 注入 `<mind-memory>`，仅首次锚定并按变化增量更新 `mind-commitments` 与 `external-inbox`（清零时写入一次性清空提示），历史消息原文保持不动以稳定命中提示词前缀缓存。
  - 当切换到外部人员开启新回合时，系统按 `(channel, senderId)` 确定性识别联系人并在 `<turn-context>` 注入该发言者的 `<mind-person>`（经脱敏）及其名下未过期 `shared_with_person` 专属记忆（上限 6 条，超出提示按需调用 `mind_recall`），同一外部联系人连续发言不重复注入，绝不投影 `owner_private` 记忆、主人画像、活跃承诺或外部收件箱。
  - 外部通道调用 `send_message` 或 `external_action(action="mail_reply")` 真正出站前，除执行 `redactInPlace` 凭据脱敏外，还经 `workers/src/mind/privacy-guard.ts` 执行**无历史上下文的出站隐私安检**（先做高特异私密原文重叠速查，再由独立背景模型对照主人私密红线与当前发言者白名单做语义判定，审计记录 `privacy_guard`），一旦检出透露主人非公开画像、待办、收件箱或近期私聊内容即返回 `privacy_guard_blocked` 拦截重回。
- **静态挂载、回合级权限与审计**：所有会话均在 `ThreadDO("owner")` 内保持 11 个固定顶层工具以稳定前缀缓存，记忆检索与写入均记录 `memory_recall` 与 `memory_write` 线程审计事件：
  - `owner` 与启用记忆权限的 `autonomous` 回合可直接调用顶层 `mind_recall`（支持 `domain`、`subject`、`includeExternal` 与 `includeHistory`），并在 `codemode`（`mind` 命名空间）调用 `mind_remember`（支持 `domain`、可选 `subject`、`validFrom`、`validUntil`、传 `id` 原地修改或传 `supersedesId` 替代旧条目）、`mind_forget`、`mind_profile`（读取自我设定与主人画像，修改仅限主人交互回合）、`mind_person`（`list` / `upsert` / `link` / `unlink` / `merge` / `delete`）、`mind_commitment`（`list` / `create` / `update` / `complete` / `cancel` / `reopen`）、`mind_inbox`、`propose_action`、`proposal_list` 与 `proposal_decide`。
  - `external` 外部回合永久锁定 `mind_write` 与 `mind_admin`：仅可通过 `external_action(action="note")` 记入 `external_unverified` 观察、`external_action(action="relay")` 转交主人收件箱，以及在外部邮箱来信回合调用 `external_action(action="mail_reply")` 原路回信。
- **后台自动抽取（主人直连与外部 QQ 联系人分轨）**：`ThreadDO("owner")` 回合落定时将主人直连消息（管理台 Web 或 `QQ_OWNER` 私聊）以及非主人 QQ 会话消息（排除外部来信与主人在群聊中的发言）入队 `extract_queue`（上限 50，共享每日 200 次预算）。抽取结果不再划分 `kind`，改为提取归属域 `domain`、可选归属主体 `subject` 与真实有效期 `valid_from` / `valid_until`（纯日期截止自动解析至当日北京时间 `23:59:59.999`；已过期条目直接丢弃）。主人直连消息满足 `confidence >= 0.6` 写入 `owner_private`（`joule_verified`）；外部 QQ 消息（有效正文满 6 字）仅提取发言者本人信息（严禁对助手或主人的规则指令），满足 `confidence >= 0.7` 与逐字 `quote` 核验后绑定发言者写入 `domain="person"`、`visibility="shared_with_person"`、`trust="external_unverified"`。
- **夜间到期归档、语义整理与脱离旧画像重算**：每日 UTC 19:30（北京 03:30）或通过管理台 `POST /admin/mind/consolidate` 按四步执行整理并记录 `memory_consolidate` 事件。第一步 `expireMemories()` 将 `valid_until <= now` 的过期记忆归档为 `forgotten_reason='expired'`，若涉及 `owner_private` 则同步置位 `profile_rebuild_needed`。第二步 `dedupMemories()` 做精确规整去重。第三步 `semanticConsolidateMemories()` 按 `(domain, visibility, subject_person_id)` 分桶构造相似候选簇（单次最多 12 簇、每簇至多 6 条、提示词上限 24,000 字节，向整理模型提供 `subject` 与有效期区间以避免误合并不同主体或不同周期事项），支持 `duplicate`、`merge`（仅限纯 `extractor` 互补条目）与 `supersede`，显式与管理台编辑条目受严格保护。第四步 `synthesizeMindProfile()` 优先选取显式与近期未过期 `owner_private` 记忆更新 `owner_profile.summary`；若此前发生过 `owner_private` 记忆遗忘、过期、订正或语义替代，`MindDO` 自动携带 `profile_rebuild_needed` 标记使本次合成脱离 `<当前画像>` 纯从现存有效记忆重算，彻底清除已过期或已遗忘旧事实。`MindDO.alarm()` 在 `commitments.due_at` 到期后自动唤醒 `ThreadDO("owner")` 自主回合推进或提醒主人。
