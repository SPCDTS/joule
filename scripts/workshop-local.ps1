param(
  [ValidateSet("Run", "Install", "Status", "Stop")][string]$Action = "Status",
  [string]$Root = (Split-Path $PSScriptRoot -Parent)
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path -LiteralPath $Root).Path
$TaskName = "joule-workshop"
if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) -and (Get-ScheduledTask -TaskName "cs-agent-workshop" -ErrorAction SilentlyContinue)) {
  $TaskName = "cs-agent-workshop"
}
$Runner = Join-Path $PSScriptRoot "workshop-local.mjs"
$Runtime = Join-Path $Root "data\workshop-bridge"
$Launcher = Join-Path $Runtime "launcher"
function Stop-Bridge {
  $PidFile = Join-Path $Runtime "supervisor.pid"
  if (Test-Path -LiteralPath $PidFile) {
    $SupervisorId = [int][System.IO.File]::ReadAllText($PidFile)
    $Supervisor = Get-CimInstance Win32_Process -Filter "ProcessId = $SupervisorId"
    if ($Supervisor) {
      $KnownRunners = @($Runner, (Join-Path $Root "scripts\workshop-local.mjs"), (Join-Path $Launcher "workshop-local.mjs"))
      if ($Supervisor.Name -ne "node.exe" -or -not ($KnownRunners | Where-Object { $Supervisor.CommandLine -like ('*"' + [WildcardPattern]::Escape($_) + '"*') })) {
        throw "Supervisor PID does not match this Workshop launcher"
      }
      [System.IO.File]::WriteAllText((Join-Path $Root "secrets\workshop\stop.request"), [string]$SupervisorId, [System.Text.UTF8Encoding]::new($false))
      Wait-Process -Id $SupervisorId -Timeout 20 -ErrorAction SilentlyContinue
      if (Get-Process -Id $SupervisorId -ErrorAction SilentlyContinue) { throw "Workshop supervisor did not stop" }
    }
  }
  Stop-ScheduledTask -TaskName $TaskName
}
switch ($Action) {
  "Install" {
    # 使用当前用户的交互会话，让 Workshop 能连接 Steam 和 CS2。
    $User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $Shell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($Existing -and $Existing.State -eq "Running") { Stop-Bridge }
    New-Item -ItemType Directory -Force -Path $Launcher | Out-Null
    foreach ($Name in @("workshop-local.ps1", "workshop-local.mjs")) {
      $Source = Join-Path $PSScriptRoot $Name
      $Destination = Join-Path $Launcher $Name
      if ($Source -ne $Destination) { Copy-Item -LiteralPath $Source -Destination $Destination -Force }
    }
    $Script = Join-Path $Launcher "workshop-local.ps1"
    $Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $Script + '" -Action Run -Root "' + $Root + '"'
    $TaskAction = New-ScheduledTaskAction -Execute $Shell -Argument $Arguments -WorkingDirectory $Root
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
    $Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
    $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    if ($Existing) {
      Set-ScheduledTask -TaskName $TaskName -Action $TaskAction | Out-Null
    } else {
      Register-ScheduledTask -TaskName $TaskName -Action $TaskAction -Trigger $Trigger -Principal $Principal -Settings $Settings -Description "Joule 本机 Workshop MCP 与 Cloudflare Tunnel" -Force | Out-Null
    }
    Start-ScheduledTask -TaskName $TaskName
    Write-Output "已安装并启动 $TaskName；下次登录 Windows 自动启动。"
  }
  "Run" {
    $Node = (Get-Command node.exe -ErrorAction Stop).Source
    $Arguments = '"' + $Runner + '" "' + $Root + '"'
    $Process = Start-Process -FilePath $Node -ArgumentList $Arguments -WorkingDirectory $Root -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput (Join-Path $Runtime "supervisor.stdout.log") -RedirectStandardError (Join-Path $Runtime "supervisor.stderr.log")
    exit $Process.ExitCode
  }
  "Status" {
    Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
    Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object LastRunTime, LastTaskResult, NextRunTime
    $Active = Join-Path $Runtime "tunnel.active.json"
    if (Test-Path -LiteralPath $Active) {
      $Config = Get-Content -Raw -Encoding UTF8 -LiteralPath $Active | ConvertFrom-Json
      $Origin = [uri]($Config.ingress | Where-Object { $_.path -eq "^/mcp$" }).service
      $Listening = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $Origin.Port -State Listen -ErrorAction SilentlyContinue
      [pscustomobject]@{ Origin = $Origin.Authority; McpListening = [bool]$Listening } | Format-List
    } else {
      Write-Output "MCP 尚未就绪，未发现活动 Tunnel 配置。"
    }
  }
  "Stop" {
    Stop-Bridge
    Write-Output "已停止连接进程；制作任务状态请通过 Workshop 核对。"
  }
}
