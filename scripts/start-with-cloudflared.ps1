param(
    [string]$ConfigPath = "$PSScriptRoot\..\config.json"
)

$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
Set-Location $projectDir

$cf = Get-Command cloudflared -ErrorAction SilentlyContinue
if (-not $cf) {
    Write-Host "cloudflared is not installed. Install it once with:" -ForegroundColor Yellow
    Write-Host "  winget install --id Cloudflare.cloudflared" -ForegroundColor White
    exit 1
}

if (-not (Test-Path "$projectDir\dist\index.js")) {
    Write-Host "Building TypeScript project..." -ForegroundColor Cyan
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$resolvedCfg = (Resolve-Path $ConfigPath).Path
$cfg = Get-Content $resolvedCfg -Raw | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 3847 }
$hostAddr = if ($cfg.host) { $cfg.host } else { "127.0.0.1" }

$env:MCP_CONFIG_PATH = $resolvedCfg

Write-Host "Starting local MCP server on http://${hostAddr}:${port} ..." -ForegroundColor Cyan
$serverProc = Start-Process -FilePath "node.exe" `
    -ArgumentList "`"$projectDir\dist\index.js`"" `
    -WorkingDirectory $projectDir `
    -NoNewWindow -PassThru

Start-Sleep -Seconds 2
if ($serverProc.HasExited) {
    Write-Host "MCP server failed to start (exit code $($serverProc.ExitCode))." -ForegroundColor Red
    exit 1
}

$secretsPath = Join-Path (Split-Path -Parent $resolvedCfg) ".secrets.json"
$secrets = if (Test-Path $secretsPath) { Get-Content $secretsPath -Raw | ConvertFrom-Json } else { $null }

Write-Host ""
Write-Host "Starting Cloudflare Quick Tunnel..." -ForegroundColor Cyan
Write-Host "When cloudflared prints https://<random>.trycloudflare.com :" -ForegroundColor Green
Write-Host "  - OAuth connector URL:   https://<random>.trycloudflare.com/mcp" -ForegroundColor White
if ($secrets) {
    Write-Host "  - Approval PIN (OAuth):  $($secrets.approvalPin)" -ForegroundColor Yellow
    Write-Host "  - No-Auth fallback URL:  https://<random>.trycloudflare.com/mcp/$($secrets.pathToken)" -ForegroundColor White
}
Write-Host "Press Ctrl+C to stop both tunnel and MCP server." -ForegroundColor DarkGray
Write-Host ""

try {
    & cloudflared tunnel --url "http://${hostAddr}:${port}"
} finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
    }
}
