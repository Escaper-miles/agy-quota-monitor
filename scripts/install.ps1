$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$targetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\quota-monitor"

Write-Host "Installing Quota Monitor to: $targetDir" -ForegroundColor Cyan

New-Item -ItemType Directory -Path `
  "$targetDir\assets", `
  "$targetDir\skills\quota-monitor", `
  "$targetDir\sidecars\quota-panel\public" -Force | Out-Null

Copy-Item "$repoRoot\plugin.json" "$targetDir\plugin.json" -Force
Copy-Item "$repoRoot\README.md" "$targetDir\README.md" -Force
Copy-Item "$repoRoot\assets\logo.svg" "$targetDir\assets\logo.svg" -Force
Copy-Item "$repoRoot\skills\quota-monitor\SKILL.md" "$targetDir\skills\quota-monitor\SKILL.md" -Force
Copy-Item "$repoRoot\sidecars\quota-panel\server.mjs" "$targetDir\sidecars\quota-panel\server.mjs" -Force
Copy-Item "$repoRoot\sidecars\quota-panel\desktop-widget.ps1" "$targetDir\sidecars\quota-panel\desktop-widget.ps1" -Force
Copy-Item "$repoRoot\sidecars\quota-panel\public\*" "$targetDir\sidecars\quota-panel\public\" -Force

# Resolve system node.exe to avoid Windows non-ASCII username issues with Electron's node shim
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$sidecarJsonPath = Join-Path $repoRoot "sidecars\quota-panel\sidecar.json"
$sidecarObj = Get-Content $sidecarJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($nodeCmd -and $nodeCmd.Source) {
  $sidecarObj.command = $nodeCmd.Source
  Write-Host "Configured native Node.js runtime: $($nodeCmd.Source)" -ForegroundColor Green
}
$targetSidecarJson = Join-Path $targetDir "sidecars\quota-panel\sidecar.json"
$jsonOut = $sidecarObj | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($targetSidecarJson, $jsonOut + "`n", [System.Text.UTF8Encoding]::new($false))

Write-Host ""
Write-Host "Installed successfully!" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Restart Antigravity (or toggle Quota Monitor off/on in Plugins -> Installed)."
Write-Host "  2. Open '额度监控' from the right-hand Auxiliary Pane '+' menu."
Write-Host "  3. The draggable desktop widget will auto-launch alongside Antigravity."
