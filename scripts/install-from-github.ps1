#requires -Version 5.1
<#
.SYNOPSIS
  One-line terminal installer for Palka on Windows 10/11 (no Bun, .NET SDK, or admin needed).
.EXAMPLE
  $env:PALKA_GH_REPO = "owner/palka-windows"; irm https://raw.githubusercontent.com/owner/palka-windows/main/scripts/install-from-github.ps1 | iex
#>
param(
  [string]$Repo = $env:PALKA_GH_REPO,
  [string]$Tag = "latest",
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\Palka"),
  [switch]$NoAutostart,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
if (-not $Repo) {
  throw "Set `$env:PALKA_GH_REPO = 'owner/repo' (or pass -Repo 'owner/repo') before running this installer."
}

$ApiUrl = if ($Tag -eq "latest") {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  "https://api.github.com/repos/$Repo/releases/tags/$Tag"
}

Write-Host "Fetching Palka release metadata from GitHub ($Repo)..." -ForegroundColor Cyan
$Headers = @{ "User-Agent" = "Palka-Windows-Installer"; "Accept" = "application/vnd.github+json" }
$Release = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers

$ZipAsset = $Release.assets | Where-Object { $_.name -eq "Palka-windows-x64.zip" } | Select-Object -First 1
if (-not $ZipAsset) {
  throw "Release '$($Release.tag_name)' does not contain Palka-windows-x64.zip."
}
$ShaAsset = $Release.assets | Where-Object { $_.name -eq "Palka-windows-x64.zip.sha256" } | Select-Object -First 1

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("palka-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

try {
  $ZipPath = Join-Path $Tmp "Palka-windows-x64.zip"
  Write-Host "Downloading $($ZipAsset.name) ($($Release.tag_name))..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $ZipAsset.browser_download_url -OutFile $ZipPath -UseBasicParsing

  if ($ShaAsset) {
    $ShaFile = Join-Path $Tmp "Palka-windows-x64.zip.sha256"
    Invoke-WebRequest -Uri $ShaAsset.browser_download_url -OutFile $ShaFile -UseBasicParsing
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
