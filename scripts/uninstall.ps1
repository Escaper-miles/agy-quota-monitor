$ErrorActionPreference = "Stop"

$targetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\quota-monitor"
if (Test-Path $targetDir) {
  Remove-Item -Path $targetDir -Recurse -Force
  Write-Host "Removed $targetDir" -ForegroundColor Yellow
  Write-Host "Restart Antigravity to finish cleanup."
} else {
  Write-Host "Quota Monitor is not installed at $targetDir."
}
