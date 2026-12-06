# 部署到远程服务器
#
#   pwsh -File scripts/deploy.ps1 -Server my-server
#   pwsh -File scripts/deploy.ps1 -Server my-server -PublicUrl https://quant.example.com
#
# 本脚本刻意**不含任何站点专属信息**（主机别名、域名、服务器路径）。那些属于部署者
# 自己的环境，不属于项目代码：把某个人的服务器域名写进仓库，既让新人困惑，也让仓库
# 一旦转公开就变成信息泄漏。
#
# 把常用值写进 `deploy.local.ps1`（已在 .gitignore 中）即可免去每次输入：
#
#   @{ Server = 'my-server'; RemoteDir = '/opt/autoquant'; PublicUrl = 'https://quant.example.com' }
#
# 用法：  pwsh -File scripts/deploy.ps1 -Server my-server
#
# --- 为什么排除列表写死在脚本里 -------------------------------------------------
#
# 打包时必须排除 `.env`。曾经漏掉过一次，结果本地的开发配置覆盖了服务器的实盘配置，
# **服务静默切到了模拟盘** —— 不报错，只是所有交易悄悄跑到错误的环境上。这类问题
# 不会自己暴露，所以排除项固化在这里，而不是靠每次记得。
#
# 其余排除项：node_modules（服务器上重装较快）、data（服务器上的数据库与密钥，绝不
# 能被覆盖）、vendor（大体积可再生的研究资料）。
#
# ⚠️ `dist` **不在排除列表里**，这是刻意的，也是踩过坑之后的决定。
#
# 原设计是"服务器上重新构建"，理由是避免陈旧产物。但部署目标常常是**小内存机器**
# （2 GB、且**没有 swap**），而 `vite build` 处理两千多个模块时很容易超过可用内存 ——
# 结果是**服务器被 OOM 打死**，还得人工重启。构建产物是纯静态文件，本地构建完直接
# 传过去不占用目标机任何构建内存，这个方向明显更安全。
#
# 顺带的好处：服务器上不再需要 devDependencies。

param(
    [string]$Server,
    [string]$RemoteDir,
    [string]$PublicUrl,
    [switch]$SkipBuild,
    # 允许在工作树不干净时部署（见下面「检查工作树是否干净」那段的原因）。
    [switch]$AllowDirty,
    # 强制全量打包上传（默认在远端版本可追溯且工作树干净时自动走增量极速部署）。
    [switch]$Full
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

# --- 本地覆盖（不进仓库） ----------------------------------------------------
$localConfig = Join-Path $repoRoot 'deploy.local.ps1'
if (Test-Path $localConfig) {
    $cfg = & $localConfig
    if (-not $Server)    { $Server    = $cfg.Server }
    if (-not $RemoteDir) { $RemoteDir = $cfg.RemoteDir }
    if (-not $PublicUrl) { $PublicUrl = $cfg.PublicUrl }
}
if (-not $RemoteDir) { $RemoteDir = '/opt/autoquant' }

if (-not $Server) {
    Write-Host "缺少 -Server 参数。" -ForegroundColor Red
    Write-Host "请传入目标主机（ssh 别名或 user@host），或创建 deploy.local.ps1：" -ForegroundColor Yellow
    Write-Host "    @{ Server = 'my-server'; RemoteDir = '/opt/autoquant' }" -ForegroundColor Yellow
    exit 1
}

# --- 全量备份（AGENTS.md 要求："定期 git bundle 做全量备份，保证本地完整"）------
#
# 为什么放在这里：部署是这个项目里最频繁的"有意义的时刻"，而"记得手动备份"恰恰最
# 容易忘 —— 实测这一次：仓库已经跑了 450 个提交，`.dsh/backups` 里**一个备份都没有**。
#
# 保留最近 5 个：bundle 只有 2–3 MB（本仓库实测），留几个不占地方；全留则无限增长。
# 失败**不阻断部署** —— 备份是保险，不是部署的前置条件。
$backupDir = Join-Path $repoRoot '.dsh\backups'
New-Item -ItemType Directory -Force $backupDir | Out-Null
$bundlePath = Join-Path $backupDir ('aq-' + (Get-Date -Format 'yyyyMMdd-HHmm') + '.bundle')
git -C $repoRoot bundle create $bundlePath --all *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Host "    ⚠️  git bundle 备份失败（继续部署）" -ForegroundColor Yellow
} else {
    Write-Host "    ✓ 已备份 $(Split-Path $bundlePath -Leaf)" -ForegroundColor DarkGray
    Get-ChildItem $backupDir -Filter '*.bundle' |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip 5 |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

$excludes = @(
    '--exclude=.env',                    # ← 关键：绝不覆盖服务器的环境配置
    '--exclude=.env.local',
    '--exclude=.env.*',
    '--exclude=./deploy.local.ps1',
    '--exclude=./deploy.local.sh',
    '--exclude=deploy.local.*',
    '--exclude=sensitive-patterns.txt',
    '--exclude=./AGENTS.md',
    '--exclude=./node_modules',
    '--exclude=./packages/*/node_modules',
    '--exclude=./data',                 # 数据库、主密钥、JWT 密钥、日志
    '--exclude=*.sqlite',
    '--exclude=*.sqlite*',
    '--exclude=*.db',
    '--exclude=*.master.key',
    '--exclude=*.pem',
    '--exclude=*.key',
    '--exclude=*.p12',
    '--exclude=*.pfx',
    '--exclude=*.jks',
    '--exclude=*.keystore',
    '--exclude=id_rsa*',
    '--exclude=id_ed25519*',
    '--exclude=known_hosts',
    '--exclude=.npmrc',
    '--exclude=.pypirc',
    '--exclude=credentials.json',
    '--exclude=service-account*.json',
    '--exclude=./logs',
    '--exclude=*.log',
    '--exclude=npm-debug.log*',
    '--exclude=yarn-error.log*',
    '--exclude=./docs/research/vendor', # 大体积可再生的供应商文档副本
    '--exclude=./.git',
    # ⚠️ **`.dsh` 与 `.agent-teams` 必须排除** —— 2026-10-03 实测发现的问题：
    #
    # 上面的 bundle 清理**只在本地跑**（`Select-Object -Skip 5`），而服务器上没有任何
    # 清理。不排除 `.dsh` 时，每次部署都会把 5 个 bundle（约 15 MB）传上去并留在
    # `/opt/autoquant/.dsh/backups/` 里 —— **只增不减**。实测一天部署约 10 次后
    # 那里累积到 **87 个 · 247 MB**，而磁盘只剩 11 GB。
    #
    # 服务器需要的是**运行代码**，备份留在本地就够（它本来就是"本地完整"的保险）。
    '--exclude=.dsh',
    '--exclude=.agents',                # Antigravity 工作流 Skill（仅开发环境使用，不上传生产运行目录）
    '--exclude=.agent-teams',           # 团队协作状态：含凭 brief 生成的 team.json 与 inbox，其中有部署者环境信息
    '--exclude=.claude',
    '--exclude=.cursor',
    '--exclude=.continue',
    '--exclude=.aider*',
    '--exclude=.codeium',
    '--exclude=.windsurf',
    '--exclude=./copilot',
    '--exclude=*.chatlog',
    '--exclude=*.session.json',
    '--exclude=./.aws',
    '--exclude=./.ssh',
    '--exclude=./.gnupg',
    '--exclude=./.vscode',
    '--exclude=./.idea',
    '--exclude=*.swp',
    '--exclude=*~',
    '--exclude=.DS_Store',
    '--exclude=Thumbs.db',
    '--exclude=desktop.ini',
    '--exclude=./.ui-lab',
    '--exclude=./.aqtest',
    '--exclude=./packages/server/src/tmpprobe',
    '--exclude=probe*.ts',
    '--exclude=probe*.mjs',
    '--exclude=./_ui-directions.html',
    '--exclude=./.dsh_tmp_*',
    '--exclude=*.tsbuildinfo',
    '--exclude=./packages/web/ui-audit',
    '--exclude=./packages/web/ui-smoke',
    '--exclude=*.tar.gz',
    '--exclude=./_deploy.tar.gz',
    '--exclude=./_deploy-*.tar.gz',
    '--exclude=./_deploy.*.tar.gz',
    '--exclude=./.deploy-stage.*',
    '--exclude=./.deploy-backup.*'
    # 注意：dist **不排除** —— 本地构建好一起传，见文件顶部说明。
)

# ---------------------------------------------------------------------------
# 本地构建前端
# ---------------------------------------------------------------------------
# 在**本地**构建，产物随包传过去。目标机常常是 2 GB 且无 swap 的小机器，
# 在上面跑 `vite build` 会把它 OOM 打死（真实发生过，还需要人工重启）。
#
# 这一步放在打包之前：构建失败就该**中止部署**，而不是把一个不完整/陈旧的包
# 传到线上。
#
# ## ⚠️ 两道闸，都**不能接管道**
#
# PowerShell 里 `cmd 2>&1 | Select-String ...` 之后，`$LASTEXITCODE` 是
# **`Select-String` 的**（有输入就返回 0），不是 `cmd` 的 —— 于是无论成功还是
# 失败都会读到 0，`throw` 永远不会执行。见 `docs/AGENTS.md` §3.1。
#
# 这个脚本原来正是这么写的（`& npm run build 2>&1 | Select-String ...`），
# 所以那句"构建失败，已中止部署"**从来没生效过**。重定向到文件再读退出码才是真的。
#
# ## ⚠️ 为什么必须先 typecheck
#
# `npm run build` **只编前端**（`--workspace @aq/web`）。服务端的语法错误它
# 一点都不会碰 —— 实测代价：一个漏掉的反引号让 `prompt.ts` 解析失败，
# 而"构建成功"照样放行、包照样传上去、**服务在线上进入崩溃循环**
# （`systemctl` 显示 `activating (auto-restart)`，进程 exit-code 1）。
# 类型检查是唯一能在本地拦住那类错误的闸。
# ---------------------------------------------------------------------------
# 1) 工作树干净检查（提前到构建与探测之前，避免脏树白跑构建）
# ---------------------------------------------------------------------------
Write-Host "==> 检查工作树是否干净" -ForegroundColor Cyan
if (-not $AllowDirty) {
    $dirtyPaths = @(& git -C $repoRoot -c core.quotePath=false status --porcelain)
    if ($dirtyPaths.Count -gt 0) {
        Write-Host ""
        Write-Host "    ✗ 工作树不干净，共 $($dirtyPaths.Count) 项：" -ForegroundColor Red
        $dirtyPaths | Select-Object -First 12 | ForEach-Object { Write-Host "        $_" -ForegroundColor Red }
        if ($dirtyPaths.Count -gt 12) { Write-Host "        …（还有 $($dirtyPaths.Count - 12) 项）" -ForegroundColor Red }
        Write-Host ""
        Write-Host "    这些改动会一起上线，而 build-info 里的 commitShort 只指向 HEAD。" -ForegroundColor Yellow
        Write-Host "    先 commit（或 stash）再部署；确实要带着改动上线用 -AllowDirty。" -ForegroundColor Yellow
        throw "工作树不干净，已中止部署。"
    }
    Write-Host "    ✓ 工作树干净"
}

# ---------------------------------------------------------------------------
# 2) 自动探测是否可走「增量极速部署」（仅传变更文件 + 后端纯改动免跑 vite build）
# ---------------------------------------------------------------------------
# 为什么做增量：全量打包（含 packages/web/dist 与历史文档）约 4.9 MB，跨网带宽抖动时
# 一次 scp 动辄 2–8 分钟；而 90% 的日常迭代只改几个后端 .ts 文件（总计 5–30 KB）。
# 只要远端 build-info.json 存在、dirty=false、且其 commit 在本地 git 历史中，
# 我们就能 100% 精确算出 git diff，只打包变更文件，并在无前端/shared 改动时自动跳过 vite build。
$gitSha = (& git -C $repoRoot rev-parse HEAD).Trim()
$deployMode = 'full'
$incrementalFiles = New-Object System.Collections.Generic.List[string]
$deletedFiles = New-Object System.Collections.Generic.List[string]
$needsWebBuild = $true
$replaceWebDist = $true
$needsServerBuild = $true
$replaceServerDist = $true

function Test-DeployExcludedPath([string]$relPath) {
    $norm = ($relPath.Replace('\', '/') -replace '^\./', '')
    $leaf = $norm.Split('/')[-1]
    if ($norm -eq '.env.example' -or $norm -like '*/.env.example') { return $false }
    if ($leaf -eq '.env' -or $leaf -eq '.env.local' -or $leaf -like '.env.*') { return $true }
    if ($leaf -eq 'deploy.local.ps1' -or $leaf -eq 'deploy.local.sh' -or $leaf -like 'deploy.local.*') { return $true }
    if ($leaf -eq 'sensitive-patterns.txt' -or $norm -eq 'AGENTS.md') { return $true }
    if ($norm -like 'node_modules/*' -or $norm -like 'packages/*/node_modules/*') { return $true }
    if ($norm -like 'data/*' -or $norm -like '*/data/*' -or $norm -like 'logs/*' -or $norm -like '*/logs/*' -or $norm -like 'docs/research/vendor/*') { return $true }
    if ($norm -like '.git/*' -or $norm -like '.dsh/*' -or $norm -like '*/.dsh/*' -or $norm -like '.agents/*' -or $norm -like '*/.agents/*' -or $norm -like '.agent-teams/*' -or $norm -like '*/.agent-teams/*') { return $true }
    if ($norm -like '.claude/*' -or $norm -like '*/.claude/*' -or $norm -like '.cursor/*' -or $norm -like '*/.cursor/*' -or $norm -like '.continue/*' -or $norm -like '*/.continue/*' -or $norm -like '.aider*' -or $norm -like '*/.aider*' -or $norm -like '.codeium/*' -or $norm -like '*/.codeium/*' -or $norm -like '.windsurf/*' -or $norm -like '*/.windsurf/*' -or $norm -like 'copilot/*' -or $norm -like '*/copilot/*') { return $true }
    if ($norm -like '.aws/*' -or $norm -like '*/.aws/*' -or $norm -like '.ssh/*' -or $norm -like '*/.ssh/*' -or $norm -like '.gnupg/*' -or $norm -like '*/.gnupg/*' -or $norm -like '.vscode/*' -or $norm -like '*/.vscode/*' -or $norm -like '.idea/*' -or $norm -like '*/.idea/*') { return $true }
    if ($norm -like '.ui-lab/*' -or $norm -like '.aqtest/*' -or $norm -like 'packages/server/src/tmpprobe/*' -or $norm -like 'packages/web/ui-audit/*' -or $norm -like 'packages/web/ui-smoke/*' -or $norm -eq '_ui-directions.html' -or $norm -like '.dsh_tmp_*') { return $true }
    if ($leaf -like '*.sqlite' -or $leaf -like '*.sqlite*' -or $leaf -like '*.db' -or $leaf -like '*.master.key' -or $leaf -like '*.pem' -or $leaf -like '*.key' -or $leaf -like '*.p12' -or $leaf -like '*.pfx' -or $leaf -like '*.jks' -or $leaf -like '*.keystore') { return $true }
    if ($leaf -like 'id_rsa*' -or $leaf -like 'id_ed25519*' -or $leaf -eq 'known_hosts' -or $leaf -eq '.npmrc' -or $leaf -eq '.pypirc' -or $leaf -eq 'credentials.json' -or $leaf -like 'service-account*.json') { return $true }
    if ($leaf -like '*.log' -or $leaf -like 'npm-debug.log*' -or $leaf -like 'yarn-error.log*' -or $leaf -like '*.chatlog' -or $leaf -like '*.session.json' -or $leaf -like '*.swp' -or $leaf -like '*~' -or $leaf -eq '.DS_Store' -or $leaf -eq 'Thumbs.db' -or $leaf -eq 'desktop.ini' -or $leaf -like '*.tsbuildinfo' -or $leaf -like '*.tar.gz' -or $leaf -like 'probe*.ts' -or $leaf -like 'probe*.mjs') { return $true }
    return $false
}

if (-not $Full -and -not $AllowDirty) {
    Write-Host "==> 探测远端基线（自动判断是否走增量极速部署）" -ForegroundColor Cyan
    $remoteInfoRaw = (& ssh -o BatchMode=yes -o ConnectTimeout=10 $Server "cat '$RemoteDir/build-info.json' 2>/dev/null || true" 2>$null) -join "`n"
    if ($LASTEXITCODE -eq 0 -and $remoteInfoRaw.Trim().StartsWith('{')) {
        try {
            $remoteInfo = $remoteInfoRaw | ConvertFrom-Json
            $remoteCommit = [string]$remoteInfo.commit
            $remoteDirty = [bool]$remoteInfo.dirty
            if (-not $remoteDirty -and $remoteCommit -match '^[0-9a-f]{40}$') {
                & git -C $repoRoot merge-base --is-ancestor $remoteCommit $gitSha 2>$null
                if ($LASTEXITCODE -eq 0) {
                    $diffLines = @(& git -C $repoRoot -c core.quotePath=false diff --name-status --no-renames "$remoteCommit..$gitSha")
                    if ($LASTEXITCODE -eq 0 -and $diffLines.Count -le 120) {
                        $webTouched = $false
                        $serverTouched = $false
                        foreach ($line in $diffLines) {
                            if ([string]::IsNullOrWhiteSpace($line)) { continue }
                            $parts = $line -split "`t", 2
                            if ($parts.Count -lt 2) { continue }
                            $status = $parts[0].Trim()
                            $path = $parts[1].Trim().Replace('\', '/')
                            if (Test-DeployExcludedPath $path) { continue }
                            if ($path -like 'packages/web/*' -or $path -like 'packages/shared/*' -or $path -eq 'scripts/compress-web-dist.mjs' -or $path -eq 'package.json' -or $path -eq 'package-lock.json') {
                                $webTouched = $true
                            }
                            if ($path -like 'packages/server/*' -or $path -like 'packages/shared/*' -or $path -eq 'scripts/build-server.mjs' -or $path -eq 'package.json' -or $path -eq 'package-lock.json') {
                                $serverTouched = $true
                            }
                            if ($status -eq 'D') {
                                $deletedFiles.Add($path)
                            } else {
                                if (Test-Path (Join-Path $repoRoot $path)) {
                                    $incrementalFiles.Add($path)
                                }
                            }
                        }
                        $deployMode = 'incremental'
                        $needsWebBuild = $webTouched
                        $replaceWebDist = $webTouched
                        $needsServerBuild = $serverTouched
                        $replaceServerDist = $serverTouched
                        $remoteShort = $remoteCommit.Substring(0, 7)
                        Write-Host "    ✓ 命中增量部署：$remoteShort → $($gitSha.Substring(0, 7))（变更 $($incrementalFiles.Count) 个，删除 $($deletedFiles.Count) 个，后端$(if ($serverTouched) { '重建 dist' } else { '跳过' })，前端$(if ($webTouched) { '重建 dist' } else { '跳过' })）" -ForegroundColor Green
                    }
                }
            }
        } catch {
            Write-Host "    提示：远端 build-info 解析失败，自动回退全量部署" -ForegroundColor DarkGray
        }
    }
    if ($deployMode -eq 'full') {
        Write-Host "    → 回退全量部署（远端无干净可追溯基线或变更超过 120 文件）" -ForegroundColor DarkGray
    }
} elseif ($Full) {
    Write-Host "==> 已指定 -Full，执行全量部署" -ForegroundColor Yellow
}

# ---------------------------------------------------------------------------
# 3) 本地类型检查与按需前端构建
# ---------------------------------------------------------------------------
if (-not $SkipBuild) {
    $tcLog = Join-Path $env:TEMP 'aq-typecheck.log'
    Write-Host "==> 类型检查（全仓）" -ForegroundColor Cyan
    & npm.cmd run typecheck *> $tcLog
    if ($LASTEXITCODE -ne 0) {
        Get-Content $tcLog | Select-String -Pattern 'error TS' | Select-Object -First 12 | ForEach-Object { Write-Host "    $($_.Line.Trim())" -ForegroundColor Red }
        throw "类型检查失败，已中止部署（服务端的错误 build 抓不到，只有这一步能拦）"
    }

    if ($needsServerBuild) {
        $srvBuildLog = Join-Path $env:TEMP 'aq-build-server.log'
        Write-Host "==> 本地预编译后端（单文件 ESM，去除生产 tsx/esbuild）" -ForegroundColor Cyan
        & npm.cmd run build:server *> $srvBuildLog
        if ($LASTEXITCODE -ne 0) {
            Get-Content $srvBuildLog | Select-Object -First 20 | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
            throw "后端预编译失败，已中止部署"
        }
        Get-Content $srvBuildLog | Select-String -Pattern 'built packages/server/dist' | Select-Object -First 2 | ForEach-Object { Write-Host "    $($_.Line.Trim())" }
        $srvDistEntry = Join-Path $repoRoot 'packages/server/dist/index.mjs'
        if (-not (Test-Path $srvDistEntry)) { throw "后端编译完成但找不到 packages/server/dist/index.mjs，已中止" }
    } else {
        Write-Host "==> 后端与 shared 无改动，自动跳过后端预编译" -ForegroundColor DarkGray
    }

    if ($needsWebBuild) {
        $buildLog = Join-Path $env:TEMP 'aq-build.log'
        Write-Host "==> 本地构建前端（含 .br/.gz 静态预压缩）" -ForegroundColor Cyan
        $env:VITE_BUILD_COMMIT = (& git -C $repoRoot rev-parse --short HEAD).Trim()
        $env:VITE_BUILD_TIME = (Get-Date).ToString('MM-dd HH:mm')
        & npm.cmd run build:web *> $buildLog
        if ($LASTEXITCODE -ne 0) {
            Get-Content $buildLog | Select-String -Pattern 'error|✗' | Select-Object -First 12 | ForEach-Object { Write-Host "    $($_.Line.Trim())" -ForegroundColor Red }
            throw "本地构建失败，已中止部署（不会把陈旧产物传上去）"
        }
        Get-Content $buildLog | Select-String -Pattern 'built in|pre-compressed' | Select-Object -First 3 | ForEach-Object { Write-Host "    $($_.Line.Trim())" }

        $distIndex = Join-Path $repoRoot 'packages/web/dist/index.html'
        if (-not (Test-Path $distIndex)) { throw "构建完成但找不到 packages/web/dist/index.html —— 产物不完整，已中止" }
    } else {
        Write-Host "==> 前端与 shared 无改动，自动跳过 vite build" -ForegroundColor DarkGray
    }
} else {
    Write-Host "==> 跳过本地构建（-SkipBuild）" -ForegroundColor Yellow
    if ($replaceServerDist) {
        # 后端单文件编译仅需 ~110ms，即便传了 -SkipBuild 也自动刷新，避免把陈旧 dist/index.mjs 推上线
        $srvBuildLog = Join-Path $env:TEMP 'aq-build-server.log'
        & npm.cmd run build:server *> $srvBuildLog
        if ($LASTEXITCODE -ne 0) {
            Get-Content $srvBuildLog | Select-Object -First 20 | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
            throw "后端预编译失败，已中止部署"
        }
        Get-Content $srvBuildLog | Select-String -Pattern 'built packages/server/dist' | Select-Object -First 1 | ForEach-Object { Write-Host "    $($_.Line.Trim())" }
    }
    if ($replaceWebDist -and -not (Test-Path (Join-Path $repoRoot 'packages/web/dist/index.html'))) {
        throw "packages/web/dist 不存在，无法跳过构建。去掉 -SkipBuild 或先手动构建一次。"
    }
}

Write-Host "==> 生成构建信息（build-info.json）" -ForegroundColor Cyan
$buildInfoPath = Join-Path $repoRoot 'build-info.json'
$buildInfo = [ordered]@{
    commit      = $gitSha
    commitShort = $gitSha.Substring(0, 7)
    branch      = (& git -C $repoRoot rev-parse --abbrev-ref HEAD).Trim()
    subject     = (& git -C $repoRoot log -1 --format=%s).Trim()
    committedAt = (& git -C $repoRoot log -1 --format=%cI).Trim()
    deployedAt  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss'Z'")
    dirty       = [bool](& git -C $repoRoot status --porcelain)
    repository  = ((& git -C $repoRoot remote get-url origin) -replace '^(https?://)[^/@]+@', '$1' -replace '\.git$', '').Trim()
}
[System.IO.File]::WriteAllText(
    $buildInfoPath,
    ($buildInfo | ConvertTo-Json),
    (New-Object System.Text.UTF8Encoding($false))
)
Write-Host "    $($buildInfo.branch) @ $($buildInfo.commitShort)$(if ($buildInfo.dirty) { '（工作区有未提交改动）' })"

Write-Host "==> 打包（$(if ($deployMode -eq 'incremental') { '增量极速包' } else { '全量包，排除 .env / data / node_modules' })）" -ForegroundColor Cyan
$archive = Join-Path $env:TEMP "aq-deploy.$PID.tar.gz"
$tarListFile = Join-Path $env:TEMP "aq-deploy.$PID.files.txt"
try {
  if ($deployMode -eq 'incremental') {
    $packList = New-Object System.Collections.Generic.List[string]
    $packList.Add('build-info.json')
    foreach ($f in $incrementalFiles) { $packList.Add($f) }
    if ($replaceServerDist -and (Test-Path (Join-Path $repoRoot 'packages/server/dist'))) {
      $packList.Add('packages/server/dist')
    }
    if ($replaceWebDist -and (Test-Path (Join-Path $repoRoot 'packages/web/dist'))) {
      $packList.Add('packages/web/dist')
    }
    [System.IO.File]::WriteAllText(
      $tarListFile,
      (($packList | Select-Object -Unique) -join "`n") + "`n",
      (New-Object System.Text.UTF8Encoding($false))
    )
    & tar -czf $archive -C $repoRoot -T $tarListFile 2>&1 | Out-Null
  } else {
    & tar -czf $archive @excludes -C $repoRoot . 2>&1 | Out-Null
  }
  if ($LASTEXITCODE -ne 0) {
    throw "tar 打包失败（退出码 $LASTEXITCODE）"
  }
  $sizeKb = [math]::Round((Get-Item $archive).Length / 1KB, 1)
  Write-Host "    $sizeKb KB"

  Write-Host "==> 传输到 ${Server}:/tmp/aq.tar.gz" -ForegroundColor Cyan
  $scpOut = & scp -o BatchMode=yes $archive "${Server}:/tmp/aq.tar.gz" 2>&1
  if ($LASTEXITCODE -ne 0) {
    $scpOut | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
    throw "scp 失败（退出码 $LASTEXITCODE）—— 上面的输出是 scp 自己说的原因"
  }
} finally {
  if (Test-Path $archive) { Remove-Item $archive -Force }
  if (Test-Path $tarListFile) { Remove-Item $tarListFile -Force }
  if (Test-Path $buildInfoPath) { Remove-Item $buildInfoPath -Force }
}

$replaceDistFlag = if ($replaceWebDist) { 'yes' } else { 'no' }
$replaceServerDistFlag = if ($replaceServerDist) { 'yes' } else { 'no' }
$safeDeleted = @($deletedFiles | Where-Object { $_ -and -not $_.StartsWith('/') -and -not $_.Contains('..') -and -not (Test-DeployExcludedPath $_) })
$deletedB64 = if ($safeDeleted.Count -gt 0) {
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($safeDeleted -join "`n") + "`n"))
} else {
    ''
}

$remote = @"
set -e

export PATH=/usr/local/node22/bin:`$PATH
REMOTE_DIR="$RemoteDir"
cd "`$REMOTE_DIR"

# 解压前先看一眼 .env 是否还在，避免把它弄丢
HAD_ENV=`$( [ -f .env ] && echo yes || echo no )

STAGE_DIR="`$REMOTE_DIR/.deploy-stage.`$`$"
BACKUP_DIR="`$REMOTE_DIR/.deploy-backup.`$`$"
NEW_FILES_LIST="/tmp/aq-newfiles.`$`$"
ROLLBACK_ARMED=0
DEPLOY_SUCCEEDED=0
SERVICE_RESTARTED=0
NPM_INSTALLED=0
DIST_REPLACED=0
SERVER_DIST_REPLACED=0

rollback_deploy() {
  if [ -s "`$NEW_FILES_LIST" ]; then
    while IFS= read -r rel <&3 || [ -n "`$rel" ]; do
      [ -n "`$rel" ] && rm -rf -- "`$REMOTE_DIR/`$rel" 2>/dev/null || true
    done 3< "`$NEW_FILES_LIST"
  fi
  if [ "`$DIST_REPLACED" -eq 1 ]; then
    rm -rf -- "`$REMOTE_DIR/packages/web/dist" 2>/dev/null || true
    if [ -d "`$BACKUP_DIR/packages/web/dist" ]; then
      mkdir -p "`$REMOTE_DIR/packages/web" 2>/dev/null || true
      mv -- "`$BACKUP_DIR/packages/web/dist" "`$REMOTE_DIR/packages/web/dist" 2>/dev/null || true
    fi
  fi
  if [ "`$SERVER_DIST_REPLACED" -eq 1 ]; then
    rm -rf -- "`$REMOTE_DIR/packages/server/dist" 2>/dev/null || true
    if [ -d "`$BACKUP_DIR/packages/server/dist" ]; then
      mkdir -p "`$REMOTE_DIR/packages/server" 2>/dev/null || true
      mv -- "`$BACKUP_DIR/packages/server/dist" "`$REMOTE_DIR/packages/server/dist" 2>/dev/null || true
    fi
  fi
  if [ "`$NPM_INSTALLED" -eq 1 ]; then
    rm -rf -- "`$REMOTE_DIR/node_modules" 2>/dev/null || true
    if [ -d "`$BACKUP_DIR/node_modules" ]; then
      mv -- "`$BACKUP_DIR/node_modules" "`$REMOTE_DIR/node_modules" 2>/dev/null || true
    fi
    for ws in shared server web; do
      rm -rf -- "`$REMOTE_DIR/packages/`$ws/node_modules" 2>/dev/null || true
      if [ -d "`$BACKUP_DIR/packages/`$ws/node_modules" ]; then
        mkdir -p "`$REMOTE_DIR/packages/`$ws" 2>/dev/null || true
        mv -- "`$BACKUP_DIR/packages/`$ws/node_modules" "`$REMOTE_DIR/packages/`$ws/node_modules" 2>/dev/null || true
      fi
    done
  fi
  if [ -d "`$BACKUP_DIR" ] && [ -n "`$(ls -A "`$BACKUP_DIR" 2>/dev/null)" ]; then
    (cd "`$BACKUP_DIR" && tar -cf - .) | tar -xf - -C "`$REMOTE_DIR" 2>/dev/null || true
  fi
  chown -R autoquant:autoquant "`$REMOTE_DIR" 2>/dev/null || true
  chmod 600 "`$REMOTE_DIR/.env" 2>/dev/null || true
  if [ "`$SERVICE_RESTARTED" -eq 1 ]; then
    systemctl restart autoquant 2>/dev/null || true
  fi
}

on_exit() {
  rc=`$?
  set +e
  trap - EXIT
  if [ "`$DEPLOY_SUCCEEDED" -ne 1 ] && [ "`$ROLLBACK_ARMED" -eq 1 ]; then
    echo "    ⚠️  部署中止，正在回滚到上一版本..."
    rollback_deploy
  fi
  rm -rf -- "`$STAGE_DIR" "`$BACKUP_DIR" "`$NEW_FILES_LIST" /tmp/aq.tar.gz 2>/dev/null || true
  exit "`$rc"
}
trap on_exit EXIT

# 解压前先校验归档完整性，再解到隔离暂存区，避免损坏包或 npm ci 失败撕裂运行中的 dist 与代码
tar -tzf /tmp/aq.tar.gz >/dev/null
mkdir -p "`$STAGE_DIR"
tar -xzf /tmp/aq.tar.gz -C "`$STAGE_DIR"
rm -f /tmp/aq.tar.gz

if [ "$replaceDistFlag" = "yes" ] && [ ! -f "`$STAGE_DIR/packages/web/dist/index.html" ]; then
  echo "    ✗ 暂存包缺少 packages/web/dist/index.html，中止部署（未改动运行目录）"
  exit 1
fi
if [ "$replaceServerDistFlag" = "yes" ] && [ ! -f "`$STAGE_DIR/packages/server/dist/index.mjs" ]; then
  echo "    ✗ 暂存包缺少 packages/server/dist/index.mjs，中止部署（未改动运行目录）"
  exit 1
fi
"@

$remote += @"

# ---------------------------------------------------------------------------
# 先在暂存区完成依赖校验与安装，再原子切换到运行目录
# ---------------------------------------------------------------------------
# 依赖仍然要在服务器上装 —— node_modules 不适合跨平台传输。
# 用 --omit=dev --workspace=@aq/server --workspace=@aq/shared：生产环境直跑预编译单进程 packages/server/dist/index.mjs，不需要 React/Vite/tsx/esbuild/typescript/@types。
#
# 只在 package-lock 变了的时候装，且在暂存区运行 ``npm ci``：若装包失败，
# 运行中目录与 ``packages/web/dist`` 完全未被改动，服务保持原状不撕裂。
#
# HOME 必须指向可写目录：autoquant 的 shell 是 nologin，npm 写 ~/.npm/_logs 会失败，
# 报出来是 "Log files were not written"，看着像权限问题、其实是这个用户没有可写的 home。
LOCK_SRC="`$REMOTE_DIR/package-lock.json"
if [ -f "`$STAGE_DIR/package-lock.json" ]; then
  LOCK_SRC="`$STAGE_DIR/package-lock.json"
fi
LOCK_HASH=`$(md5sum "`$LOCK_SRC" | cut -d' ' -f1)-srvonly
STAMP_FILE="`$REMOTE_DIR/.deploy-lock-hash"
if [ "`$(cat "`$STAMP_FILE" 2>/dev/null)" != "`$LOCK_HASH" ]; then
    echo "==> 依赖有变化，正在暂存区预安装生产依赖（npm ci --omit=dev --workspace=@aq/server）"
    mkdir -p /tmp/aqhome
    chown autoquant:autoquant /tmp/aqhome 2>/dev/null || true
    for pkgrel in package.json package-lock.json packages/shared/package.json packages/server/package.json packages/web/package.json; do
        if [ ! -f "`$STAGE_DIR/`$pkgrel" ] && [ -f "`$REMOTE_DIR/`$pkgrel" ]; then
            mkdir -p "`$(dirname "`$STAGE_DIR/`$pkgrel")"
            cp -a -- "`$REMOTE_DIR/`$pkgrel" "`$STAGE_DIR/`$pkgrel"
        fi
    done
    chown -R autoquant:autoquant "`$STAGE_DIR" 2>/dev/null || true
    # 仅安装后端与 shared 生产依赖：前端已本地打包成静态资源，生产服务器绝不需要 React/Recharts/Radix/tsx/esbuild
    if (cd "`$STAGE_DIR" && sudo -u autoquant env PATH=/usr/local/node22/bin:"`$PATH" HOME=/tmp/aqhome npm ci --omit=dev --workspace=@aq/server --workspace=@aq/shared --no-audit --no-fund > /tmp/aq-npm.log 2>&1); then
        tail -n 2 /tmp/aq-npm.log
        NPM_INSTALLED=1
    else
        echo "    ✗ 依赖安装失败（运行中目录与 dist 未受影响）。npm 输出："
        tail -n 20 /tmp/aq-npm.log
        # **必须让部署失败**，不能带着缺包重启：写 stamp 的下一次会跳过安装。
        exit 1
    fi
else
    echo "==> 依赖未变化，跳过安装"
fi

# ---------------------------------------------------------------------------
# 原子备份并切换暂存内容到运行目录（失败可自动回滚）
# ---------------------------------------------------------------------------
mkdir -p "`$BACKUP_DIR"
: > "`$NEW_FILES_LIST"
ROLLBACK_ARMED=1

if [ "$replaceDistFlag" = "yes" ]; then
  if [ -d "`$REMOTE_DIR/packages/web/dist" ]; then
    mkdir -p "`$BACKUP_DIR/packages/web"
    mv -- "`$REMOTE_DIR/packages/web/dist" "`$BACKUP_DIR/packages/web/dist"
  fi
  mkdir -p "`$REMOTE_DIR/packages/web"
  mv -- "`$STAGE_DIR/packages/web/dist" "`$REMOTE_DIR/packages/web/dist"
  DIST_REPLACED=1
fi

if [ "$replaceServerDistFlag" = "yes" ]; then
  if [ -d "`$REMOTE_DIR/packages/server/dist" ]; then
    mkdir -p "`$BACKUP_DIR/packages/server"
    mv -- "`$REMOTE_DIR/packages/server/dist" "`$BACKUP_DIR/packages/server/dist"
  fi
  mkdir -p "`$REMOTE_DIR/packages/server"
  mv -- "`$STAGE_DIR/packages/server/dist" "`$REMOTE_DIR/packages/server/dist"
  SERVER_DIST_REPLACED=1
fi

if [ "`$NPM_INSTALLED" -eq 1 ]; then
  if [ -d "`$REMOTE_DIR/node_modules" ]; then
    mv -- "`$REMOTE_DIR/node_modules" "`$BACKUP_DIR/node_modules"
  fi
  mv -- "`$STAGE_DIR/node_modules" "`$REMOTE_DIR/node_modules"
  for ws in shared server web; do
    if [ -d "`$REMOTE_DIR/packages/`$ws/node_modules" ]; then
      mkdir -p "`$BACKUP_DIR/packages/`$ws"
      mv -- "`$REMOTE_DIR/packages/`$ws/node_modules" "`$BACKUP_DIR/packages/`$ws/node_modules"
    fi
    if [ -d "`$STAGE_DIR/packages/`$ws/node_modules" ]; then
      mkdir -p "`$REMOTE_DIR/packages/`$ws"
      mv -- "`$STAGE_DIR/packages/`$ws/node_modules" "`$REMOTE_DIR/packages/`$ws/node_modules"
    fi
  done
fi

if [ -n "$deletedB64" ]; then
  echo "$deletedB64" | base64 -d | while IFS= read -r f; do
    [ -z "`$f" ] && continue
    if [ -e "`$REMOTE_DIR/`$f" ] || [ -L "`$REMOTE_DIR/`$f" ]; then
      mkdir -p "`$(dirname "`$BACKUP_DIR/`$f")"
      mv -f -- "`$REMOTE_DIR/`$f" "`$BACKUP_DIR/`$f"
    fi
  done
fi

(cd "`$STAGE_DIR" && find . -mindepth 1 \( -type f -o -type l \) | sed 's|^\./||') | while IFS= read -r rel; do
  [ -z "`$rel" ] && continue
  case "`$rel" in
    .env|.env.local|.deploy-lock-hash) continue ;;
  esac
  if [ -e "`$REMOTE_DIR/`$rel" ] || [ -L "`$REMOTE_DIR/`$rel" ]; then
    mkdir -p "`$(dirname "`$BACKUP_DIR/`$rel")"
    cp -a -- "`$REMOTE_DIR/`$rel" "`$BACKUP_DIR/`$rel"
  else
    printf '%s\n' "`$rel" >> "`$NEW_FILES_LIST"
  fi
  mkdir -p "`$(dirname "`$REMOTE_DIR/`$rel")"
  mv -f -- "`$STAGE_DIR/`$rel" "`$REMOTE_DIR/`$rel"
done

if [ "`$NPM_INSTALLED" -eq 1 ]; then
  if [ -f "`$STAMP_FILE" ]; then
    cp -a -- "`$STAMP_FILE" "`$BACKUP_DIR/.deploy-lock-hash"
  else
    printf '%s\n' ".deploy-lock-hash" >> "`$NEW_FILES_LIST"
  fi
  echo "`$LOCK_HASH" > "`$STAMP_FILE"
fi

if [ "`$HAD_ENV" = "no" ]; then
  echo "  ⚠️  服务器上原本没有 .env —— 请确认环境配置！"
else
  echo "  .env 保持不变：`$(grep -E '^BINANCE_USE_TESTNET' .env || echo '未设置')"
fi

chown -R autoquant:autoquant "`$REMOTE_DIR" 2>/dev/null || true
chmod 600 .env 2>/dev/null || true

# ---------------------------------------------------------------------------
# magpie 网关 key 副本（团队模式的模型出口 + 联网搜索都要它）
# ---------------------------------------------------------------------------
# ## 为什么需要（实测踩到）
#
# ``caller-keys.json`` 权限同样是 ``-rw-------``（属主 UID 65532，容器内用户），
# 服务以 ``autoquant`` 身份跑，**读不到**它。
#
# 后果非常具体（实测日志）：
#
#     [error] AI 团队模式未启用：找不到 magpie 网关配置
#
# 也就是说：**AI 团队模式静默退回了单模型**，而界面上还写着"AI 团队"。
# 与 ``plugin-providers.json`` 是同一类问题 —— 上一轮我只修了那个档案文件、
# **漏了这个 key 文件**，于是同一个坑换个文件又踩一次。
#
# 团队模式的模型出口与联网搜索**都依赖这个 key**，所以它是硬依赖。
#
# ⚠️ 复制失败**不阻断部署**，但会在 ``MAGPIE_GATEWAY_KEY`` 缺席时
# 让团队模式明确报告"未启用"（而不是静默降级）。
MAGPIE_DIR=/root/.config/magpie
if [ ! -d "`$MAGPIE_DIR" ]; then
  MAGPIE_DIR=/var/lib/docker/volumes/magpie-config/_data/magpie
fi

MAGPIE_KEY_SRC=`$MAGPIE_DIR/caller-keys.json
MAGPIE_KEY_DST="`$REMOTE_DIR/data/magpie-caller-keys.json"
if [ -r "`$MAGPIE_KEY_SRC" ]; then
  mkdir -p "`$REMOTE_DIR/data"
  cp "`$MAGPIE_KEY_SRC" "`$MAGPIE_KEY_DST" 2>/dev/null && chown autoquant:autoquant "`$MAGPIE_KEY_DST" 2>/dev/null || true
  chmod 600 "`$MAGPIE_KEY_DST" 2>/dev/null || true
  echo "  magpie 网关 key 已同步"
else
  echo "  ⚠️  读不到 magpie 网关 key（`$MAGPIE_KEY_SRC）—— 团队模式将不可用"
fi

# ---------------------------------------------------------------------------
# magpie 版本号副本（契约自检用它回答"问题是从哪一版开始的"）
# ---------------------------------------------------------------------------
# ## 为什么需要（2026-10-18）
#
# magpie **自动更新、一天多版**。而 ``last-version`` 同样是 root 可读、autoquant 读不到
# ⇒ 契约自检日志里那一格一直是"未知"（实测确认）。
#
# 那一格的价值很具体：某天开始出问题时，翻日志能看到
#
#     问题是从 magpie v0.1.1285 → v0.1.1286 那次开始的
#
# 少了它，就只能靠"感觉最近好像变慢了"。
#
# ⚠️ 复制失败**不阻断部署**（读不到版本不是交易问题）。
MAGPIE_VER_SRC=`$MAGPIE_DIR/last-version
MAGPIE_VER_DST="`$REMOTE_DIR/data/magpie-last-version"
if [ -r "`$MAGPIE_VER_SRC" ]; then
  mkdir -p "`$REMOTE_DIR/data"
  cp "`$MAGPIE_VER_SRC" "`$MAGPIE_VER_DST" 2>/dev/null && chown autoquant:autoquant "`$MAGPIE_VER_DST" 2>/dev/null || true
  chmod 644 "`$MAGPIE_VER_DST" 2>/dev/null || true
  echo "  magpie 版本号已同步（`$(cat "`$MAGPIE_VER_DST" 2>/dev/null)）"
else
  echo "  提示：读不到 magpie 版本文件（`$MAGPIE_VER_SRC）—— 契约自检里那一格会是'未知'，不影响交易"
fi

# ---------------------------------------------------------------------------
# magpie 模型档案副本（供"自动发现"读免费/付费标注）
# ---------------------------------------------------------------------------
# ## 为什么要复制一份，而不是直接读原文件
#
# magpie 的 ``plugin-providers.json`` 权限是 ``-rw-------``（属主 UID 65532，
# 那是容器内的用户）。服务以 ``autoquant`` 身份运行，**读不到它**（实测确认）。
#
# 而这份文件是"哪些模型免费不限量、哪些要消耗积分"的**唯一来源** ——
# ``/v1/models`` 只给 context/reasoning，**没有 ``free`` 也没有 ``cost``**（实测）。
#
# 拿不到它的后果很具体：自动发现会把所有模型标成"未知免费状态"，
# 于是"体力活优先用免费模型"的策略**静默失效**（实测日志：
# 「模型目录已刷新：共 105 个（免费 0 个）」—— 而实际有 14+ 个免费模型）。
#
# ## 为什么用复制而不是改权限
#
# 改 magpie 的文件权限会影响容器内的 magpie 自身，且 magpie 每次写配置都可能重置它。
# **复制一份只读副本**对 magpie 零影响，且部署脚本每次都刷新它。
#
# ⚠️ 复制失败**不阻断部署** —— 那只是让免费标注退化（``free: 'unknown'``），
# 团队模式仍能用静态档案跑，只是少了"优先用免费模型"这一层优化。
MAGPIE_SRC=`$MAGPIE_DIR/plugin-providers.json
MAGPIE_DST="`$REMOTE_DIR/data/magpie-plugin-providers.json"
if [ -r "`$MAGPIE_SRC" ]; then
  mkdir -p "`$REMOTE_DIR/data"
  cp "`$MAGPIE_SRC" "`$MAGPIE_DST" 2>/dev/null && chown autoquant:autoquant "`$MAGPIE_DST" 2>/dev/null || true
  chmod 640 "`$MAGPIE_DST" 2>/dev/null || true
  echo "  magpie 模型档案已同步：`$(wc -c < "`$MAGPIE_DST" 2>/dev/null || echo 0) 字节"
else
  echo "  ⚠️  读不到 magpie 档案（`$MAGPIE_SRC）—— 免费/付费标注将退化为"未知""
fi
"@

$remote += @"

echo "==> 重启服务"
# ── 日志落盘（drop-in）──────────────────────────────────────────────────────
#
# ⚠️ **这一条是 2026-09-22 加的，而它修的是一个让我误判了两次的问题。**
#
# 在那之前服务没配 ``StandardOutput``，于是输出全交给 journald —— 而 journald
# 有容量与限流（本机 journal 已占 964M 并在滚动丢旧记录）。排查时我 grep 的
# ``data/server.log`` 其实是某次手工 tee 留下的**残留文件**，最后一行停在
# 1.5 天前 —— 于是「某机制 0 次」这种判断**全是假信号**。
#
# 用 **drop-in** 而不是改主单元文件：不猜原文件是谁写的，升级也不丢。
#
# 幂等：内容一样就不重写（避免每次部署都 daemon-reload）。
LOGFILE="`$REMOTE_DIR/data/server.log"
LOGUNIT=/etc/systemd/system/autoquant.service.d/logging.conf
if ! grep -qF "append:`$LOGFILE" "`$LOGUNIT" 2>/dev/null; then
    mkdir -p /etc/systemd/system/autoquant.service.d
    cat > "`$LOGUNIT" <<LOGCONF
[Service]
# 日志追加到固定文件，兼容巡检脚本读取，并配合 /etc/logrotate.d/autoquant 做轮转截断。
StandardOutput=append:`$LOGFILE
StandardError=append:`$LOGFILE
LOGCONF
    systemctl daemon-reload
    echo "    已配置日志落盘（drop-in）"
fi

LOGROTATE_CONF=/etc/logrotate.d/autoquant
if [ ! -f "`$LOGROTATE_CONF" ] || ! grep -q "copytruncate" "`$LOGROTATE_CONF" 2>/dev/null || ! grep -qF "`$LOGFILE" "`$LOGROTATE_CONF" 2>/dev/null; then
    cat > "`$LOGROTATE_CONF" <<LOGROTATE
`$LOGFILE {
    daily
    maxsize 20M
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
    su autoquant autoquant
}
LOGROTATE
    chmod 644 "`$LOGROTATE_CONF" 2>/dev/null || true
    echo "    已配置日志轮转（logrotate: daily / maxsize 20M / rotate 7 / copytruncate）"
fi

#
# ⚠️ **给"跑完在途那一轮"留够时间**（用户要求的"两全其美"）。
#
# ## 问题
#
# 用户的原话：
#
# > 「你改代码的时候（提交更新部署代码到服务器后，服务器会重启对吧，
# >  这时候运行中的机器人会被停止-启动……**这个你得自己看着修**……
# >  应该是**两全其美**」
#
# 实测证据（生产日志）：
#
# ````
#   01:08:33  停止时上一轮决策未在时限内结束，可能留下未挂保护单的仓位
#   01:08:41  机器人已启动（实盘）      ← 部署在 01:08 打断了一轮决策
# ````
#
# 一轮跑到"入场已成交、保护单还没挂"时被掐掉 → 循环也停了 →
# **没有任何人会去补那张保护单**，直到下次启动对账。中间就是**裸奔窗口**。
#
# ## 修法（两侧都要改，缺一不可）
#
# | 侧 | 改动 |
# |---|---|
# | 应用 | ``stop(persist=false)`` **不掐断**在途轮次，最多等 ``SHUTDOWN_DRAIN_TIMEOUT_MS``（3 分钟）|
# | systemd | ``TimeoutStopSec`` 从默认 **90 秒** 提到 **210 秒** |
#
# ⚠️ **只改应用是没用的**：systemd 在 90 秒就 SIGKILL，
# 那 3 分钟的等待**永远等不到**（实测 ``TimeoutStopUSec=1min 30s``）。
#
# 210 秒 = 应用的 3 分钟 + 30 秒余量（留给进程收尾）。
#
# 为什么可以这么长：部署时**没人在等**（不像操作员点停止）。
# 而"操作员点停止"那条路径仍然是 60 秒 + 立刻掐断 —— 快的那条没变。
TIMEOUTUNIT=/etc/systemd/system/autoquant.service.d/timeout.conf
if ! grep -q "TimeoutStopSec=210" "`$TIMEOUTUNIT" 2>/dev/null; then
    mkdir -p /etc/systemd/system/autoquant.service.d
    cat > "`$TIMEOUTUNIT" <<'TIMECONF'
[Service]
# 见 deploy.ps1 的说明：让部署重启时"跑完在途那一轮"，
# 避免掐断在"入场已成交、保护单未挂"的窗口里（裸奔仓位）。
# 应用侧上限是 3 分钟，这里给 210 秒（3 分钟 + 30 秒收尾余量）。
TimeoutStopSec=210
TIMECONF
    systemctl daemon-reload
    echo "    已配置停机超时 210 秒（drop-in）"
fi

#
# ⚠️ **强制 Node 用 IPv4 —— 这台服务器的 IPv6 没有路由。**
#
# 2026-10-07 实测事故：机器人连续多轮 ``Cannot reach opencode: fetch failed``，
# 而同一台机器上 ``curl https://opencode.ai/...`` 一直是 200。
#
# 根因：``opencode.ai`` 的 DNS **同时**返回 A（172.65.90.20）与 AAAA
# （2606:4700:78::…），而这台机器 ``curl -6`` 是 **ENETUNREACH**（IPv6 不通）。
# ``curl`` 有 Happy Eyeballs 会自动回退 IPv4，**Node 的 fetch 不会可靠回退** ——
# 于是它优先试 IPv6、失败就报 ``fetch failed``，表现为**间歇性**失败
# （IPv6 路由时通时断），并且"测着正常、跑着不正常"。
#
# 用 **drop-in** 固化这一条：主单元文件不该被部署脚本覆盖，而重装/重建
# 服务器时这条配置必须跟着回来 —— 之前它只存在于手改的 systemd 里，
# 离开这台机器就丢了（我第一版还把它写成了
# ``Environment=NODE_OPTIONS=NODE_OPTIONS=...``，值多了一层前缀 → 选项被忽略、
# 事故照旧。**所以这里连值一起断言。**）
#
# 幂等：内容一致就不重写。
NETUNIT=/etc/systemd/system/autoquant.service.d/network.conf
if ! grep -q 'dns-result-order=ipv4first' "`$NETUNIT" 2>/dev/null; then
    mkdir -p /etc/systemd/system/autoquant.service.d
    cat > "`$NETUNIT" <<'NETCONF'
[Service]
# IPv6 在这台机器上不可达（ENETUNREACH），而 DNS 同时给 A/AAAA。
# Node 不做 Happy Eyeballs 回退，所以必须显式优先 IPv4。
Environment="NODE_OPTIONS=--dns-result-order=ipv4first"
NETCONF
    systemctl daemon-reload
    echo "    已配置 IPv4 优先（drop-in）"
fi

# ── 生产运行器切换（去 tsx / esbuild，直接以 node 跑预编译单文件 JS）──────
RUNTIMEUNIT=/etc/systemd/system/autoquant.service.d/runtime.conf
if [ -f "`$REMOTE_DIR/packages/server/dist/index.mjs" ]; then
    EXPECTED_EXEC="/usr/local/node22/bin/node `$REMOTE_DIR/packages/server/dist/index.mjs"
    if ! grep -qF "ExecStart=`$EXPECTED_EXEC" "`$RUNTIMEUNIT" 2>/dev/null; then
        mkdir -p /etc/systemd/system/autoquant.service.d
        cat > "`$RUNTIMEUNIT" <<RTCONF
[Service]
# 生产直接运行预编译单文件 ESM，彻底消除 tsx 壳进程与 esbuild 常驻守护进程
ExecStart=
ExecStart=`$EXPECTED_EXEC
RTCONF
        systemctl daemon-reload
        echo "    已切换生产运行器为预编译单进程 Node（去 tsx/esbuild）"
    fi
fi

# 顺手清理运行目录根下历史残留的 _deploy*.tar.gz 临时包，防止磁盘堆积
rm -f "`$REMOTE_DIR"/_deploy*.tar.gz 2>/dev/null || true

SERVICE_RESTARTED=1
systemctl restart autoquant

# 值写错了等于没写 —— 重启后核对新进程实际拿到的环境变量（等待 MainPID 就绪并用八进制 NUL 分隔防转义丢字符）。
if [ -f "`$NETUNIT" ]; then
    MAINPID=""
    for _w in 1 2 3 4 5; do
        MAINPID=`$(systemctl show autoquant -p MainPID --value 2>/dev/null || true)
        if [ -n "`$MAINPID" ] && [ "`$MAINPID" != "0" ] && [ -r "/proc/`$MAINPID/environ" ]; then
            break
        fi
        sleep 0.3
    done
    ACTUAL=`$(tr '\000' '\n' < "/proc/`$MAINPID/environ" 2>/dev/null | grep '^NODE_OPTIONS=' || true)
    if [ "`$ACTUAL" != "NODE_OPTIONS=--dns-result-order=ipv4first" ]; then
        echo "    ⚠️ NODE_OPTIONS 实际值不对：'`$ACTUAL'（期望 NODE_OPTIONS=--dns-result-order=ipv4first）"
    fi
fi

# 服务绑定在 Docker 网桥网关（供反向代理容器访问），公网无法直接路由到它。
parse_env_val() {
    key="`$1"
    if [ ! -f .env ]; then
        return 0
    fi
    grep -E "^[[:space:]]*`${key}=" .env 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r' | sed -E 's/[[:space:]]+#.*`$//; s/^[[:space:]]*//; s/[[:space:]]*`$//; s/^"(.*)"`$/\1/; s/^'\''(.*)'\''`$/\1/'
}
BIND=`$(parse_env_val HOST)
BIND=`${BIND:-172.17.0.1}
PORT=`$(parse_env_val PORT)
PORT=`${PORT:-27137}
HEALTH_HOST="`$BIND"
if [ "`$HEALTH_HOST" = "0.0.0.0" ] || [ "`$HEALTH_HOST" = "::" ]; then
    HEALTH_HOST="127.0.0.1"
fi

# 智能健康轮询（最快 2 秒放行，最多等 25 秒）；禁止用 || true 吞掉 503 或超时
HEALTH=""
for _i in `$(seq 1 25); do
    if HEALTH=`$(curl -sf --max-time 3 "http://`$HEALTH_HOST:`$PORT/api/health" 2>/dev/null); then
        if [ -n "`$HEALTH" ]; then
            break
        fi
    fi
    HEALTH=""
    sleep 1
done

if [ -z "`$HEALTH" ]; then
    echo "    ✗ 健康检查失败（25 秒内未返回 HTTP 200，可能为 503 或超时）"
    if ! HEALTH_DIAG=`$(curl -sS --max-time 3 -w "\nHTTP_STATUS=%{http_code}" "http://`$HEALTH_HOST:`$PORT/api/health" 2>&1); then
        echo "    诊断输出: `$HEALTH_DIAG"
    else
        echo "    诊断响应: `$HEALTH_DIAG"
    fi
    exit 1
fi

echo -n "    服务状态: "; systemctl is-active autoquant
echo -n "    日志文件: "; ls -la "`$LOGFILE" 2>/dev/null | awk '{print `$5" 字节  最后写入 "`$6" "`$7" "`$8}'
echo -n "    监听地址: `$BIND:`$PORT"
echo ""
echo "    健康检查: `$HEALTH"
"@

if ($PublicUrl) {
    $remote += @"

echo -n "    公网访问: "; curl -s -o /dev/null -w "HTTP %{http_code}" --max-time 10 "$PublicUrl" || echo "（不可达）"
echo ""
"@
}

$remote += @"

DEPLOY_SUCCEEDED=1
"@

Write-Host "==> 远端执行" -ForegroundColor Cyan
$output = ssh -o BatchMode=yes $Server $remote 2>&1
$output | ForEach-Object { "    $_" }

#
# ══════════════════════════════════════════════════════════════════════════════
#  ⚠️⚠️ **必须检查远端退出码**（2026-10-15 实测抓到的真事故）
# ══════════════════════════════════════════════════════════════════════════════
#
# ## 事故：一连几次"部署成功"，而服务【一次都没重启】
#
# 实测症状：
# ```
#   deploy.ps1 打印「==> 完成」，build-info.json 也已经是新的 commitShort
#   而 systemctl 的 ExecMainStartTimestamp 停在【两小时前】
#   ⇒ 代码文件更新了，但进程还在跑旧代码
# ```
# 手工回放定位到远端脚本在**重启之前**就失败了（那次的报错是
# `tail: option used in invalid context -- 2`）。而本脚本**从不看 ssh 的退出码**，
# 于是：失败 → 照样打印「完成」→ 我以为部署成功。
#
# ## 为什么"回读 build-info.json"没兜住它
#
# 那个校验问的是「线上代码是哪一版」，而本次事故的失败点在**重启之前** ——
# `build-info.json` 那时**已经写好了**。所以：
# ```
#   版本号正确 ✅  服务在跑旧代码 ❌   ← 两个信号都"正常"，而系统是坏的
# ```
#
# ## ⚠️ 这条纪律本文件早就写过，只是没落在代码上
#
# 上面 :327 的注释原文：
# > 「……实测直接把部署打断：`tail: option used in invalid context -- 2`，
# >  **而本地不检查 ssh 退出码、照样打印「完成」**。」
#
# 也就是说：**当时只修了那一行管道，没有修"不看退出码"这个根因** ——
# 于是同一个事故换了个失败点又发生一次。这次把它落在代码上。
#
# ## 失败的判据取"非零即失败"
#
# 远端脚本在每一处致命错误上都 `exit 1`（见它的 `npm ci` 分支），
# 所以非零就是失败。**不使用 `$ErrorActionPreference` 去捕获**：ssh 的非零退出
# 在 PowerShell 里不是异常，只会写进 `$LASTEXITCODE`。
#
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "==> ✗ 部署失败（远端退出码 $LASTEXITCODE）" -ForegroundColor Red
    Write-Host "    上面最后几行是远端的报错。**服务很可能没有重启，仍在跑旧代码**：" -ForegroundColor Yellow
    Write-Host "      ssh <SSH 别名> 'systemctl show autoquant -p ExecMainStartTimestamp'" -ForegroundColor Yellow
    Write-Host "    修掉远端那一步再重跑；不要只看 build-info.json —— 它在重启【之前】就写好了。" -ForegroundColor Yellow
    exit $LASTEXITCODE
}

Write-Host "==> 完成" -ForegroundColor Green
