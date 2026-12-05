$ErrorActionPreference = "Stop"
$startupDir = [Environment]::GetFolderPath("Startup")
$launcherPath = Join-Path $startupDir "GeminiLocalCoderMcp.vbs"

if (Test-Path $launcherPath) {
    Remove-Item $launcherPath -Force
    Write-Host "Removed Windows Startup launcher: $launcherPath" -ForegroundColor Green
} else {
    Write-Host "No Startup launcher found at: $launcherPath" -ForegroundColor Yellow
}
