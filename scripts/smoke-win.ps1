#requires -Version 5.1
param(
  [string]$BinDir = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not $BinDir) { $BinDir = Join-Path $Root "dist\win-x64" }

$Daemon = Join-Path $BinDir "palka-daemon.exe"
$Tray   = Join-Path $BinDir "Palka.exe"
if (-not (Test-Path $Daemon)) { throw "Missing $Daemon" }
if (-not (Test-Path $Tray))   { throw "Missing $Tray" }

$Ver = (& $Daemon --version).Trim()
if ($LASTEXITCODE -ne 0 -or -not $Ver) { throw "palka-daemon.exe --version failed" }
Write-Host "palka-daemon.exe version: $Ver"

$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("palka-smoke-" + [guid]::NewGuid().ToString("N"))
$HomeDir  = Join-Path $TempRoot "home"
$SiteDir  = Join-Path $TempRoot "site"
New-Item -ItemType Directory -Force -Path $HomeDir, $SiteDir | Out-Null
Set-Content -Path (Join-Path $SiteDir "index.html") -Value "<h1>Windows CI Smoke</h1>" -Encoding UTF8
Set-Content -Path (Join-Path $SiteDir ".env") -Value "API_KEY=secret12345" -Encoding UTF8

$Port = 18777
$GwPort = 18778
$SharePort = 18779

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Daemon
$psi.Arguments = "daemon run"
$psi.WorkingDirectory = $HomeDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.Environment["PALKA_PORT"] = "$Port"
$psi.Environment["PALKA_GATEWAY_PORT"] = "$GwPort"
$psi.Environment["PALKA_SHARE_PORT"] = "$SharePort"
$psi.Environment["PALKA_HOME"] = $HomeDir
$psi.Environment["PALKA_APP_HOME"] = $HomeDir

$proc = [System.Diagnostics.Process]::Start($psi)
try {
  $up = $false
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
      if ($h.ok -and $h.platform -eq "win32") { $up = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 250
  }
  if (-not $up) { throw "Daemon failed to become healthy on port $Port" }

  $headers = @{ "Origin" = "http://localhost:$Port" }
  $added = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/apps" -Headers $headers -ContentType "application/json" -Body (@{ path = $SiteDir; name = "CI Smoke" } | ConvertTo-Json)
  $started = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/apps/$($added.id)/start" -Headers $headers -ContentType "application/json" -Body "{}"
  if ($started.status -ne "running") { throw "Expected status running, got $($started.status)" }

  $page = (Invoke-WebRequest -Uri "http://127.0.0.1:$($added.port)/" -UseBasicParsing).Content
  if ($page -notmatch "Windows CI Smoke") { throw "Static page content mismatch" }

  # Verify .env returns 404
  $envStatus = 0
  try {
    [void](Invoke-WebRequest -Uri "http://127.0.0.1:$($added.port)/.env" -UseBasicParsing)
  } catch {
    $envStatus = [int]$_.Exception.Response.StatusCode
  }
  if ($envStatus -ne 404) { throw "Expected 404 for .env, got $envStatus" }

  # Verify /api/env Windows Registry PATH detection works on Windows
  $envInfo = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/env"
  if ($envInfo.delimiter -ne ";") { throw "Expected Windows PATH delimiter ';', got $($envInfo.delimiter)" }

  Write-Host "✓ Live Windows smoke test passed!" -ForegroundColor Green
} finally {
  if ($proc -and -not $proc.HasExited) {
    $proc.Kill()
    $proc.WaitForExit(3000) | Out-Null
  }
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $TempRoot
}
