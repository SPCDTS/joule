# Android 设备接入（Cua 目录可选扩展）

Android 设备通过现有 `cua` 反向通道（`cua-directory-bridge`）并入同一设备目录，共用管理台设备卡、别名与会话授权；不另建独立 MCP 服务或第二套守护进程。未显式配置站点开关时默认不启用，不影响既有桌面设备接入。

## 一、VPS 可选开通步骤

1. **准备状态目录与非秘密站点配置**（将 `/etc/cs-agent/cua` 继续保持为 `0700 root:root` 密钥目录，把非秘密 Android 配置放在服务账号可读的独立路径）：

   ```sh
   install -d -m 0700 -o cua-directory -g cua-directory /var/lib/cs-agent-cua-android
   cat > /etc/cs-agent/cua-android.json <<'EOF'
   {"releaseProfile":"worker-caps-v1","state":"/var/lib/cs-agent-cua-android","maxDevices":2,"relay":"wss://r-cua.example.org/relay/v1/connect","port":18876}
   EOF
   chown root:cua-directory /etc/cs-agent/cua-android.json
   chmod 0640 /etc/cs-agent/cua-android.json

   cat > /etc/cs-agent/cua-android.env <<'EOF'
   CUA_ANDROID_CONFIG=/etc/cs-agent/cua-android.json
   EOF
   chown root:cua-directory /etc/cs-agent/cua-android.env
   chmod 0640 /etc/cs-agent/cua-android.env
   ```

2. **配置 Caddy 子协议分流**：将 [Caddyfile.inc](Caddyfile.inc) 安装到 `/etc/caddy/cua-android.caddy`（`0644 root:root`），确保共享 443 TLS 站点内的 `import /etc/caddy/cua-android*.caddy` 位于桌面 `import join ...` 之前，且 `(join)` 包含 `not header Sec-WebSocket-Protocol joule-android-v1`。校验后执行 `systemctl reload caddy && systemctl restart cua-directory-bridge`。
3. **回退到仅桌面模式**：删除 `/etc/cs-agent/cua-android.env`、`/etc/cs-agent/cua-android.json` 与 `/etc/caddy/cua-android.caddy` 后重载 Caddy 并重启 `cua-directory-bridge`；`/var/lib/cs-agent-cua-android` 中的 `binding.json` 与消费记录可原地保留，不与桌面混用。

## 二、权限与安全边界

- **可用工具**：Android 设备仅开放 `cua.list_spaces`、`cua.list_tools(service="driver")` 与 `cua.call_tool(service="driver")`，不支持 `space_bash`、`space_job`、`space_write`。
- **主人会话**：已绑定设备上的读屏（`screen`）与常规交互（`interaction`）可直接调用；剪贴板/文件读取/文本输入等敏感操作（`sensitive`）每次仍需在管理台在线审批。
- **非主人群聊 / 私聊**：先在管理台「Cua 设备与会话授权」为该会话分配设备，再按会话单独勾选「读屏 / 常规交互 / 敏感操作（逐次审批）」三项能力；仅分配设备默认不开放任何原生动作。

## 三、手机端（Termux + ARC）接入说明

1. 使用 `node deploy/android/build.mjs <输出目录>` 生成手机端分发包（`phone.mjs`、`preflight.png`、`SHA256SUMS` 与依赖许可证），核对 `sha256sum -c SHA256SUMS` 后放到 Termux 私有目录。
2. 预检非秘密样图：将 `preflight.png` 放入 Termux `~/downloads/`，运行：
   `node /path/to/phone.mjs check-file preflight.png`
3. 首次配对认领：
   - **分享原图模式**：在 QQ 或管理台（「+ 添加 Android 设备」->「下载二维码 PNG」）获取一次性二维码**原图 PNG**，通过系统分享到 **Termux** -> 选择 **Open directory** 存至 `~/downloads/enroll-once.png`（不要截屏压缩或选 Edit）。
   - 设置环境变量后执行认领（认领成功后可删除该一次性的 PNG，请勿重复认领）：
     `JOULE_OWNER_ORIGIN=https://agent.example.org JOULE_RELAY_ORIGIN=wss://r-cua.example.org node /path/to/phone.mjs enroll-file enroll-once.png`
   - 若设备已装 `Termux:API`，也可用 `node /path/to/phone.mjs enroll` 通过系统文件选择器选图。
4. 常驻运行连接：确认 ARC 的 LAN 服务已启动（默认监听 `127.0.0.1:8080`，可通过 `ARC_PORT` 覆盖），令牌目录 `~/.arc-lan-auth-v1` 为 `0700` 且 `arc.key` 为 `0600`（或通过 `ARC_TOKEN_FILE` 指定），建议开启 `termux-wake-lock` 并关闭系统省电限制，然后运行：
   `JOULE_RELAY_ORIGIN=wss://r-cua.example.org node /path/to/phone.mjs run`
