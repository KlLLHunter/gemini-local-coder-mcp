$ErrorActionPreference = "Stop"
$projectDir = Split-Path -Parent $PSScriptRoot
$startupDir = [Environment]::GetFolderPath("Startup")
$launcherPath = Join-Path $startupDir "GeminiLocalCoderMcp.vbs"
$psScript = Join-Path $projectDir "scripts\start-vps-tunnel.ps1"

$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$psScript""", 0, False
"@

Set-Content -Path $launcherPath -Value $vbsContent -Encoding ASCII
Write-Host "Installed Windows Startup launcher: $launcherPath" -ForegroundColor Green
Write-Host "It will launch start-vps-tunnel.ps1 hidden automatically at Windows logon." -ForegroundColor Cyan
