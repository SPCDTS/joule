# 本机 CS2 Workshop 接入

本章记录维护者已有实例；新部署应使用自己的域名和动态 MCP 接入。云端通过 `https://workshop.spcdts.dev/mcp` 调用本机官方 MCP。Tunnel 名为 `cs-workshop-local`，入口仅转发 `/mcp`，其余路径返回 404。本机 MCP 使用 Bearer 令牌鉴权，绑定 `127.0.0.1:0`，让系统在启动时分配可监听的端口。公网 `/mcp` 地址保持固定。

## 执行与权限

录制、合成、下载、封面和投稿由本机 Workshop / Dispatcher 执行；云端只提交请求、读取回执和按需查询。Demo、视频与工程文件留在本机，不经 R2 中转，不增加云端容器或后台轮询。

`cs2-workshop` 遵循单主人权限模型，仅对 `owner` 授权回合（`direct_human`、`schedule_run` 与授权子任务）开放；普通 QQ 群聊、非主人私聊、外部邮件与只读事件回合不开放调用，自主 `schedule_run` 回合的 Tier 2 变更与 MCP 写操作经 `ActionProposal` 审批。配置保留 `replay: unsafe`。包含修改动作的 `workshop_results` 不列为只读。

耗时动作由 Workshop 原生异步接口接受稳定 `request_id`，通过 `workshop_status(action="request", request_id=...)` 查询回执及原操作结果。同一任务沿用原编号，参数改变必须使用新编号；超时或断线后先查询，不能自动重新录制或投稿。业务状态、CAS、资源锁和任务恢复均由 Workshop 管理；对 Workshop 的改造统一提给 `cs-master` 会话。

## 本机文件

以下文件均在主工作区，已由 Git 忽略：

| 文件 | 内容 |
| --- | --- |
| `secrets/workshop/mcp-token.txt` | 本机 MCP 的原始令牌，云端 secret 加上 `Bearer ` 前缀 |
| `secrets/workshop/tunnel-credentials.json` | cloudflared 创建的 Tunnel 凭据 |
| `data/workshop-bridge/cloudflared.exe` | 从 Cloudflare 官方发布下载的程序 |
| `data/workshop-bridge/local.json` | 官方 CLI 路径、cloudflared 路径、允许访问的本机根目录 |
| `data/workshop-bridge/tunnel.json` | Tunnel 配置模板，`/mcp` 的本机地址仅作为占位 |
| `data/workshop-bridge/tunnel.active.json` | 本轮实际使用的配置，记录 CLI 报告的端口和对应 Host 头 |
| `data/workshop-bridge/launcher/` | 登录计划任务使用的启动脚本副本，执行 `Install` 时更新 |
| `data/workshop-bridge/*.log` | 连接进程日志（`mcp.log` 与 `tunnel.log` 重启时轮转保留上一份 `*.log.previous`；`supervisor.*.log` 重启时覆盖） |

`local.json` 示例：

```json
{
  "cli": "C:/Users/SPCDTS/Applications/CS2 Highlights Workshop/cs2-highlights-cli.exe",
  "cloudflared": "D:/project/cs_agent/data/workshop-bridge/cloudflared.exe",
  "roots": ["D:/cs_cs/demos", "D:/cs_cs/highlights"]
}
```

`tunnel.json` 示例（替换 Tunnel ID 与凭据绝对路径）：

```json
{
  "tunnel": "<Tunnel ID>",
  "credentials-file": "D:/project/cs_agent/secrets/workshop/tunnel-credentials.json",
  "protocol": "http2",
  "metrics": "127.0.0.1:20241",
  "ingress": [
    {
      "hostname": "workshop.spcdts.dev",
      "path": "^/mcp$",
      "service": "http://127.0.0.1:3721",
      "originRequest": {"httpHostHeader": "127.0.0.1:3721"}
    },
    {"service": "http_status:404"}
  ]
}
```

私有目录只授予当前用户和 SYSTEM 访问。令牌与完整请求头不能写入仓库、命令行参数或调试日志。轮换 MCP 令牌时同步更新云端 secret 并重启本机连接。

## 命令行配置与运行

Cloudflare 使用官方命令行；`cloudflared tunnel login` 需要一次浏览器域名授权。已存在的 Tunnel 和 DNS 不重复创建，也不使用覆盖 DNS 的参数。

```powershell
& .\data\workshop-bridge\cloudflared.exe tunnel login
& .\data\workshop-bridge\cloudflared.exe tunnel create --credentials-file .\secrets\workshop\tunnel-credentials.json cs-workshop-local
& .\data\workshop-bridge\cloudflared.exe tunnel route dns cs-workshop-local workshop.spcdts.dev
```

通过管理台或 agent 配置连接：认证选择 Token，在认证头 `Authorization` 填写本机令牌，由 Registry 使用 `OAUTH_STORE_KEY` 加密保存，再检测和启用工具（已退役静态 `mcp.json` 与 `CS2_WORKSHOP_AUTHORIZATION` Secret）。详见 [动态 MCP 接入](MCP-SETUP.md)。此过程不修改 Workshop 本体。

准备好上述本机文件后，在主工作区执行：

```powershell
.\scripts\workshop-local.ps1 -Action Install
.\scripts\workshop-local.ps1 -Action Status
# 维护官方 CLI 前停止连接，更新后重新 Install
.\scripts\workshop-local.ps1 -Action Stop
```

计划任务（本机沿用 `cs-agent-workshop`，新建时名为 `joule-workshop`）在当前用户登录后隐藏运行，使用交互会话和普通权限。不要安装成 SYSTEM 服务，Steam / CS2 需要用户桌面。电脑关机、睡眠或用户未登录时，本地能力不可用。

连接脚本先启动官方 MCP，取得实际监听地址后，再用该端口生成 Tunnel 的回源地址与 HTTP Host 头，随后启动 cloudflared。任一进程退出时，脚本收回另一端，等 5 秒重新建立连接，业务任务不会重放。更新连接脚本后再次执行 `Install` 即可替换本机已安装版本。停止连接不等于取消 Dispatcher 中的制作任务；维护前仍按 Workshop 既有流程确认任务状态。可直接运行 `node scripts/workshop-local.mjs <主工作区路径>` 进行诊断。

## 网络与验证

系统代理与虚拟网卡是不同的入口。本机曾出现 FlClash 虚拟网卡将 Tunnel 流量送入不可用代理线路、TLS 被断开的情况；关闭虚拟网卡后直连验证成功。若恢复虚拟网卡，需要给 `cloudflared.exe` 配置可用的独立分流，并重新验证。不要把虚拟 DNS 地址写入 Tunnel 配置，也不要关闭 TLS 校验。

Tunnel 使用出站 7844 端口，无需开放本机入站端口。现有配置使用 HTTP/2。检查 `tunnel.log` 中的 `Registered tunnel connection`，以及本机 `http://127.0.0.1:20241/ready`；`readyConnections` 只反映 Tunnel 到 Cloudflare 的链路。若外部返回 502，同时检查 `Status` 输出中的 `Origin`、`McpListening` 和 `mcp.log`。Windows 的 TCP 排除范围可以用 `netsh interface ipv4 show excludedportrange protocol=tcp` 查看，自动分配端口适用于保留范围随后变化的情况。

只读验收包括：无令牌返回 401、有令牌获取 9 个工具与 3 个资源、读取指南和 `workshop_status(action="machine")`、云端刷新目录。异步幂等与失联行为由 Workshop 的隔离测试验证，接入测试不启动真实制作或投稿。

参考：[Cloudflare 命令行建 Tunnel](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/create-local-tunnel/)、[运行参数](https://developers.cloudflare.com/tunnel/reference/run-parameters/)。
