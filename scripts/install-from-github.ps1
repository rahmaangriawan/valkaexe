#requires -Version 5.1
<#
.SYNOPSIS
  One-line terminal installer for Palka on Windows 10/11 (no Bun, .NET SDK, or admin needed).
.EXAMPLE
  irm https://github.com/owner/palka-windows/releases/latest/download/get.ps1 | iex
.EXAMPLE
  $env:PALKA_GH_REPO = "owner/palka-windows"; irm https://raw.githubusercontent.com/owner/palka-windows/main/scripts/install-from-github.ps1 | iex
#>
param(
  [string]$Repo = $env:PALKA_GH_REPO,
  [string]$Tag = $(if ($env:PALKA_GH_TAG) { $env:PALKA_GH_TAG } else { "latest" }),
  [string]$InstallDir = $(if ($env:PALKA_INSTALL_DIR) { $env:PALKA_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\Palka" }),
  [switch]$NoAutostart,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$DefaultRepo = "__PALKA_GH_REPO__"
if (-not $Repo -and ($DefaultRepo -match '^[^/\s]+/[^/\s]+$')) {
  $Repo = $DefaultRepo
}
if (-not $Repo) {
  throw "Repository slug is not configured. Use the release get.ps1 URL, or set `$env:PALKA_GH_REPO = 'owner/repo' before running."
}

if (-not $NoAutostart -and ($env:PALKA_NO_AUTOSTART -match '^(1|true|yes)$')) {
  $NoAutostart = $true
}
if (-not $NoLaunch -and ($env:PALKA_NO_LAUNCH -match '^(1|true|yes)$')) {
  $NoLaunch = $true
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$BaseUrl = if ($Tag -eq "latest") {
  "https://github.com/$Repo/releases/latest/download"
} else {
  "https://github.com/$Repo/releases/download/$Tag"
}

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("palka-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

try {
  $ZipUrl = "$BaseUrl/Palka-windows-x64.zip"
  $ShaUrl = "$BaseUrl/Palka-windows-x64.zip.sha256"
  $ZipPath = Join-Path $Tmp "Palka-windows-x64.zip"
  $ShaFile = Join-Path $Tmp "Palka-windows-x64.zip.sha256"

  Write-Host "Downloading Palka-windows-x64.zip ($Repo, $Tag)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing

  $HasSha = $true
  try {
    Invoke-WebRequest -Uri $ShaUrl -OutFile $ShaFile -UseBasicParsing
  } catch {
    $HasSha = $false
  }

  if ($HasSha -and (Test-Path $ShaFile)) {
    $Expected = ((Get-Content $ShaFile -Raw).Trim() -split "\s+")[0].ToLower()
    $Actual = (Get-FileHash -Algorithm SHA256 $ZipPath).Hash.ToLower()
    if ($Expected -and $Actual -ne $Expected) {
      throw "SHA-256 verification failed! Expected $Expected, got $Actual"
    }
    Write-Host "SHA-256 verified." -ForegroundColor Green
  }

  $UnpackDir = Join-Path $Tmp "unpacked"
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $UnpackDir -Force

  $InstallScript = Join-Path $UnpackDir "install.ps1"
  if (-not (Test-Path $InstallScript)) {
    throw "Archive is missing install.ps1"
  }

  $params = @{ SourceDir = $UnpackDir; InstallDir = $InstallDir }
  if ($NoAutostart) { $params["NoAutostart"] = $true }
  if ($NoLaunch) { $params["NoLaunch"] = $true }
  & $InstallScript @params
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $Tmp
}
