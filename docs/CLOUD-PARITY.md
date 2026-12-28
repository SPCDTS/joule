# 云端功能、契约与资源预算

项目统一运行在 Cloudflare Workers；主、子 agent 随当前模型使用 DeepSeek、Google Gemini 或 OpenAI 的服务端搜索，订阅生图使用已授权的 Codex 账号（见 [最终答复、联网搜索、网页抓取与订阅生图](#34-最终答复联网搜索网页抓取与订阅生图)）。管理台界面与接口见 [管理台](ADMIN-CONSOLE.md)。

## 1. 资源预算与默认限制

| 项目 | 默认限制 |
| --- | --- |
| 容器 | LayerFS 持久化容器使用 `basic`（1 GiB）；按需启动，基础空闲 3 分钟后停止（活动保温与推理期定向预启动默认关闭），不设每日时长、单次寿命或全局并发配额 |
| LayerFS 工作台 `/workspace` | 唯一容器工作区后端：无 48 小时过期；经代理 R2 前缀写入（单对象上限 64 MiB，单工作区默认上限 1 GiB，`LAYERFS_MAX_BYTES` 可配），由按 Store 隔离的 `LayerfsQuotaDO` 执行原子预留与定期对账 |
| LayerFS 挂载槽位 | 每个容器 17 个。父工作区 `/workspace` 占 1 个，未回收的共享分支和只读快照合计最多 16 个 |
| 沙箱自动导出 `/out` | 单次最多 10 文件 / 20 MiB；命令退出后自动导出至 7 天 `r2://.tmp/...` |
| 持久对象 `r2://` | 常规工具单文件上限 10 MiB；`r2_transfer_link` 流式直传上限 100 MiB，与容器工作台分离长期保存 |
| Skill 加密状态 | `/opt/skill-state` 上限 50 MiB / 单文件 10 MiB / 20,000 项，保留最近 3 版密文 |
| 子任务 | 不设固定并发、默认期限或模型调用次数；显式设置 `timeoutMs` 才按截止时间取消 |
| 模型请求体 | 上限 18 MiB；达到 12 MiB 的历史按最近约 4 MiB 字节预算触发追加式压缩，单条大请求超限快速失败 |
| Worker CPU | 每次调用 30 秒活跃 CPU（网络等待不计入） |
| 发送账本 | 最多 5,000 条（待发 `queued + sending` 上限 200）；正文保留 30 天（单条 4,000 字、10 附件），紧凑回执 90 天 |
| 通用告警 | 最多 500 条（单条 1,000 字）；列表最多 200，Cron 待通知最多 10 |
| 请求明细 | 7 天 / 128 MiB（工具追踪上限 50,000 条）；请求元数据 30 天 / 最多 20,000 条 |
| 后台任务 | 复用既有 5 分钟与每日 UTC 19:30 维护计划；管理台按需加载，不增加后台轮询 |

工作区只读 `r2://` 访问不唤醒容器；账本、告警、工作区 GC 均按有界批次执行，不扫描整个 R2 桶。价格与规格参考 [Cloudflare Containers](https://developers.cloudflare.com/containers/platform/limits/)、[R2](https://developers.cloudflare.com/r2/pricing/) 与 [Workers](https://developers.cloudflare.com/workers/platform/pricing/)。

## 2. 权限、发送账本与运维契约

BridgeDO 是 QQ 唯一发送事实源，RegistryDO 保存授权、技能 CAS 与运维设置。以下均为内部 RPC，模型只能调用 Thread 安装的工具。

### 2.1 发送账本与恢复

- `Bridge.deliver({ id, operationAt, runId, target, text, atUserId?, attachments?, source })`：
  - `id` 必须稳定（如 `thread/generation/taskId`），同 ID 不同载荷抛 `delivery_payload_conflict`，同 ID 重放直接返回原回执。
  - `operationAt` 为宿主持久记录的操作创建时间（毫秒），重试不得改成当前时间；新操作只接纳最近 30 天且大于 `minimumOperationAt` 拒绝水位的记录。
  - `source = { thread, inputId, generation, scope }`；每次 `queued` 实际发帧前调用 `Thread.validateDeliverySource(source, target)` 核验 QQ 回复入口、当前 generation 与跨目标授权。
  - 状态机：`queued / sending / sent / unknown / failed / rejected`。发帧前同步持久化 `sending`、`echo` 与连接 ID；DO 重建将 `sending` 标为 `unknown`，`unknown` 永不自动重发，迟到回执按 `echo` 结算。
  - 同一 `runId + group` 串行发送，仅首条携带群 `@`（`unknown` 保留占位，明确失败释放占位）。
  - `reconcile(id)` 只读查询历史消息，仅当本人、目标、时间窗口、完整消息段、平台消息 ID 与唯一匹配全部成立时才认定 `sent`（附件与含糊匹配维持 `unknown`）。
  - `cancelQueued({ thread, generation })` 将旧代次 `queued` 置为 `rejected` 并保留墓碑；容量回收前原子推进 `minimumOperationAt` 水位。
- `chats(refresh?)`（5 分钟缓存）、`getMessage`、`getFileAttachment` / `getImage` / `getRecord` / `getFile` 为只读查询接口（历史消息查询仅在 `reconcile(id)` 内部使用）；跨目标发送授权**不授予**历史读取权限。

### 2.2 统一主人权限、技能与运维配置

- **单主人与隔离通道**：管理台 `admin:web` 与可选的 `QQ_OWNER` 统一识别为主人（`workers/src/identity.ts`）。已移除外部多租户能力授权、`ScheduleDO` 非主人调度及跨主线程 `agent_send`；白名单 QQ `group:<id>` 与 `private:<id>` 以 `sandboxed` 信任级运行在 `toolPolicy.external` 动态策略下（可用能力严格隔离于 `ext:<scope>` 沙箱与媒体），严禁任何高危或控制面工具。
- **分级自治与提案（`ActionProposal`）**：`trust: "trusted"` 后台回合（`schedule` / `peer`）支持 Tier 0/1 工具自动执行；当 `toolPolicy.background` 启用 `mcp_tools` 时，可信后台回合及其派出的子任务可直接执行已授权的 MCP 与设备工具；Tier 2 邮件外发（`mail_send`、`gmail_send`、`outlook_send`、`outlook_reply`）由 `beforeTool` 自动拦截并写入 `MindDO` 的 `action_proposals` 队列，生成 `#8位短ID` 供主人在 IM 或管理台批准，主人直连回合批准并执行后由 `afterTool` 自动标记为 `executed`。
- **技能 CAS**：`skillRevision` / `skillPublish(input, expected | "absent")` 原子 CAS，所有变更递增独立修订防 ABA（自我设定已统一收敛至 `MindDO.self_identity`）。
- **运维配置与告警**：`opsSettings` / `putOpsSettings` 独立 CAS，管理发送限速（默认每会话 6/分、60/时、全局 30/分、熔断 60/10 分）、告警节流（同类 10 分钟、owner 私聊 30 分钟）、各线程保留期与整理开关，以及 `sandbox` 生命周期开关（`keepalive` 与 `prewarm` 默认均关闭，支持 `SANDBOX_KEEPALIVE_ENABLED`、`SANDBOX_PREWARM_ENABLED`；`inlineCommit` 默认开启、支持 `SANDBOX_INLINE_COMMIT=0` 切回双调用）。修改 `PUT /admin/ops-settings` 时同步失效 `owner` 与隔离沙箱的策略缓存。`Thread` 回合结算调用 `recordTurn`；网页来源告警仅在管理台展示。5 分钟 Cron 驱动 `Bridge.tick()` 与 `Registry.opsTick()`。

## 3. 私有媒体、持久工作区与 Code Mode 文件环境

所有对象位于私有 R2 绑定 `ASSETS` 的 `joule/v1/` 前缀，作用域完全由宿主授权层决定，模型不能指定任意 R2 key 或 namespace。

### 3.1 私有媒体与 NapCat 附件回传

- `MediaRepository`（`workers/src/media/repository.ts`）固定作用域，单资产上限 10 MiB，`AssetRef = { id, scope, sha256, bytes, mime, name, kind }`（`image | file | audio | video`）。`issueUrl` 签发 5 分钟（最长 600 秒）单对象随机票据 `/media/object?token=...`，不含管理口令或原始 scope；`POST /media/assets/<scope>` 与 `GET /media/assets/<scope>/<id>` 媒体上传下载要求管理员鉴权（Bearer 或 `HttpOnly` 会话票据）。
- 图片、音频、视频可与文字同条发送；普通文件走独立 `upload_group_file / upload_private_file` intent（成功 ACK 允许无 `messageId`）。
- 本机 NapCat 启用 `enableLocalFile2Url: true` 后，Bridge 从 `get_file` 和 `get_image` 接收并校验文件字节，普通文件优先使用消息中的 `file_id`。单附件上限为 10 MiB。下载 HTTP(S) 链接时逐跳检查公网地址。
- `readIM(action="media")` 默认将图片、文件、语音与视频保存为私有 R2 对象 `r2://.tmp/<时间戳>/attachments/<内容哈希>/<文件名>` 并返回 `path`（可直接交给 `read`、`generate_image` 或 `sendIM`）。可写会话传入 `saveTo`（`/workspace/...` 或相对路径）时会同时复制到当前容器工作台。一条消息有多个附件时用 `kind` 或 `ordinal` 选择文件。
- `readIM(action="history"|"message")` 查询会话历史消息或单条消息全文及其引用原文（非委派的 `trusted` 回合，含主人直连、定时任务与可信 Peer，可传 `target="qq:group:ID"` 或 `"qq:private:ID"`）。当外部域启用 `readIM` 时，群聊被 `@` 或引用触发的新回合会自动在 `<group-context>` 冻结注入本群自上次触发以来最近 2 小时内最多 12 条未撤回旁白消息（先脱敏后截断，总长上限 1,400 字），更早记录与单条完整原文仍由 `readIM(action="history"|"message")` 按需查询。
- `createMediaExtension` 注册 `readIM`，由宿主 `lookupHostMedia` 校验当前 scope 与目标，每次最多解析 5 个附件；`sendIM` 由线程运行时统一注册，支持纯文本与最多 10 个附件混合发送（Web 合并为单条输出，QQ 自动将正文与图片合并发送、文件逐个独立上传）。同一 QQ 会话的 `sendIM` 正文或图片消息末尾会自动附加会话状态行（`⏳ 状态：运行中` / `⏳ 状态：后台运行中` / `✓ 状态：已结束`），Web 回复与跨通道推送不附加。

#### QQ 附件诊断与阶段日志

- **阶段与关联**：附件工具在 `start` / `success` 阶段向控制台输出结构化 `media_stage` 日志，生产环境的 `failure` 阶段经 `logDiag` 重定向为 `event="media_stage_failed"`（写入 `ops_logs`）。每次调用生成随机 `traceId`（失败结果返回同一编号），用于关联 `media_recall` / `media_send` 审计。拉取阶段涵盖 `authorize/repository/recall/lookup/metadata`、`get_msg`（仅限本会话已持有消息且本地媒体记录为空时回退查 OneBot）、`resolve_url`（文件与视频用 `get_file`，图片用 `get_image`，语音用 `get_record`）、`download`、`asset_get`、`object_write`（默认写入 `r2://.tmp/...`）、`workspace_write`（传入 `saveTo` 时）与 `audit`（审计失败不影响业务成功，也不覆盖原业务错误）；出站 `sendIM` 仅记录 `export` 阶段与 `media_send` 审计。
- **有界性与隐私**：工具最多选择 5 个附件（`ordinal` 范围 1～100），耗时限制在 `0..86400000` 毫秒。错误码采用显式白名单（OneBot 区分 `onebot_failed` / `onebot_timeout` / `onebot_disconnected`，仅保留有界整数 `retcode`；HTTP 仅记录 `100..599` 状态码）。日志与审计绝不记录 token、URL、文件名、文件内容或消息正文；`message_id` 仅保留 ≤20 位有符号数字（其余记为 `redacted`），`scope` 仅接受 `owner` 或数字 QQ 会话。普通文件只有本机路径时返回 `napcat_file_content_missing`（在 NapCat 开启 `enableLocalFile2Url` 可解决）。
- **排障方式**：在管理台「诊断 → 健康」筛选 `event=media_stage_failed`；因 UI 日志列表不展示 `detail` 字段，按 `traceId` 关联请查询 `GET /admin/logs?event=media_stage_failed`、`ops_logs` 工具或 Worker 日志（生产失败事件含 `code`、`status`、`thread` 及 `detail.{traceId, stage, ms, retcode?}`，受 60 秒 5 次限流）。同一编号出现 `object_write success`（或 `workspace_write success`）、`audit failure` 表示资产已成功落盘，勿因审计失败重试导入。

### 3.2 沙箱工作区与持久文件

- `SandboxDO` 的 Cloudflare 容器统一采用 LayerFS 持久化后端：容器挂载 LayerFS FUSE 至 `/workspace`（默认 cwd），每次写操作或正常退出的 `bash` 执行完成后（`inlineCommit` 开启时 `bash` 与提交检查在单次 `container.exec` 内顺序完成，关闭时回退为 `exec` 后独立调用 `layerfsCommit`；`edit` 仅解析一次路径）向独立的 `layerfs-store-worker`（Service Binding `LAYERFS_STORE`）发起 `workspace commit --detail --json` 检查或提交版本历史。助手与工作区严格区分五态提交结果（`committed` 实际新提交、`unchanged` 无变更、`skipped` 未调用、`failed` 提交失败、`unknown` 缺少判据或字段冲突降级），不把无变更或旧版缺判据响应误记为新提交，并保持原操作成功、持久化和 `op_history` 幂等重放语义不变。冷/热操作的执行、CLI 步骤、容器资源摘要与提交分段计时均持久化于 `SandboxDO` 有界窗口中（详见 [LayerFS 提交状态与分段计时](ADMIN-CONSOLE.md#layerfs-提交状态与分段计时)），容器内仅获短时、限前缀的 `/_internal/layerfs/*` 代理凭据（不注入用户 `bash` 环境），`/workspace` 内缓存随工作区保留，不设 48 小时自动过期，可通过管理台或周期任务清理无用文件并执行存储回收。S3 代理写入由按 `storeKey` 隔离的 `LayerfsQuotaDO` 维护原子配额账本（`reservePut` / `commitPut` / `settlePutAfterError`），同键写删串行化、异键并发预留，稳态写入无需每次全前缀 `LIST` 扫描；遇既有未建账 Store 执行一次有界扫描，若发生列表截断、写入结果未知或账本服务中断则保持保守锁定并禁止放宽限额，待删除、GC 或周期对账（6 小时）核实实际 R2 用量后恢复。每个工作区的存储键由 `store_epoch` 隔离，重置或回收后自动轮转至全新 `LayerfsStoreDO` 实例。升级时旧 `workspace_config` 或资源记录上的遗留 `storage="scratch"` 字段会自动忽略并按 LayerFS 运行，历史 `<scope>/scratch/` R2 对象与 `workspace_scratch` 表由 `gc` 和 `purge` 清理。版本配套与旧存储对象迁移流程见 [LayerFS 存储服务与升级条件](DEPLOY.md#layerfs-存储服务与升级条件)。
  - **按 Store 统计读取量**。Joule 在 R2 代理按验签后的 `storeKey` 记账。整对象 GET（200）的请求数和字节数分别计入 `getRequests`、`getBytes`。Range GET（206）单独计入 `rangeGetRequests`、`rangeGetBytes`，字节数按响应范围计算，最多到对象末尾。LIST、404 和 416 均不计入。多个沙箱共用同一 Store 时，汇总只取一份账本。读取统计在后台写入，失败不影响响应，可能漏计。
    - `SPCDTS/layerfs@a6c64995` 的守护进程已有内部函数 [`telemetry::cloudflare`](https://github.com/SPCDTS/layerfs/blob/a6c6499591f57085d6ba4274e0d1d6b13ec7b4b8/engine/crates/layerfs-daemon/src/telemetry.rs#L159)。该版本的 `operator/dispatch.rs` 尚未通过 CLI 或 RPC 提供读取、缓存与预取统计。网关计数无法区分按需读取与预取，也无法推算缓存命中率。
  - **Store 凭据续期**。Joule 在运行中的容器读取分支历史、查询分支头或检查重挂状态前，若凭据到期时间未知或剩余不超过 60 秒，就按原绑定权限原地更新 `ws`，保留现有挂载。读取遇到认证错误时再续期并重试一次。续期只更新命令行凭据，运行中的 LayerFS 守护进程仍使用启动时的令牌。Joule 将空闲回收时间限制在该令牌到期前 60 秒，届时若容器空闲就卸载并停机。
    - Store 网关对格式或签名错误返回 HTTP 401 `token_invalid`。验签通过后才区分 `token_store_mismatch` 和 `token_expired`。令牌过期后 30 分钟内，网关仅允许向对应 Store 的 `POST /v1/history/op` 提交无查询参数的 `gc_release` 或 `gc_mark_uncertain`。网关核实操作 ID 对应权限范围内仍活跃的分支挂载后才转发，并移除成功响应顶层的 `change_entries`，避免守护进程用过期令牌触发同步。
  - **卸载恢复**。停机或重置时，若 LayerFS 返回 `Failed` 且明确报告 `teardown custody retained at Detach; do not resend`，Joule 在没有其他操作运行且其余挂载可安全退出时记录 `warn` 事件 `workspace_detach_custody_recovered` 并销毁容器。若停在 `Close` 阶段，还须明确指定丢弃更改且确认 `stillMounted=false`，才可在销毁时恢复并记录 `workspace_close_custody_recovered`。若提交阶段超时后返回 `cliCode=Unknown`、`cliPhase=admission` 且报告 `original Commit custody retained`，仅在显式丢弃销毁且没有活动操作时恢复，记录 `warn` 事件 `workspace_commit_custody_recovered` 并销毁容器。忙碌、脏挂载、冲突、超时或可重试的卸载失败仍会阻止销毁。空闲停机连续失败达到 `MAX_IDLE_STOP_FAILURES=7` 后记录 `error` 事件 `sandbox_idle_stop_exhausted`，停止安排空闲停机 alarm，保留容器状态与 `workspace_ops` 的 `unknown` 记录，直到有活动、停机或显式重置。
- **命令输出预算、超时重置与 OOM 观测**：`bash` 单次输出合并上限为 48 KiB，同时存在 `stdout` 与 `stderr` 时按预算分别保留尾部与省略提示，并完整保留导出列表与退出状态；`exec` 超时或被信号终止时跳过本次工作区提交并立即重置容器，清除 `setsid` 等脱离进程组的残留后台进程；容器内子进程触发 cgroup `oom_kill` 时，`bash` 返回明确 OOM 提示，`SandboxDO` 累加 `oomCount` 与 `lastOomAt` 遥测并记录 `sandbox_exec_oom_killed` 诊断告警日志。
- **工作区准备、持久化与执行状态错误语义**：容器准备或 LayerFS 挂载失败统一返回 `workspace_setup_failed`，明确说明命令尚未执行且未产生命令副作用。该错误经结构白名单校验后仅保留 `failedStep`、`lastCompletedStep`、`errorClass`、`steps`、可选 `subStep`、`cliCode`、`cliDetailCode`、`cliPhase`、`connectionStep`、`cleanupFailed`、`stillMounted`、`cleanupCliCode`、退出码或信号名及耗时，绝不回传凭据、地址、容器路径或原始 `stderr`，并同步写入 `workspace_op_failed` 与 `sandbox_tool_failed` 诊断日志。命令已执行但持久提交受阻时，经封闭白名单校验 `CommitFailureSchema` 仅保留 `stage`、`errorClass`、可选 `cliCode`、`cliDetailCode`、`cliPhase`、`attempted`、`oomKilled`、`quotaRejected`、`exitCode`、`signal` 与耗时 `ms`，并按三类语义区分输出与日志（均不回传凭据、地址、路径、命令或原始 `stderr`）：存储配额或容量拒绝（`Capacity`、`NoSpace`、`TooLarge`、`ENOSPC`、`507`/`413` 或 `LayerfsQuotaDO.putRejectedQuota` 增量）返回 `workspace_quota` 并以 `warn` 级别记录；确定未落盘的提交拒绝返回 `persistence_failed`；提交超时、`oom_kill`、信号终止、容器断连、响应异常或返回 `Unknown`/`Unresolved`/`Stopped`/`attempted: true` 时返回 `operation_unknown`，在 `workspace_ops` 持久保留 `unknown` 状态、重置容器并禁止自动重放原有命令。
  - **已有分支校验**。当 `branch fork` 报告分支已存在时，Joule 先用 `branch get` 读取目标分支并核对分支标识，再解析基线并核对 `forked_from`。两次读取串行执行，避免并发打开本地数据库引发 `Busy`。校验失败时不重放写操作。
  - **分支子步骤**。`workspace_setup_failed` 在 `failedStep=branch` 时可通过 `subStep` 定位失败原因。`branch_fork` 表示创建分支失败，`branch_get` 表示读取目标分支或核对分支标识、派生来源失败。`branch_baseline_get` 表示读取基线分支失败，`commit_get` 表示按提交前缀查询基线失败。
  - **挂载容量**。`workspace_setup_failed` 在 `mount` 步骤返回 `cliCode=Capacity`、`cliDetailCode=Capacity` 或 `errorClass=cli_quota` 时，表示当前容器的 LayerFS 守护进程已用尽工作区挂载槽位，命令尚未执行。该上限与 R2 存储字节配额无关。其他准备步骤返回 `cli_quota` 时，需按步骤核查具体限额。
- **共享工作区一致性语义、分段耗时与并行路径**：
  - 入队时已有在途操作（`queuedAhead > 0`）就记一次竞争，即使等待不足一毫秒。空队列的 `queueMs` 固定为零，调度开销仍计入 `totalMs`。提前取消沿用同一计时口径。
  - 同容器的 LayerFS 挂载、重挂和卸载共用一把锁。即使工作区的 `queueMs` 为零，`setupMs` 仍可能包含挂载锁等待 `mountLockWaitMs` 和持锁执行 `mountLockHoldMs`。锁队列为空时等待记零。挂载助手的 `helperMs` 和 `steps` 细分持锁期间的工作，不能重复累加。默认工作区和各子挂载分别保留最近一次挂载样本。
  - 同一非分支 `sandboxId` 对应单个工作区执行队列，所有工作树操作（`bash`、`read`、`write`、`edit`、`readBlob`、`readSkillDir`）均通过对应 `WorkspaceManager.serial` 严格串行互斥，防止未提交半写入与异常回滚互相污染。
  - 针对 LayerFS 工作区，具备 `coding` 权限的 `trust: "trusted"` 回合（外部 `sandboxed` 回合禁止）可通过 `subagent(action="spawn", sandbox="branch" | "snapshot", sandboxPlacement?, commit?, autoCommit?)` 在同一 Store 上派生独立分支或只读固定快照，其中 `sandboxPlacement="isolated"` 另需主人直连回合（`isTrustedDirect`），避免全量新建空白池：
    - **共享挂载上限**。Joule 在首次挂载前为 `linux-host` 配置 17 个工作区挂载槽位。守护进程已运行时，`machine update` 返回 `InUse`，Joule 跳过本次更新并继续挂载。新的限额在守护进程下次启动时生效。父工作区占 1 个，默认 `sandboxPlacement="shared"` 的可写分支和只读快照共用其余 16 个。派发时即占位，任务结束或仅卸载仍占位，完成回收后才释放。
    - **派发前检查**。Joule 在读取父分支基线和自动提交前检查用量，并在串行创建分支前复查。满额时返回 `shared_submount_capacity` 和当前用量，不创建分支或子任务，也不自动切换隔离模式或容器规格。可用 `subagent(action="reclaim", id="…")` 回收已完成任务的共享分支或快照，或显式传入 `sandboxPlacement="isolated"` 使用独立容器。
    - **可写子分支（`sandbox="branch"`）**：基于父分支当前已提交头（或 `commit` 指定提交；设 `autoCommit=true` 时先自动提交父分支未落盘更改，否则保留警告）派生独立子分支。`sandboxPlacement="shared"`（默认）在同一 `SandboxDO` 容器内挂入独立 `/workspaces/m/<12位哈希>` 目录，复用冷启动容器并为每个子挂载点分配独立 `WorkspaceManager` 队列、操作计数与中止边界以并行执行。`sandboxPlacement="isolated"` 创建子 `SandboxResource` 与独立容器，并通过 `configureLayerfsBinding` 与网关分支作用域凭据（`branch_rw`）只写自身分支且只对自身分支注册或释放挂载租约，其 `purge` 与 `gc` 严禁删除共享 Store 的 R2 对象。
    - **快照权限**。Joule 对 `sandbox="snapshot"` 隐藏写入工具、拒绝文件写入并跳过提交。挂载本身仍可能被 shell 改动。共享快照沿用父容器凭据。隔离快照的只读凭据仅允许在绑定项目内限量预留 inode、维护本分支挂载记录，并在同一 Worker 实例内释放该令牌成功登记的租约。
    - **合并结果**。合并前检查目标工作区，快照不能作为目标。合并成功后先记录源提交、目标分支和合并结果，再刷新目标挂载。刷新失败会返回诊断，已完成的合并仍然有效。
    - **普通回收**。先阻止新操作。预检确认有未合并改动时解除限制。通过预检后等待在途操作结束，卸载共享子挂载或卸载并停止隔离容器，再核对分支身份及合并历史或基线差异。确认原分支已移除后才清理登记和隔离资源。强制回收也须检查活动引用和分支身份。
    - **批量合并**。仅非外部来源的主人会话可调用 `subagent(action="merge", id="…")` 或 `subagent(action="merge", ids=[...])`。两者必须选一。`ids` 须包含 1 至 16 个互不重复的小写子任务 UUID。Joule 执行前统一校验 `ids`、`targetBranch` 和 `expectedTargetCommit`。目标分支不能是 `main` 或以 `sn-` 开头。Joule 按输入顺序合并，按 `(parentSandboxId, project, intoBranch)` 区分目标。每个目标的首项使用传入的 `expectedTargetCommit`，后续项自动沿用上次推进目标的 `mergeCommit`。`unchanged` 和核实后的幂等跳过保留已知目标提交。幂等核验可补充未知的目标提交。已知提交无法核对或目标并发移动时拒绝合并。遇到首次失败、`conflict` 或 `parent_dirty` 时立即停止。后续项标为 `not_run`，整批返回错误。每个已执行项记录一次 `subagent_merge` 审计。批次结束时对每个已推进的目标调用一次 `refreshBranchMount`，即使中途失败也会刷新。
    - **批量回收**。仅非外部来源的主人会话可调用 `subagent(action="reclaim", id="…")` 或 `subagent(action="reclaim", ids=[...])`。两者必须选一。`ids` 须包含 1 至 16 个互不重复的子任务 ID。参数不合规时整批拒绝。Joule 按输入顺序逐项执行单项回收检查，单项失败仍继续，已回收项幂等跳过。`force=true` 对整批生效，不能绕过运行中任务、活动引用和身份检查。
    - **回收耗时**。每项分别记录预检 `preflightMs`、核验 `verifyMs`、卸载或停止容器 `detachMs`、移除分支 `removeBranchMs`、清理资源 `cleanupResourceMs` 与总耗时 `totalMs`。核验和移除分支时，父工作区历史操作的排队时间累计到 `historyQueueWaitMs`，计入总耗时，从对应阶段扣除。批量调用另计整批 `totalMs`，不含模型轮次间隔。详见[管理台计时说明](ADMIN-CONSOLE.md#layerfs-提交状态与分段计时)。
    - **遗留占用恢复**。Joule 以 Store 的 `gc_intent` 记录为准核验分支范围。预览中提供的范围字段也须一致。仅在占用记录有效、持有者身份一致且已证实停止时，才尝试非强制结算。释放前再次核对证据。持有者仍在运行或无法证实已停止时，保留占用并返回诊断。
  - 完全独立的空环境仍可传 `subagent(action="spawn", sandbox="isolated")` 或调用 `sandbox_create` 分配各自独立 `sandboxId`。跨子任务共享只读定稿输入或导出产物时可使用 `r2://`（`r2_list`、`read`、`write`、`edit` 与 `file_copy`），该路径直接访问 R2 `ObjectFiles`，不进入容器串行队列也不唤醒容器。`LayerfsStoreDO` 仅提供打包块同步与提交接口，不支持在容器外按单文件直接读取未导出工作树。
- **工作区与资源回收**：运行中容器的空闲停机期限由 `SandboxDO` alarm 驱动触发；单轮 `gc`（默认 dry-run）清理遗留历史归档前缀与超期操作结果对象，向 `LayerfsStoreDO` 发起 `/v1/gc/run` 并触发 `LayerfsQuotaDO` 对账。通过 `sandbox_create({label?})` 创建的隔离沙箱共占 256 个槽位，任务结束后可由主 agent 调用 `sandbox_delete({sandboxId})` 或在管理台「沙箱」一键回收（先停止容器并清空 LayerFS 前缀对象、`LayerfsQuotaDO` 账本与 `r2://` 对象再删除登记，非借用工作区同步递增 `store_epoch`；默认工作区或仍有运行中子任务的沙箱禁止删除）。对于需要保留工作区 ID 与 `r2://` 持久文件的非借用工作区（包括默认工作区），可在无运行中子任务与未回收分支或快照时，通过管理台「重置 LayerFS 存储」（`POST /admin/threads/:thread/workspace/reset-layerfs`）清空旧 `storeKey` 的 LayerFS 对象与提交历史、保留 `r2://` 持久对象，并递增 `store_epoch` 切换到全新 `LayerfsStoreDO` 实例；借用父 Store 的子沙箱禁止调用 `reset-layerfs`。
- **活动保温、定向非阻塞预启动与拆分遥测**：
  - **基线对照组**：保留 `SandboxDO.IDLE_MS`（3 分钟）作为基础空闲停机时间；`keepalive` 与 `prewarm` 默认关闭，开启与调参前先在真实测试环境对照延迟与额外容器秒数。
  - **活动保温（`keepalive`）**：仅当活跃窗口内真实容器操作（不含只读 `r2://`、管理查询及预热自身）达到最低次数时，才延长容器空闲期限（默认示例 10 分钟），同时通过 `SandboxDO` alarm 在 `idleExpiresAt` 准时卸载并停止空闲容器，并以 `setInactivityTimeout` 作为底层平台兜底。延长受连续次数与滚动 1 小时额外运行时长上限约束。
  - **推理期定向预启动（`prewarm`）**：仅在模型推理期通过异步非阻塞路径派发，不阻塞就绪的模型请求与 `ThreadDO.alarm()` 首行派发；仅对已授权 `coding` 且明确指明目标工作区的回合生效，普通闲聊、只读事件、外部来信及纯 `r2://` 查询均不触发。同一工作区并发预热与正式请求自动单飞合并；未初始化 `layerfs` 仅预热空容器而不提前初始化项目或分支，已初始化 `layerfs` 使用短时限前缀凭据按 `existingOnly` 只读预挂载；预热失败仅记诊断与指标而不中断主流程；会话重置、手动停止、停用编码权限、取消子任务或回收工作区时立即取消并清理未消费的预热容器。
  - **容器运行时长**。每个 `SandboxDO` 的 `totalContainerSeconds` 累加已结算周期与当前周期的运行秒数，包含按需启动、预启动等待和空闲保温。实时统计和停机结算都以最后一次操作后的空闲到期时间为上限。尚无操作时从启动时刻计算空闲期限。预启动命中后沿用同一周期，失败时计入已等待的时间。`extraContainerSeconds` 只统计保温和预启动的额外时长。同一周期的额外时长已包含在总时长内。升级时保留原有增量统计，已结束周期的总时长不回填。
  - **指标拆分口径**：`SandboxDO.telemetry()` 与 `lifecycleStatus()` 暴露 `running_base`、`running_keepalive`、`running_prewarmed`、`stopped` 与 `unavailable` 状态；容器空闲到期停机、未消费预热超时回收或状态查询发现逾期时均结算 `prewarmWasted` 与保温增量秒数。系统按 `turnId` 与目标工作区联合判定每回合首次容器操作（同一回合串行访问多个工作区时各工作区均单独计入 `firstOp`），分别统计冷启动比例、保温命中与额外秒数、预热命中/浪费/合并/错误率与额外秒数，以及首条命令 P50/P95 耗时；遥测与日志不记录原始命令、文件路径或凭据。
- **工作区与持久目录（`r2://home/`）**：`trusted` 直连回合与开启编码的 `trusted` 后台回合访问主人工作区（`r2://home/` 保存长期笔记、草稿与正式交付物，`/workspace` 为持久容器工作区）；`skill_inspect` 与 `skill_publish` 对主人直连交互回合及其派生的子任务续跑开放（`ownerTaskAllowed`）。白名单 QQ 外部回合、`sandboxed` Peer 与外部子任务启用编码时，统一隔离在独立的 `SandboxDO("ext:<scope>")` 与 `MediaRepository("ext:<scope>")`，无法读写主人工作区或跨会话文件；陌生邮件与事件分诊维持极简只读边界。管理台「沙箱」支持多工作区切换、多级目录树预览与在线编辑上传。

### 3.3 Code Mode 输出文件环境

主会话及获准使用相应工作区的子 agent 可以通过 Code Mode 访问独立的 R2 文件存储。同一个 Cloudflare 工作区资源使用同一个私有 key 前缀。容器工作台 `/workspace` 和 `r2://` 持久对象单独保存。

- `r2_list({prefix?,limit?,sandboxId?,workspace?})` 零唤醒列出有权读取的 `r2://` 持久对象目录（保留目录前缀末尾 `/`，支持 `""`、`r2://`、`/`、`.` 作为根目录，拦截 `.tmp` 与 `.tmp/`），返回 `{files:[{key,path,bytes,uploadedAt}],count,totalBytes,truncated}`。主人直连交互回合及其派生的子任务续跑还可传 `sandboxId` 或 `workspace:"qq:group:<id>"` 列出对应工作区。
- `write({path:"r2://...",content})` 与 `edit({path:"r2://...",edits})` 直接写入或局部编辑持久 R2 对象（拒绝保留前缀 `r2://.tmp/`，不唤醒容器）。建议长期文档统一保存到 `r2://home/...`。
- `read({path:"r2://..."})` 直接读取文本或图片；`file_copy({from,to,fromSandboxId?,sandboxId?})` 在 `r2://` 与容器路径（`/workspace`、`/out` 或相对路径）之间无损复制二进制或文本文件（单文件上限 10 MiB）。两处副本后续独立修改。
- `r2_transfer_link({direction:"upload"|"download",path?,filename?,ttlSeconds?,maxBytes?,oneTime?,sandboxId?,workspace?})`（对应 `toolPolicy` 的 `r2_transfer` 能力，默认对可信后台开启、对外部受限回合锁定）为私有 `r2://` 对象签发纯 HTTP API 的短时签名直链（TTL 默认 600 秒、范围 30 至 3,600 秒，流式上限 100 MiB，不经过 DO 内存也不唤醒容器）。上传路由为 `PUT` / 原始 `POST /t/u/<token>`（拒绝 `GET` 与 `multipart/form-data`，固定长度经 `FixedLengthStream` 直写 R2，无 `Content-Length` 的分块流按 8 MiB 分片走 R2 Multipart Upload，超限或失败自动 `abort()` 并释放锁以支持 TTL 内重试，完成后永久消费防二次覆盖；省略 `path` 时写入 7 天 `r2://.tmp/<时间戳>/transfer/<uuid>/<filename>`，传入持久路径时长期保存）。下载路由 `GET` / `HEAD /t/d/<token>` 返回 `Accept-Ranges: bytes` 与 `ETag`，支持单段 `Range` 请求（满足时返回 `206`，范围无效或不可满足时返回 `416`）；`If-Range` 仅在与当前 ETag 强匹配时应用范围，否则返回完整 `200`。默认链接可在 TTL 内重复下载，支持 `curl -C -` 续传；续传适用于默认 `oneTime:false` 的可重复链接，`oneTime:true` 仍由首次 GET 消费且严格单次有效。响应流直接透传 R2 对象体以避免在 Worker 内存缓冲或经 JS 流包装；服务端 R2 读取异常会返回 `500 download_failed` 并记录脱敏 `r2_transfer_download_failed` 诊断日志（不含令牌、URL 或文件名）。响应附 `Content-Disposition: attachment` 与 CSP 沙箱头。对于超过 10 MiB、超出 `file_copy` 上限的 `r2://` 文件，agent 可签发临时下载直链后在容器 `bash` 中用 `curl` 直接落盘到 `/workspace`。`token` 以随机 256 位不透明串的 `SHA-256` 哈希保存在 `RegistryDO` 的 `r2_transfer_tokens` 表中（活跃上限 500 条），绑定目标 `SandboxDO` scope，每次签发和每 5 分钟 `opsTick()` 自动清理过期记录。主人直连回合可传 `sandboxId` 或只读 `workspace:"qq:group:<id>"`（仅限下载）；主人受信任子 agent 仅可为自身工作区签发链接，只读子 agent 禁止签发上传链接。
- `image(block)` 和超长输出自动写入 `r2://.tmp/<时间戳>/codemode/...`，不唤醒 Linux 容器。系统每小时从 R2 清理一批已超过七天的自动输出和默认 QQ 附件，每批最多 1000 个，资源退出后仍可回收。`write` 写入的自选 key 长期保存；`.tmp/` 为系统保留前缀。要保留自动产物，可用 `file_copy({from:"r2://.tmp/...",to:"r2://home/notes/..."})` 存为持久对象，也可在管理台「沙箱」模块查看或删除。
- `tools.sleep({ms})`（`runtime` 命名空间，10 至 60,000 毫秒）基于 `pi-durable` 持久挂起机制与 DO alarm 唤醒，在 Code Mode 脚本中执行短时等待而不唤醒 Linux 容器，并保持脚本重放确定性。该工具随 Code Mode 授权开放且固定内联在 `<codemode>` 声明中（不被夜间低频排序挤出），短时等待必须使用 `tools.sleep({ms})` 而非 `bash("sleep ...")`；`readonly` 回合禁止调用，等待 Android 界面稳定优先使用 `android_wait_for_idle`，超过 1 分钟的定时任务使用 `schedule`。
- 当嵌套工具（如 MCP/Cua 工具或 `read`）返回图片块时，Code Mode 会在截断和持久化前剥离脚本返回值与文本输出中的原始图片 Base64，同时保留同级文本和 `structuredContent` 字段。若脚本未调用 `image(block)` 展示图片，结果尾部会追加未展示图片提醒。
- 主 agent 可以通过 `sendIM({attachments:[{path:"r2://...",as?}]})` 转发原始文件或图片。子 agent 汇报其资源 ID 和引用，主人可用 `r2_list({sandboxId,prefix?})` 或 `read({sandboxId,path:"r2://..."})` 核对内容再发送。需要复制到调用方容器时用 `file_copy({fromSandboxId,from,to})`。
- `owner` 会话及其派出的非沙箱隔离 `SubagentDO` 对 `<codemode>` 内联工具声明执行夜间低频衰减排序，内联声明总预算上限固定为 3,000 token。`ThreadDO("owner")` 共享会话冻结复用 `owner` 夜间快照，避免主客回合交替引发 `<codemode>` 前缀缓存抖动。`ThreadDO("owner")` 内的 `trusted` 回合在嵌套工具执行成功时累加 `pending_calls`。`ThreadDO("owner")` 内的外部 `sandboxed` 回合在外部策略允许的嵌套工具执行成功时累加 `pending_external_calls`。`readonly` 回合与执行失败的调用不计入 `codemode_tool_usage` 待结算用量。独立非 `owner` `ThreadDO` 与外部 `sandboxed` `SubagentDO` 保持隔离并使用默认轮询选择，既不继承快照也不回流用量。`owner` 非沙箱隔离子任务在派出或通信时继承并本地持久化冻结父会话当前快照以独立排序自身可用工具子集，汇报完成时将成功执行的嵌套工具调用计数幂等归并回 `owner` 的 `pending_calls` 待结算账本。动态 MCP 工具自动剥离末尾 12 位十六进制摘要后缀，用量账本与快照上限收敛为 256 个工具键。每日 UTC 19:30 维护任务按衰减系数 `0.85` 结算 `codemode_rank_snapshot`：`trusted` 单日计次上限为 `6`，外部 `sandboxed` 单日计次上限为 `2`，同一工具单日合并计次上限为 `6`，结算后清零待结算计数并清理得分低于 `0.05` 的冷门记录。同 UTC 自然日重复执行或时钟回拨保持幂等不重复衰减，跨多日离线后恢复执行时单次结算有意仅衰减一步以平滑保留常用工具权重。非空快照下，日间新启用的零权重动态 MCP 服务优先预留 1 个轻量工具声明槽位，其余预算依次分配给高权重常用工具与轮询补位，未内联工具仍通过 `api()` 或 `searchTools()` 检索。

### Skill 专属加密登录态沙箱与信任边界

每个 Skill（无需额外编写 `runner.json`）均拥有独立隔离的状态沙箱（`SandboxDO("skill-state:<skill>")`），由 `owner` 交互回合导入或维护加密登录态，并在单主人工作线程中安全执行：

- **只读 Skill 物化与可选依赖**：`/opt/skill` 以 `root:root` 只读物化 `SKILL.md` 及技能全部附件；若附件包含 `package.json` + `package-lock.json`，容器冷启动时联网运行 `npm ci --no-audit --no-fund --ignore-scripts --omit=dev --maxsockets=4`（超时 90 秒，结果经 R2 `dir-cache` 跨冷启动缓存）将依赖安装到只读 `/opt/skill-deps`，并通过 `/opt/skill/node_modules` 符号链接与 `NODE_PATH` 同时暴露给 ESM 与 CJS 脚本（不计入状态快照）。
- **状态隔离与产物出口**：`/opt/skill-state`（同时暴露为 `SKILL_STATE_DIR`、`HOME=/opt/skill-state/home`、`XDG_CONFIG_HOME=/opt/skill-state/.config`、`XDG_DATA_HOME=/opt/skill-state/.local/share`）保存 CLI/SDK/脚本落盘的登录态；`/opt/skill-out`（`SKILL_OUT_DIR`）作为单次运行产物出口，运行结束后校验无软链接并按最多 5 个文件、总计 8 MiB 写入调用方 `r2://.tmp/...` 后清空。
- **自动加密写回与并发保护**：同一个 Skill 的所有操作（含 `skill_bash`、查看、导入与清空）经串行队列执行（在途总上限 4 个，超限返回 `skill_busy`），避免并发刷新一次性 `refresh_token`。进程正常退出即对 `/opt/skill-state` 做快照，使用 `TokenVault`（`AES-GCM` + AAD 绑定）串行加密写入 R2（保留最近 3 个历史版本并自动清理被淘汰版本不再引用的孤儿密文 blob）；超时或容器异常直接回滚并销毁容器，不提交半截状态。`skill_bash` 在超时、信号终止或非零退出时返回 `isError: true`，同时保留 `structuredOutput` 与结果 JSON 中的 `ok`、`timedOut`、`rolledBack`、`stateRevision` 及失败说明，确保轨迹失败统计与管理台「异常」筛选准确反映失败和回滚。删除 Skill 时同步清理加密登录态。
- **单主人运行边界**：仅非委派的主人直连交互回合（`canManageSkillState`）可调用 `skill_state_import`（从 `/workspace/...` 或 `r2://...` 拷贝）、`skill_state_list` 与 `skill_state_clear`；`trusted` 直连回合与启用 `skill_bash` 的 `trusted` 后台回合（及授权子任务）可调用 `skill_list` 与 `skill_bash`。`sandboxed` 外部回合可按策略调用只读 `read_skill`，但由 `beforeTool` 硬锁定加密技能容器与登录态管理。`read_skill` 在技能不存在或已停用、附件路径非法或附件缺失时返回 `isError: true` 并保留具体原因，确保执行轨迹失败计数与管理台「异常」筛选准确标识异常。
- **双版本 CAS 发布与续轮权限**：修改技能目录后先调用 `skill_inspect({ path })` 获取结构化 `packageHash` 与 `expectedRevision`，再调用 `skill_publish({ path, packageHash, expectedRevision })` 原子发布（冲突时须重新检查，附件转换为普通对象以跨 DO RPC 保留特殊文件名）。主人私聊或管理台发起的任务在子任务汇报触发的父会话续轮中仍可检查、发布技能（每次重核原始用户输入、授权、身份、回复入口与会话代次；子 agent 本身无发布工具）。发布失败返回可识别错误码，未知错误带 `errorId` 并在 Worker 日志记录 `workspace_skill_failed`（不含技能正文或附件）。

### 3.4 最终答复、联网搜索、网页抓取与订阅生图

- **最终答复与并行终止（`sendIM`）**：`final` 为必填布尔参数；进度消息或发完仍需继续调工具时传 `final: false`，完成或已派出异步子任务时传 `final: true`。仅网页写入成功或普通 QQ 回合投递回执为 `sent` 时请求结束本轮（网页回合显式指定 `target` 发往 QQ 时不终止）；同批并行调用 `sendIM(final: true)` 与 `update_steps` 或 `subagent` 的 `spawn` / `message` / `cancel` / `set_model` 且全部无错、回执均为 `sent` 时由 `afterTools` 结束本轮，混入只读工具、任一失败或非 `sent` 回执仍继续推理。
- **服务端联网搜索与 `web_page`**：主/子 agent 使用当前模型供应商的服务端搜索（GPT `web_search`、Gemini `googleSearch`、DeepSeek Pro `web_search`、Flash `deepseek_web_search`（未指定推理强度或设为 `none` 时自动开启 `low` 思考）；后台提取与压缩不启用搜索）。`web_page` 支持解析 HTML、纯文本、JSON、RSS、Atom 与 XML（出站 `Accept: text/html, text/plain, application/json;q=0.9`），XML 保留原始链接与时间字段，`truncated=true` 表示未读完整；HTTP 失败保留状态码与 `retryAfterSeconds`，工具不立即循环重试。
- **订阅生图（`tools.generate_image`）**：通过 `codemode`（`media` 命名空间）直连 Codex 的 `/images/generations` 与 `/images/edits`（协议模型 `gpt-image-2`），复用当前 Codex 账号凭据与 Registry 串行租约（未授权时明确提示登录，不改用 API Key 付费）。支持 PNG / JPEG / WebP、画幅、质量与透明背景，生成图与参考图均沿用 10 MiB 上限，产物保存至 `r2://.tmp/...`（对话不重复存 Base64）。生图标记为不可自动重放，不向事件回合与子 agent 开放。

## 4. MCP 与子 agent 能力委派

### 4.1 主/子 agent 委派与能力边界

- 主线程复用 `ThreadMcp` 连接、目录缓存与队列；子 agent 只保存派出时的有界目录快照（`catalogJson`），所有 MCP 调用经父线程 `SubagentCapabilityHost`（`workers/src/mcp/delegated.ts`）代理并重核父 scope、当前 `generation` 与取消状态。目录快照只能缩小权限，不能扩大。
- 派出参数支持可选 `mcpTools: [{ server, tools }]` 收窄原始工具名（收窄 `android_*` / `desktop_*` 时传 `server: "android" | "desktop"` 或 `"cua-android" | "cua-desktop"`），可选 `sandboxId`（来自 `sandbox_list` / `sandbox_create`，省略继承父默认工作区；同一 ID 共享 `/workspace` 与 `r2://` 并共用容器串行队列）或 `sandbox="isolated"`（需开启 `coding` 且为主人直连回合 `isTrustedDirect`，在派发时自动分配独立隔离工作区；任务完成后可用 `sandbox_delete` 回收隔离沙箱）。子 agent 没有发送、鉴权、技能发布、跨线程写入或继续派出子 agent 的工具。
- 宿主在 `tools/call` 的 `params._meta["joule/caller"]` 注入不可伪造的调用 scope（以及 Windows MCP 的授权环境范围 `environments`），模型工具参数不能覆盖。
- 自托管 Cua 通过 `list_spaces` 展示设备目录，并将受管 Android ARC（`android` 命名空间 `android_*`）与桌面 Cua Driver（`desktop` 命名空间 `desktop_*`）直接作为带 `space` 参数的一等 `codemode` 工具暴露（仅限主人工作线程与授权子任务；目录持久化缓存于 `RegistryDO` 的 `cua_driver_catalog` 并自动刷新；不再向模型暴露 `list_tools` / `call_tool`）。合法截图写入调用方私有 R2（`r2://.tmp/...`）并附带 `structuredContent.imagePath` / `imagePaths`，可用于 `sendIM.attachments`、`generate_image.images` 或 `read`。
- Cloudflare 编码沙箱和独立 Windows Sandbox MCP 依据各自的执行权限运行任务。LayerFS `/workspace` 与 `r2://` 持久对象属于会话的 Cloudflare 编码沙箱。取消、超时或停止子任务时，宿主同步撤销子任务权限、阻断后续调度与排队工作区操作，并按 `operationId` 向所属 `SandboxDO` 与容器助手（`abortExec`）发送进程组终止与未提交变更清理；正在提交或已提交的操作保留持久化一致性而不回滚。调用返回与 `RequestsDO` 工具轨迹明确区分取消后续调度、已请求中止、已确认终止及结果未知（未收到执行端确认时提示仍可能有副作用）。停止子任务后仍需对已经提交的 WSB 命令显式取消并等待确认。
- **线程内通信与凭据边界**：跨主线程 `agent_send` 与 `AGENT_COMMUNICATION_EDGES` 已移除，`agent_send` 仅限同线程父子任务阶段汇报与文件传递（校验 `generation` 与路径边界 `/workspace/...`、`/out/...`、`r2://...`，单次最多 5 个文件、总计 ≤ 10 MiB）。子任务最终报告正文经 `redactReport` 原地脱敏；`agent_send` 正文与所有转发附件路径和正文命中凭据模式时直接抛出 `agent_credentials_forbidden` 阻断发送。
- **外部信息转交与 Peer MCP**：`readonly` 邮件/事件回合遵循固定最小白名单（不走动态 `toolPolicy`）；`external_action` 仅向 `sandboxed` QQ（`note` / `relay`）与 `readonly` 邮件（`note` / `relay` / `mail_reply`）开放，不含 `sandboxed` Peer 与 `readonly` 事件回合。`relay` 与 `mail_reply` 写入 `external_inbox` 后经 `deliverAutonomous` 唤醒 `owner` 统一通知（送达后自动标为已读）。外部 Agent 双向接入 `/mcp/peer`、`/peer/watch` 与离线信箱详见 [动态 MCP 接入](MCP-SETUP.md#外部-agent-接入peer-mcp-server) 与 `skills/joule-peer/`。

### 4.2 资源、图片与统一返回契约

- MCP 资源目录与读取（如 Notion 仅允许 `notion://docs/` 且在远端目录/模板内）复用同一授权与连接队列。图片 blob（PNG/JPEG/WebP/GIF，单张 ≤ 4 MiB、最多 4 张）转原生 image content；其他二进制资源写入 7 天临时对象 `r2://.tmp/.../mcp/...` 并以文本 `[MCP 私有附件] { path, name, bytes, mime }` 返回路径信息。
- Code Mode 中的远端工具与 `mcp_resources_*` 统一返回 `{ content, structuredContent?, isError? }`：程序从 `structuredContent` 读字段，文本块用 `text(block.text)`，图片块用 `image(block)`，禁止将含 Base64 的整对象传给 `text()`。文本输出上限 8,000 字。

### 4.3 MCP 权限与防重放机制

- MCP 服务与远程设备仅向 `trust: "trusted"` 回合开放（`McpAuthority` 结构仅表达 `{ trust: "trusted", scope: "owner", ... }`）；`beforeTool`、`ThreadMcp.invoke` 与能力矩阵三层校验身份，在 `sandboxed` 与 `readonly` 回合彻底锁定禁止调用。
- `toolPolicy.background` 启用 `mcp_tools` 时，可信后台回合及其派出的子任务可直接调用已授权的 MCP 与设备工具（如需关闭可在管理台「诊断 → 权限」停用 `mcp_tools`）；Tier 2 邮件外发仍自动拦截生成 `#8位短ID` 的 `ActionProposal`，主人批准后凭原参数放行。写操作保留持久防重放表 `mcp_invocations`，执行中若 DO 中断，下次 `restore` 将库内 `executing` 行标为 `unknown`，重放时返回 `outcome_unknown` 绝不重放。
