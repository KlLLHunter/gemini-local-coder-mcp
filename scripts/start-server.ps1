param(
    [string]$ConfigPath = "$PSScriptRoot\..\config.json",
    [string]$PublicBaseUrl = ""
)

$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
Set-Location $projectDir

if (-not (Test-Path "$projectDir\dist\index.js")) {
    Write-Host "Building TypeScript project..." -ForegroundColor Cyan
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$env:MCP_CONFIG_PATH = (Resolve-Path $ConfigPath).Path
if ($PublicBaseUrl) {
    $env:MCP_PUBLIC_BASE_URL = $PublicBaseUrl
}

& node.exe "$projectDir\dist\index.js"
