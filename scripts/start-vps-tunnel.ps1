param(
    [string]$ConfigPath = "$PSScriptRoot\..\config.json",
    [switch]$SingleRun
)

$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
Set-Location $projectDir

if (-not (Test-Path "$projectDir\dist\index.js")) {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$resolvedCfg = (Resolve-Path $ConfigPath).Path
$cfg = Get-Content $resolvedCfg -Raw | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 3847 }
$sshHost = if ($cfg.tunnel -and $cfg.tunnel.sshHost) { $cfg.tunnel.sshHost } else { "my-vps" }
$remoteCf = if ($cfg.tunnel -and $cfg.tunnel.remoteCloudflaredPath) { $cfg.tunnel.remoteCloudflaredPath } else { '$HOME/bin/cloudflared' }
$publicBase = if ($cfg.publicBaseUrl) { [string]$cfg.publicBaseUrl } else { "" }

$secretsPath = Join-Path (Split-Path -Parent $resolvedCfg) ".secrets.json"
$secrets = if (Test-Path $secretsPath) { Get-Content $secretsPath -Raw | ConvertFrom-Json } else { $null }
$namedToken = if ($secrets -and $secrets.cloudflareTunnelToken) { [string]$secrets.cloudflareTunnelToken } else { "" }

# Start local MCP server if not already healthy on 127.0.0.1:$port
$serverProc = $null
$alreadyHealthy = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:${port}/health" -TimeoutSec 2
    if ($h.ok -eq $true) { $alreadyHealthy = $true }
} catch {}

if (-not $alreadyHealthy) {
    $env:MCP_CONFIG_PATH = $resolvedCfg
    $serverProc = Start-Process -FilePath "node.exe" `
        -ArgumentList "`"$projectDir\dist\index.js`"" `
        -WorkingDirectory $projectDir `
        -NoNewWindow -PassThru

    Start-Sleep -Seconds 2
    if ($serverProc.HasExited) {
        Write-Host "Local MCP server exited unexpectedly ($($serverProc.ExitCode))." -ForegroundColor Red
        exit 1
    }
}

Write-Host ""
if ($namedToken) {
    Write-Host "Starting PERMANENT Cloudflare Named Tunnel via $sshHost (port 443 on VPS untouched)..." -ForegroundColor Green
    if ($publicBase) {
        Write-Host "  Permanent MCP URL (path-token): ${publicBase}/mcp/$($secrets.pathToken)" -ForegroundColor Cyan
        Write-Host "  Permanent MCP URL (OAuth):      ${publicBase}/mcp" -ForegroundColor White
    }
} else {
    Write-Host "Opening temporary Cloudflare Quick Tunnel via $sshHost (port 443 on VPS untouched)..." -ForegroundColor Cyan
}
if ($secrets) {
    Write-Host "  OAuth Approval PIN: $($secrets.approvalPin)" -ForegroundColor Yellow
    Write-Host "  Fallback pathToken: $($secrets.pathToken)" -ForegroundColor White
}
Write-Host "Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

try {
    while ($true) {
        if ($namedToken) {
            # Pass TUNNEL_TOKEN over stdin so it never appears in remote process args or shell history.
            $remoteCmd = "IFS= read -r TUNNEL_TOKEN; export TUNNEL_TOKEN; exec $remoteCf tunnel --no-autoupdate run"
            $namedToken | & ssh.exe -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R "${port}:127.0.0.1:${port}" $sshHost $remoteCmd
        } else {
            & ssh.exe -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R "${port}:127.0.0.1:${port}" $sshHost "$remoteCf tunnel --no-autoupdate --url http://127.0.0.1:${port}"
        }

        if ($SingleRun -or (-not $namedToken)) {
            break
        }
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] Tunnel disconnected; reconnecting in 5s..." -ForegroundColor Yellow
        Start-Sleep -Seconds 5
    }
} finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
