# 动态 MCP 接入

远程 HTTPS Streamable HTTP 服务可在运行时接入，无需为每个服务修改代码或重新部署。连接、分页工具发现、目录缓存、`codemode` 调用、资源读取、OAuth 登录和刷新均复用现有实现。

## 通过 Joule 接入

在主人私聊或共享 owner 上下文的管理台会话中，提供服务名称、官方 MCP 地址、认证方式和希望开放的能力。Joule 在 `codemode` 的 `mcp` 命名空间下调用 `tools.mcp_manage` 完成登记、检测工具与启用；该工具不会授予群聊、事件或子 agent 管理服务的权限。

1. `list` / `get` 查看配置与当前 `revision`。
2. `put` 登记连接。新服务的 `expectedRevision` 为 `absent`，默认停用；已有服务修改须携带当前版本。
3. 无认证服务直接检测；Token 服务给出管理台入口，主人在页面填写凭据；OAuth 服务用 `login` 获取现有一次性授权链接。
4. 完成凭据填写或登录后，回到对话告知完成。agent 重新 `get`、`probe`，选择发现的工具并 `activate`，随后在当前会话使用。
5. 后续调用继续使用 `codemode` 下的远端工具、`mcp_refresh_tools` 和 `mcp_resources_*`。管理工具只负责接入配置。

在 `codemode` 中调用时外层参数是 `request`，例如 `await tools.mcp_manage({request:{action:"list"}})`。服务描述、工具描述和 `readOnlyHint` 都是远端资料；只读清单由主人意图与工具实际用途决定，不能直接信任服务声明。无法确认时不标记为只读。

工具定义兼容 GitHub 的 `x-mcp-header` 元数据；当前 SDK 协议下不需要生成对应 HTTP 参数头，该元数据不会进入模型参数校验，也不会被当作授权。启用时若仍有不支持的定义，agent 与管理 API 会收到 `tools_rejected`、被拒工具名和原因，管理台也会显示明细。失败保留原有配置与凭据，调整工具选择后即可重试。

当前 OAuth 支持沿用 CIMD + PKCE。要求预注册 OAuth App 或其他授权机制的服务需额外适配，也可使用服务支持的 Token。登录完成不会自动发起新的模型回合；用户返回对话后继续接入。

## 管理台

「MCP → MCP → + 添加 MCP Server」可手动完成相同流程。页面只在进入该页时加载服务，仅在断线回退轮询或主动操作时同步。

- 保存名称、HTTPS 地址、认证方式（OAuth / Token / 无认证 / 反向 WS）及可选 OAuth Scope。
- Token 选项在左侧选择服务后，展开右侧「凭据配置」填写认证头名称和值；`Authorization` 可直接填 Token，页面补上 `Bearer`。服务要求其他认证头时填写对应名称和完整值。API 支持多个认证头。
- OAuth 选项点击「OAuth」或「OAuth 登录」跳转授权，授权完成后可点击「刷新目录」或「登出 OAuth」；点击「探测」拉取工具目录后点击对应工具的「允许」与「只读」，再启用开关。
- 重新保存已有连接（清空旧凭据、工具选择和检测结果）仅适用于 API 与 `mcp_manage`（携带当前 `expectedRevision` 调用 `put`）；管理台「+ 添加 MCP Server」表单固定按新建提交，只换 Token 或反向 WS 凭据时在右侧「凭据配置」点击「保存凭据」。
- 停用保留配置及凭据；移除删除配置和该服务的 OAuth 登录数据。MCP 服务遵循单主人模型，仅向 `trust: "trusted"` 回合开放（后台 `schedule` / `peer` 需启用 `toolPolicy.background` 的 `mcp_tools`，`sandboxed` 与 `readonly` 永久锁定）；更换连接或凭据会清除已发现的工具目录，需在「MCP → MCP」点击「探测」并重新启用。

Token 不通过聊天或模型工具参数接收，不回显。凭据使用现有 `OAUTH_STORE_KEY` 加密保存在 Registry；不要更换这把密钥。变更审计复用 owner 会话的 `mcp_management` 事件，只包含服务 ID、操作和来源，不含凭据。

## API 与存储

以下接口沿用管理台的 `ADMIN_TOKEN` Bearer 或会话票据校验：

| 接口 | 用途 |
|---|---|
| `GET /admin/mcp/servers` | 读取配置、凭据是否存在和最近检测的工具摘要，不返回凭据值 |
| `POST /admin/mcp/manage` | 传入 `action` 和对应参数，执行与 agent 相同的管理流程 |
| `PUT /admin/mcp/servers/:id/credentials` | 传入 `expectedRevision` 和 `headers`，加密保存认证头 |
| `POST /admin/mcp/:server/login-link` | 生成 OAuth 一次性授权登录链接 |
| `POST /admin/mcp/:server/logout` | 登出指定服务的 OAuth 授权 |
| `POST /admin/mcp/:server/refresh` | 刷新 OAuth 服务工具目录 |

服务存储复用 `RegistryDO`。默认服务目录为空，由管理台或主人会话通过 `codemode` 的 `tools.mcp_manage` 完成接入；全局 MCP 限额定义位于 `workers/src/mcp/config.ts`（`DEFAULT_MCP_LIMITS`）。升级已有实例保留 Registry 中已保存的 OAuth / Token 凭据及工具策略。此后以 Registry 数据为准；部署、DO 重启和静态配置变更不会覆盖运行时修改，也不会重新添加已移除的服务。

接纳新输入时同步配置；agent 启用服务后立即刷新目录。调用前核对当前配置，停用、删除或更换服务后，旧会话及已派发子任务不能继续使用旧连接执行新的调用。已经发出的远端操作无法通过停用撤回。无需新增 DO 类型、容器、Cloudflare API 权限或定时任务。

本地 stdio 服务仍需本机程序与 HTTPS 桥接。此接入机制不会自动安装本机软件。

## 个人设备与 Windows Sandbox

个人设备和持久 VM 共用 `cua`。设备卡默认显示主机名，管理台支持自定义显示名。模型先用 `list_spaces` 选择可用设备，再在 `codemode` 中直接调用 `space_bash`（短命令）、`space_job`（Linux/macOS 后台长任务）、`space_write`（设备内写文本文件），或直接调用 `desktop` 命名空间下的 `desktop_*({ space, ... })` 与 `android` 命名空间下的 `android_*({ space, ... })` 一等 Driver 工具（未内联的工具通过 `searchTools()` / `api()` 查询说明与参数，不再暴露 `list_tools` / `call_tool`）。管理台「MCP → MCP」中 `call_tool` 的启用与「只读」标志分别控制是否开放桌面 `desktop_*` 以及是否收敛为仅只读工具，写操作经持久防重放回执保护。设备隔离、桥安全边界与验证清单见 [Cua 设备接入](DEVICE-MCP.md)。

Cloudflare 容器提供会话私有的编码工作区。临时 Windows Sandbox 单独登记为提供 `env_*` 的宿主机服务。[WSB 配置](WINDOWS-MCP.md)

Windows runner 的固定 `env_*` 工具遵循单主人权限模型：仅向 `trust: "trusted"` 回合开放调用（后台需启用 `mcp_tools`），`sandboxed` 与 `readonly` 回合永久锁定不开放环境控制工具。可在管理台「MCP → MCP」或 `codemode` 的 `tools.mcp_manage` 中按服务配置启用工具列表，固定工具名与宿主元数据协议见 [Windows MCP](WINDOWS-MCP.md)；`env_list`、`env_status`、`env_job_get` 标记为「只读」，Tier 2 邮件外发动作仍须生成 `ActionProposal` 审批。

## 不开放入站端口的节点：反向 WebSocket

在管理台选择「反向 WS」，或通过 `put` 提交 `server: {"id":"phone","transport":"reverse-websocket"}`。不用提供公网 MCP 地址，也不创建 Cloudflare Tunnel。在管理台为此实例设置独立的 `Authorization` Bearer 凭据（由密码管理器生成至少 32 个随机 URL-safe 字符）；绝不要使用管理员 Token 或在聊天中传递凭据。

节点使用支持自定义请求头的 WebSocket 客户端，主动连接 `wss://<Joule 主机>/mcp/reverse/phone`，握手携带 `Authorization: Bearer <专用凭据>`。HTTP 101 表示注册成功；401 表示未获授权。只接受请求头，不支持 URL 参数或普通浏览器页面的原生 WebSocket 构造器。连接后执行原有的 `probe → activate` 并选择允许工具；节点不能自行启用工具或授予会话权限。

**节点与 SDK 的接线约定**：这是自定义 MCP 传输，不是 Streamable HTTP。每个 UTF-8 文本帧含一个会话信封，每个实例最多接纳 16 个逻辑会话。单条消息限 12 MiB，信封另有 4 KiB 预算。超过 1 MiB 的设备返回使用紧凑 JSON，并按 `session`、`message` 的顺序编码。

- 收到 `{"session":"<uuid>","message":{...}}`：按 UUID 取得独立的 MCP Server 会话；首次 `initialize` 时创建。将 `message` 原样送交该会话的 SDK transport。响应或通知用相同 UUID 和相同信封格式发回；不同会话的 JSON-RPC id 可以重复，不要串用。
- 任一端发送 `{"session":"<uuid>","close":true}` 即可释放该逻辑会话。物理连接关闭时释放全部会话。再次连入会替换同一实例原连接；不要缓存或重发旧调用。节点不在线时探测返回 `reverse_offline`；已发出的写操作失去应答时，沿用 `outcome_unknown`，先核实结果。
- 更换注册凭据会停用服务、清空已发现目录并隔离旧连接；用新凭据重连后重新探测及启用。普通 HTTPS 和 OAuth 服务沿用各自配置。
- 注册节点可发送文本帧 `ping`，平台自动回复 `pong`。管理台显示的在线状态仅代表注册连接。

可参考 `workers/test/mcp.test.ts` 中用标准 SDK Server 处理会话的可运行例子（`startReverseNode` 与反向 WS 集成测试）。

## 外部 Agent 接入（Peer MCP Server）

其他 Agent（如 Claude Code、Codex 或其他支持远程 Streamable HTTP MCP 的客户端）可通过无状态 `POST /mcp/peer` 与 Joule 双向多轮交互，无需对方具备公网地址，也不新增顶层模型工具：

- **令牌与权限管理**：在管理台「MCP → 外部 Agent」创建接入身份，选择信任等级（`trusted` 可信己方 Agent 或 `sandboxed` 外部隔离 Agent）。令牌以 `jp_` 开头并在 `RegistryDO` 的 `agent_peers` 表仅保存 SHA-256 哈希（旧库启动时原子迁移 `domain` 列为 `trust`），创建或轮换后仅一次性回显明文令牌与连接配置 JSON。
- **管理 API**（沿用管理员 Bearer 或会话票据鉴权）：
  - `GET /admin/agent-peers`：列出已登记外部 Agent（不含明文令牌）、`online` 在线值班状态、`pendingCount` 待签收条数与 `/mcp/peer` 地址。
  - `POST /admin/agent-peers`：传入 `{ id, name, trust }` 创建并签发一次性令牌。
  - `PATCH /admin/agent-peers/:id`：传入 `expectedRevision` 与可选 `name`、`trust`、`enabled` 或 `rotateToken`，按版本并发控制更新或轮换令牌；停用或轮换令牌会立即断开该 Peer 的活跃 `/peer/watch` 连接。
  - `DELETE /admin/agent-peers/:id`：移除外部 Agent、级联清理其信箱消息并断开活跃 `/peer/watch` 连接。
- **暴露工具**（需携带 `Authorization: Bearer jp_...`，非 `POST` 请求返回 `405`）：
  - `ask_joule(message, wait_seconds?)`：写入 `ThreadDO("owner")` 队列并最多等待 20 秒（默认 15 秒）；快回合直接返回 `status: "completed"`、`turnId` 与 `replies`，长任务或已派生子任务时返回 `status: "working"` 与 `turnId`。
  - `poll_joule(turn_id, wait_seconds?)`：传入 `ask_joule` 返回的 `turnId`，轮询当前 Peer 自己发起的回合直至终态，禁止跨 Peer 读取。
- **主动下行信箱与实时监听**（复用同一把 `Authorization: Bearer jp_...`）：
  - `GET /peer/watch`：WebSocket 端点（由 `BridgeDO("peer-watch:<id>")` 托管并支持休眠与 `ping`/`pong` 保活）；连上后先发 `ready` 帧，若信箱存在未签收消息则立即推送首条 `message` 帧，后续 Joule 调用 `peer_send` 时实时推送。
  - `GET /peer/inbox?limit=<1..100>`：按时间顺序拉取当前 Peer 自己待签收的消息（默认 20 条，单 Peer 最多保留 100 条、7 天 TTL；超限时优先清理 `acked` 消息，仍超限则淘汰最早的 `pending` 消息）。
  - `POST /peer/inbox/:id/ack`：幂等签收指定消息（禁止跨 Peer 签收）。
  - Joule 侧通过 `codemode` 的 `peer_list` 与 `peer_send` 工具发起下行投递（归属 `mcp_tools` 权限策略；仅允许向已启用的 `trusted` Peer 投递，正文入库前执行 `redactInPlace` 脱敏）。
  - **本机 Skill 与 CLI（`skills/joule-peer/`）**：仓库顶层提供零 npm 依赖的 `joule-peer.mjs` 与 `SKILL.md`（支持 `watch`、`inbox`、`ack`、`send --reply-to`、`poll` 与 `config`），只需一份 `~/.config/joule-peer/config.json` 即可在任意本机会话中完成上下行值班闭环。
- **隔离与脱敏**：`trusted` 信任级锁定控制面与技能发布，允许跨会话只读查阅 IM 历史（`readIM`）与向主人 QQ 私聊通知（`sendIM(target="qq:private:<owner>")`），禁止向第三方群或好友跨会话发消息，Tier 2 高危动作自动生成 `#8位短ID` 待审提案（可直接在 IM 或管理台批准）；`sandboxed` 信任级沿用独立 `ext:private:peer:<id>` 沙箱与媒体隔离及隐私安检。所有返回文本先经 `redactInPlace` 脱敏再交付，Peer 回合不进入主人自动记忆抽取队列。
