# Android 设备接入指南（原版 ARC + Cloudflare Tunnel）

无需在手机安装 Termux 或第二套桥接 App，也无需在 VPS 开启额外端口。每台手机只需安装原版 [ARC (`android-remote-control-mcp`)](https://github.com/danielealbano/android-remote-control-mcp)，由 Worker 按 `space`（`android:<设备ID>`）直接路由聚合到现有 `cua` 目录工具中。

## 一、手机与隧道准备

1. 在 Android 手机安装原版 ARC，打开系统**无障碍服务（Accessibility Service）**与截屏等所需权限。
2. 为每台手机暴露一个固定 HTTPS 地址，推荐使用自有 Cloudflare Tunnel：
   - **自有 Cloudflare Tunnel（推荐）**：在 ARC 隧道设置选择 **Cloudflare Named Tunnel**（指向你域名下的固定子域名，例如 `https://phone-1.example.com/mcp`）。
   - **或 ARC 内置 E2E Tunnel**：打开内置 `android-remote-control-mcp-tunneld`，获取固定子域名 `https://<name>.d.arc-tunnel.io/mcp`。
3. 在 ARC 的 **Settings → Access** 中选择以下任一认证方式：
   - **Bearer Token**：开启 `Bearer Token`，复制页面展示的静态 Token；
   - **OAuth 2.1（CIMD）**：开启 OAuth，稍后在 Joule 管理台发起授权并在手机 ARC 画面点「同意」。

## 二、在 Joule 管理台登记多台设备

1. 登录 Joule 管理台，进入 **访问与设备 → Cua 设备与会话授权**，点击右上角 **「+ 添加 Android 设备」**。
   - **即使未接入桌面 VPS Cua 桥，Android 设备也可独立添加与使用。**
2. 填写：
   - **设备 ID**：如 `phone-1`（系统自动规范为 `android:phone-1`）；第二台填 `phone-2` 等；
   - **显示名称**（可选）：如「小米 15」；
   - **MCP 地址**：填写 `https://<你的域名>/mcp`；
   - **认证方式**：选择 `Bearer Token`（粘贴 Token）或 `OAuth 2.1（CIMD）`。
3. 点击 **「保存设备」**：
   - 若选 **OAuth 2.1**：点击设备卡片上的 **「OAuth 授权」**，在新窗口/手机 ARC 确认同意，完成后点击「刷新设备与分配」。
   - 点击卡片上的 **「测试连接」**，确认能正常拉取目录并显示受管工具数（读屏 / 交互 / 敏感）。

## 三、模型调用方式与权限隔离

- 模型无论连入多少台桌面或手机，**始终只看到同一套 `cua` 方法**，按 `space` 参数区分目标设备：
  - `cua.list_spaces()`：返回已连接桌面设备与已登记 Android 手机清单；
  - `cua.list_tools({ space: "android:phone-1", service: "driver" })`：查询该手机开放给当前会话的 Driver 工具；
  - `cua.call_tool({ space: "android:phone-1", service: "driver", tool: "...", arguments: { ... } })`：按 `space` 路由到对应手机执行。
- **权限规则**：
  - **主人会话**：已启用的设备支持读屏（`screen`）与常规交互（`interaction`），敏感操作（`sensitive`，如剪贴板、文件读写、文本输入、打开/关闭应用等）默认需在管理台在线逐次审批；高危扩展意图（如任意 Intent / URI / 外部下载分享）默认拦截。
  - **非主人群聊 / 私聊**：需先在设备卡为其分配该设备，再按会话单独勾选「读屏 / 常规交互 / 敏感操作（逐次审批）」三项能力；仅分配设备默认不开放任何动作。
  - 修改设备 URL 或凭据时会自动失效该设备的旧会话授权与进行中的子 agent 快照，需重新分配或重新授权。
