# 个人设备与持久 VM 的 Cua 接入

**接入新设备**　管理员在「MCP → 设备」点击「+ 生成配对命令」，在待领配对券卡片中选择系统并把生成的命令（或在主人私聊 / 管理台主人会话通过 `codemode` 调用 `cua` 命名空间下的 `tools.cua_pair_device` 工具生成的一次性命令与二维码）交给设备用户在 Mac 终端或 Windows PowerShell 运行。点击右上刷新后并在「MCP → MCP」工具目录启用所需能力，主人工作线程即可调用。VPS 首次需要安装配对组件，后续新增设备均可在管理台操作。[设备配对与 VPS 首次配置](../deploy/cua/README.md#管理台添加设备)

Joule 通过名为 `cua` 的反向 MCP 访问自托管的 Cua Spaces，并把各设备的 Driver 工具直接收归 `codemode` 管理。设备卡给出名称、完整 Space ID、系统和上游报告的状态。设备卡名称默认采用 Cua 握手时读到的系统主机名。主人可在管理台设置中文或其他显示名，清空后恢复默认名称；改名不影响设备启用状态。模型先用 `list_spaces` 找到设备，再在后续调用中传回同一张卡的完整 `space` ID。

| 工具或命名空间 | 参数与结果 | 谁可以调用 |
| --- | --- | --- |
| `list_spaces` | 返回主人可用设备卡（含桌面与已启用 Android 手机） | 主人工作线程及授权子任务 |
| `space_bash` | 传入 `space`、任意 Shell `command` 及可选 `timeout`（默认 30s，最长 50s） | 同上 |
| `space_job` | 传入 `space` 和 `action`（`start`/`status`/`logs`/`cancel`/`list`），在 Linux/macOS 后台运行长耗时任务（不含跨线程 `notify`/`wake`）；Windows 会由上游拒绝 | 同上 |
| `space_write` | 传入 `space`、目标绝对路径 `path` 与文本 `content`（单次 UTF-8 ≤ 256 KiB），原子覆盖写入并创建父目录 | 同上 |
| `desktop` 命名空间（`desktop_*`） | 由 Cua 桌面 Driver 工具目录自动同步并注入必填 `space`，直接作为一等 `codemode` 工具调用（如 `desktop_get_desktop_state`）；返回图片自动写入 `r2://.tmp/...` 并附带 `structuredContent.imagePath` / `imagePaths` | 同上 |
| `android` 命名空间（`android_*`） | 由原版 ARC 受管工具目录自动同步并注入必填 `space`（`android:<id>`），直接作为一等 `codemode` 工具调用（如 `android_get_screen_state`、`android_click_node`、`android_wait_for_idle`）；返回图片同样自动落盘 `r2://.tmp/...` | 同上 |

桌面端不再向模型暴露 `list_tools` 与 `call_tool` 二级代理入口，两者仅保留为 Worker 与 VPS `cua-bridge` 之间的内部传输协议，以及管理台中的能力开关。在控制机为目标设备启用执行路由后，需在管理台「MCP → MCP」重新点击「探测」并启用对应工具；其中 `call_tool` 的启用状态控制是否开放 `desktop_*` 桌面 GUI 工具，切换「只读」标志后 `desktop` 命名空间仅暴露只读查询工具（如 `desktop_get_desktop_state`、`desktop_get_window_state`）。`space_job` 也可切换「只读」标志；`list_spaces` 固定只读，`space_bash` 与 `space_write` 固定读写执行。普通 QQ 群聊、外部私聊、外部邮件与被动事件回合均不开放 Cua 设备执行能力。

远端 Driver 工具目录持久化缓存在 `RegistryDO` 的 `cua_driver_catalog` 表中，避免手机息屏或桌面休眠阻塞会话启动。管理台点击 Android「测速」、MCP「探测」、执行 `mcp_refresh_tools`、冷启动空缓存或连接时超过 `catalogTtlMs` 时，会自动拉取远端目录并同步变更（参数、默认值与描述均自动跟随上游更新；Android 侧仍受 `CAPABILITY_METHODS` 白名单约束）。未内联到 `<codemode>` 预算内的低频工具通过 `codemode` 的 `searchTools()` / `api()` 按需发现；高频工具经夜间衰减排序自动以完整 TypeScript 签名与说明内联。

为避免把控制机（VPS）本地文件系统暴露给会话或触发上游 `local:<name>` 同名复用与递归删除子树风险，反向桥刻意不向模型开放宿主传文件工具（`upload`、`download`、`send_file`）及原生生命周期工具（`create_space`、`delete_space`、`remove_space`、`add_space` 等）。设备端回复图片时，可将结果中的 `structuredContent.imagePath`（`r2://.tmp/...`）放入 `sendIM.attachments`、`generate_image.images` 或 `read` 使用。遇到执行结果未知（`outcome_unknown`），先通过查询状态确认再决定下一步，切勿盲目重复写操作。

## 控制端与设备

| 位置 | 职责 |
| --- | --- |
| Cloudflare Worker | 托管对话、操作权限、MCP 工具目录与结果。现有反向 WebSocket 接受经过认证的 MCP 节点，管理台可查看注册节点的连接状态。 |
| 自建 VPS | 运行 Static Mode Relay 和聚合 `cua daemon`。控制端保存每台设备的目录和独立凭据。聚合 MCP 仅供 VPS 本地访问，反向桥负责连接 Worker。 |
| Mac、Linux、Windows VM | 在设备侧运行 Cua 的设备服务和所需的 Driver。Windows 持久 VM 使用来宾内的交互用户。桌面可用性取决于用户登录状态和本机授予的权限。 |

静态模式需要核对设备身份。Cua SDK 0.31.0 按主机名和端口构造 `direct:<host:port>`。同一 Relay 的多个 URL 即便路径含有不同 machine ID，在聚合目录里仍可能得到同一个 ID，后登记的设备可能覆盖原端点。每台设备需要独立且稳定的内部主机名或端口，并将该地址和允许注册的设备身份绑定。换机时先在控制机清理旧设备登记，核对新设备身份与 Space ID 后再启用。[Cua 0.31.0 的设备登记实现](https://github.com/trycua/cua/blob/cua-sdk-v0.31.0/libs/cua/crates/cua-spaces/src/spaces.rs#L1322-L1382)

公网入口只接受所需的设备注册流量。设备代理路径 `/m/<machine-id>/…` 和聚合 MCP 仅能从内部访问。设备与控制端凭据分开保存，按各自身份鉴权。管理台中的「WS 中继在线」表示反向桥已连接 Worker。设备状态和 Driver 工具目录要从对应的 Space 查询。安装步骤、按设备分配端口的示例和凭据轮换方式见[控制机部署指南](../deploy/cua/README.md)。

## 单主人接入与生产验收

首次配置时，在「MCP → 设备」的桌面配对卡片中输入 32～256 位 VPS 桥令牌并点击「保存桥令牌」。页面会显示 VPS 应连接的 Bridge URL（WSS 地址）。桥使用同一枚令牌连回后，Joule 自动检测并启用设备工具。设备端登记及 VPS 配置见[部署指南](../deploy/cua/README.md#安装控制机)。

Cua 桌面设备与 Android ARC 设备仅服务 `trust: "trusted"` 回合（后台 `schedule` / `peer` 需在 `toolPolicy.background` 启用 `mcp_tools`），可直接执行已授权的设备工具；`sandboxed` 与 `readonly` 回合永久锁定不开放任何设备工具。管理员也可在管理台为 `call_tool` 与 `space_job` 开启「只读」限制。

上线前使用两个可区分的设备身份验收目录、执行与隔离。每个身份使用各自的注册令牌、设备令牌、Relay 和目录端口。协议回归可用返回不同执行结果的探针，真实 Shell/写文件/桌面操作以真实设备核验：

1. 在纯自托管配置下，确认控制端和设备都能运行。重启其中一台后核对两台的稳定 ID 和实际主机名，再核对旧身份无法接管新分配。
2. 在主人会话列出两台设备的名称、系统和完整 ID，分别查询 `desktop` 命名空间下的 Driver 工具并核对响应来自选定设备。到已启用 `(device-execution)` 的测试 Mac 上依次验证 `space_bash` 执行命令、`space_write` 写入文件、`space_job` 启动并轮询日志，以及 `desktop_*` 工具执行桌面截图或交互并确认截图自动保存 `imagePath`（`r2://.tmp/...`）可回传会话；确认 `create_space`/`delete_space`、`upload`/`download` 与 `list_tools`/`call_tool` 均不对模型开放。
3. 核对普通 QQ 群聊与外部私聊均无法列出或调用 Cua 设备，再核对停用或轮换桥凭据后设备状态同步失效。最后复查普通 MCP、QQ 收发及 WSB。

公网 443 上的自托管 Relay 已用临时设备验过注册、目录查询和重连；按本轮约定，Windows 真机验收延后由仓库主人现场确认，生产切换时仍须先完成目标 Worker 的实测与旧入口清理。

## 从旧设备服务切换

合并含代码的 PR 到 `main` 会触发 [自动发布流程](DEPLOY.md#发布)（空闲时立即派发，有在途发布时进入 10 分钟合批窗口），通过完整 CI 与 staging 验收后自动发布生产。新版 `RegistryDO` 初始化仅清理残留的旧授权/跨线程边表、`skill_runtime_grants`、`cua_device_grants`、`settings` 中的 `persona` 键及已移除的 `android` 服务记录，并在 `migrateLegacyExternalAccounts` 中执行一次性旧外部账号字段迁移，不再扫描删除旧配对表或匹配旧桌面契约的 MCP 记录。由生产操作者在约定的切换窗口执行以下清单，先核销旧入口，再合并。

| 时点 | 操作与完成判据 |
| --- | --- |
| 切换前盘点 | 暂停新增旧配对，结束或迁移旧任务。私下记录每项旧服务的设备名、UUID、MCP 地址、实际使用方、Tunnel ID、DNS 记录及专用凭据的归属。检查手工改名或改址的服务、定时任务和自定义技能。旧版已有同名 `cua` 服务时，先用其他 ID 重新配置它。保存需保留的收据；若要求原样回退，先取得可恢复的旧 Registry 备份。 |
| 合并前撤销 | 保持旧 Worker 与连接器运行，在旧管理台逐台点「撤销接入」。该操作禁用对应 MCP 并把 Tunnel 入口改为返回 404。复查 Cloudflare 上该 Tunnel 的 ingress，并在连接器在线时请求原 MCP 路径确认 404。写配置失败时点「重试关闭入口」。已离线或已先升级的设备，按盘点清单在 Cloudflare 核实并关闭对应路由。归属未明或未关闭的入口记为待办，先暂停切换。 |
| 停用旧组件 | 在设备上以原登录账户运行 `node cs-agent-device.cjs remove-service`，自定义状态目录加原 `--state-dir`。停止手工启动的进程，按实际安装情况停用 `CsAgentDesktopMcp`、`CsAgentHypervShellV1`、`CsAgentHypervDesktopV1` 计划任务。逐项删除旧设备专用 DNS、Tunnel，撤销专用凭据并记录结果。逐一核对仍服务于 WSB 或账户管理的共享配置，保留持久 VM 磁盘和 WSB 任务账本。 |
| 切换与复核 | 确认旧入口均已核销、控制机就绪后再合并。部署完成后为反向目录桥重新登记保留 ID `cua`，重新接入设备，按完整 Space ID 启用所需工具。验证上节的主人工作线程行为并复查旧 MCP 及其路由、第三方 MCP、WSB 和 QQ。记录未完成项目及负责人。 |

切换前撤销过的设备需要重新登记才能恢复接入。单独回退 Worker 无法还原已删除的配对表、已撤销的凭据或已删除的 Cloudflare 资源。

## Android 设备接入（原版 ARC）

无需在手机安装 Termux 或第二套桥接 App，也无需在 VPS 开启额外端口。每台手机只需安装原版 [ARC (`android-remote-control-mcp`)](https://github.com/danielealbano/android-remote-control-mcp)，由 Worker 按 `space`（`android:<设备ID>`）直接路由，并把受管 `android_*` 工具以一等工具形式挂载到 `codemode` 的 `android` 命名空间。

### 手机与隧道准备

1. 在 Android 手机安装原版 ARC，打开系统**无障碍服务（Accessibility Service）**与截屏等所需权限。
2. 为每台手机暴露一个固定 HTTPS 地址，推荐使用自有 Cloudflare Tunnel：
   - **自有 Cloudflare Tunnel（推荐）**：在 ARC 隧道设置选择 **Cloudflare Named Tunnel**（指向你域名下的固定子域名，例如 `https://phone-1.example.com/mcp`）。
   - **或 ARC 内置 E2E Tunnel**：打开内置 `android-remote-control-mcp-tunneld`，获取固定子域名 `https://<name>.d.arc-tunnel.io/mcp`。
3. 在 ARC 的 **Settings → Access** 中选择认证方式：
   - **Bearer Token（原版 ARC 推荐）**：开启 `Bearer Token`，复制页面展示的静态 Token；
   - **OAuth 2.1（CIMD）**：Joule 支持以 CIMD 作为客户端发起 OAuth 2.1 授权，但原版 ARC 对 OAuth 启用了官方托管客户端域名白名单（如 `claude.ai`、`chatgpt.com`、`kimi.com`、`vscode.dev` 及回环地址），自建域名接入原版 ARC 时会报 `Invalid client_id or redirect_uri.`，因此请选 **Bearer Token**。

### 在管理台登记多台设备

1. 登录 Joule 管理台，进入 **「MCP → 设备」**，展开右侧 **「Android ARC 接入与设备工具」** 抽屉。即使未接入桌面 VPS Cua 桥，Android 设备也可独立添加与使用。
2. 填写：
   - **空间 ID**：如 `pixel-9` 或 `phone-1`（系统自动规范为 `android:phone-1`）；第二台填 `phone-2` 等；
   - **设备别名**（可选）：如「小米 15」；
   - **MCP 地址**：填写 `https://<你的域名>/mcp`；
   - **认证方式**：原版 ARC 请选择 `Bearer Token`（在 ARC Token 输入框粘贴静态 Token）；兼容自定义 CIMD 域名的 OAuth 服务端可选 `OAuth`（并可按需填写可选 `OAuth Scope`）。
3. 点击 **「接入 ARC 设备」**：
   - 若使用 `OAuth`：保存后点击设备焦点区的 **「OAuth 授权」**（已就绪设备显示「重连 OAuth」），在授权页同意后刷新页面核对状态。
   - 点击设备焦点区的 **「测速」**，确认能正常拉取目录并显示受管工具数（读屏 / 交互 / 敏感）。

### 模型调用方式与权限隔离

- 模型无论连入多少台桌面或手机，**始终只看到同一套合并后的 `android` 与 `desktop` 命名空间工具**，在 `codemode` 中直接以 `await tools.android_<tool>({ space: "android:phone-1", ... })` 或 `await tools.desktop_<tool>({ space: "direct:...", ... })` 调用，不再通过 `list_tools` 或 `call_tool` 中转：
  - `list_spaces()`：返回已连接桌面设备与已登记 Android 手机清单；
  - `android_get_screen_state({ space: "android:phone-1" })`：日常读屏默认 `include_screenshot: false`，仅无障碍树缺信息或最终取证发图前传 `true`；
  - 等待界面过渡或元素出现优先使用 `android_wait_for_idle` 或 `android_wait_for_node`；
  - 未内联的工具通过 `codemode` 的 `searchTools()` / `api()` 查阅完整说明与参数签名。
- **权限规则**：
  - **可信授权回合（`trust: "trusted"`，后台需在 `toolPolicy.background` 启用 `mcp_tools`）**：已启用的设备免管理台在线逐次点击，可直接执行读屏（`screen`）、常规交互（`interaction`）与敏感操作（`sensitive`）；删除或改写文件、读写剪贴板等高敏操作由助手向主人确认；高危扩展意图与 Shell 默认拦截。
  - **外部隔离与只读回合（`sandboxed` / `readonly`）**：永久锁定，不开放任何 Cua 设备发现或调用能力。
  - 修改设备 URL 或凭据时会自动失效旧凭据及进行中的子 agent 快照，需重新启用或重新测试连接。
