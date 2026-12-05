# 每个任务一个 worktree；新任务使用语义前缀分支（如 feat/xxx）和独立 Workers 依赖。
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet("new", "rm", "list")][string]$Action,
  [Parameter(Position = 1)][ValidatePattern('^((feat|fix|docs|refactor|test|chore|ci|codex)/)?[a-z0-9][a-z0-9-]*$')][string]$Name
)
$ErrorActionPreference = "Stop"
function Invoke-Git {
  $out = & git @args
  if ($LASTEXITCODE) { throw "git $($args -join ' ') 失败（退出码 $LASTEXITCODE）" }
  $out
}
$main = Split-Path (Invoke-Git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir) -Parent
Invoke-Git -C $main config core.hooksPath scripts/hooks | Out-Null
if ($Action -eq "list") { Invoke-Git -C $main worktree list; return }
if (!$Name) { throw "缺少名称：scripts/wt.ps1 $Action <前缀/名称>" }
$suffix = ($Name -split '/')[-1]
$path = [System.IO.Path]::GetFullPath("$main-wt-$suffix")
$branch = if ($Name.Contains('/')) { $Name } else { "feat/$Name" }
if ($Action -eq "rm") {
  $branch = Invoke-Git -C $path symbolic-ref --short HEAD
}
switch ($Action) {
  "new" {
    if (Test-Path -LiteralPath $path) { throw "已存在：$path" }
    Invoke-Git -C $main worktree add -q -b $branch $path main | Out-Null
    "worktree：$path（分支 $branch）。进入后运行 npm run install:workers，依赖只安装在该 worktree。"
  }
  "rm" {
    if (!(Test-Path -LiteralPath $path)) { throw "不存在：$path" }
    $entry = Get-Item -LiteralPath $path -Force
    if ($entry.LinkType -or $entry.FullName -ne $path) { throw "worktree 路径不是预期的普通目录：$path" }
    if ((Invoke-Git -C $path rev-parse --show-toplevel).Replace('/', '\') -ne $path.Replace('/', '\')) { throw "worktree 根目录不匹配" }
    if (Invoke-Git -C $path status --porcelain) { throw "worktree 有未提交或未跟踪的文件：$path" }
    Invoke-Git -C $main worktree remove $path
    & git -C $main branch -d $branch 2>$null
    if ($LASTEXITCODE) { "分支 $branch 尚未合并进 main，已保留" }
  }
}
