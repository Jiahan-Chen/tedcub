param(
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

$ShellDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = (Resolve-Path (Join-Path $ShellDir "..\..")).Path
$DistWinDir = Join-Path $RootDir "dist\windows"
$StageDir = Join-Path $RootDir "dist\windows-portable"

$PkgJson = Get-Content (Join-Path $RootDir "package.json") -Raw | ConvertFrom-Json
$ServerPkg = Get-Content (Join-Path $RootDir "packages\server\package.json") -Raw | ConvertFrom-Json
$AppVersion = if ($PkgJson.version) { [string]$PkgJson.version } else { "0.1.36" }
$AppBuild = if ($PkgJson.tedcubBuild) { [string]$PkgJson.tedcubBuild } else { "044" }

Write-Host "[tedcub-win-zip] Packaging Tedcub v$AppVersion ($AppBuild) portable Windows x64 archive..."

# 1. Build native shell + web UI + precompiled server bundle
if (-not $SkipBuild) {
  & (Join-Path $ShellDir "build-app.ps1")
  if ($LASTEXITCODE -ne 0) { throw "build-app.ps1 failed" }
}

$RequiredFiles = @(
  (Join-Path $DistWinDir "Tedcub.exe"),
  (Join-Path $DistWinDir "Microsoft.Web.WebView2.Core.dll"),
  (Join-Path $DistWinDir "Microsoft.Web.WebView2.WinForms.dll"),
  (Join-Path $DistWinDir "WebView2Loader.dll"),
  (Join-Path $RootDir "packages\server\dist\server.mjs"),
  (Join-Path $RootDir "packages\web-chat\dist\index.html")
)
foreach ($f in $RequiredFiles) {
  if (-not (Test-Path $f)) {
    throw "Missing required build artifact: $f"
  }
}

# 2. Prepare clean portable staging directory (Tedcub.exe directly at top level!)
if (Test-Path $StageDir) {
  Remove-Item $StageDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

# Top-level executable & WebView2 runtime DLLs (zero nesting!)
Copy-Item (Join-Path $DistWinDir "Tedcub.exe") $StageDir -Force
Copy-Item (Join-Path $DistWinDir "Microsoft.Web.WebView2.Core.dll") $StageDir -Force
Copy-Item (Join-Path $DistWinDir "Microsoft.Web.WebView2.WinForms.dll") $StageDir -Force
Copy-Item (Join-Path $DistWinDir "WebView2Loader.dll") $StageDir -Force

# Top-level fallback web launcher
$BatContent = @"
@echo off
chcp 65001 >nul
set "APP_DIR=%~dp0app"
if not exist "%APP_DIR%\packages\server\dist\server.mjs" set "APP_DIR=%~dp0..\.."
if "%TEDCUB_DATA_DIR%"=="" set "TEDCUB_DATA_DIR=%APPDATA%\Tedcub\data"
if not exist "%TEDCUB_DATA_DIR%" mkdir "%TEDCUB_DATA_DIR%"
cd /d "%APP_DIR%"
echo [Tedcub] Starting local core server on http://127.0.0.1:3789 ...
echo [Tedcub] User data directory: %TEDCUB_DATA_DIR%
start "" "http://127.0.0.1:3789/"
node packages\server\dist\server.mjs
pause
"@
Set-Content -Path (Join-Path $StageDir "Start-Tedcub-Web.bat") -Value $BatContent -Encoding ASCII

# Top-level quick-start README.txt
$QuickReadme = @"
Tedcub v$AppVersion ($AppBuild) - Windows x64 Portable
======================================================

Quick Start / 快速上手:
1. Ensure Node.js 22+ is installed (https://nodejs.org/).
   请确认电脑已安装 Node.js 22+（内置 node:sqlite）。
2. Double-click Tedcub.exe right in this folder to launch!
   直接双击本目录中的 Tedcub.exe 即可启动桌面客户端！
3. Optional browser mode: double-click Start-Tedcub-Web.bat.
   备用浏览器模式：双击 Start-Tedcub-Web.bat。

User data & logs / 数据与日志目录:
- Chat database & uploads: %APPDATA%\Tedcub\data
- Logs:                    %LOCALAPPDATA%\Tedcub\logs
"@
Set-Content -Path (Join-Path $StageDir "README.txt") -Value $QuickReadme -Encoding UTF8

# 3. Populate embedded app/ directory with precompiled server, web dist, vendor/sop-md & skills
$AppDir = Join-Path $StageDir "app"
New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "packages\server\dist") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "packages\web-chat") | Out-Null

Copy-Item (Join-Path $RootDir "packages\server\dist\server.mjs") (Join-Path $AppDir "packages\server\dist\server.mjs") -Force
Copy-Item (Join-Path $RootDir "packages\web-chat\dist") (Join-Path $AppDir "packages\web-chat\dist") -Recurse -Force

if (Test-Path (Join-Path $RootDir "vendor\sop-md")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "vendor") | Out-Null
  Copy-Item (Join-Path $RootDir "vendor\sop-md") (Join-Path $AppDir "vendor\sop-md") -Recurse -Force
}

if (Test-Path (Join-Path $RootDir "vendor\agentlimb")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "vendor") | Out-Null
  Copy-Item (Join-Path $RootDir "vendor\agentlimb") (Join-Path $AppDir "vendor\agentlimb") -Recurse -Force
}

if (Test-Path (Join-Path $RootDir "vendor\cua-driver")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "vendor") | Out-Null
  Copy-Item (Join-Path $RootDir "vendor\cua-driver") (Join-Path $AppDir "vendor\cua-driver") -Recurse -Force
}

if (Test-Path (Join-Path $RootDir "skills")) {
  Copy-Item (Join-Path $RootDir "skills") (Join-Path $AppDir "skills") -Recurse -Force
}

if (Test-Path (Join-Path $RootDir "scripts\detach.mjs")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $AppDir "scripts") | Out-Null
  Copy-Item (Join-Path $RootDir "scripts\detach.mjs") (Join-Path $AppDir "scripts\detach.mjs") -Force
}

# Create lean production-only package.json for server.mjs external runtime dependencies
$RuntimeDeps = [ordered]@{}
foreach ($depName in @("@mariozechner/pi-agent-core", "@mariozechner/pi-ai", "@sinclair/typebox")) {
  if ($PkgJson.dependencies.$depName) {
    $RuntimeDeps[$depName] = [string]$PkgJson.dependencies.$depName
  }
}
foreach ($depName in @("dotenv", "hono", "@hono/node-server")) {
  if ($ServerPkg.dependencies.$depName) {
    $RuntimeDeps[$depName] = [string]$ServerPkg.dependencies.$depName
  }
}

$EmbeddedPkg = [ordered]@{
  name         = "tedcub"
  version      = $AppVersion
  tedcubBuild  = $AppBuild
  private      = $true
  type         = "module"
  dependencies = $RuntimeDeps
}
$EmbeddedPkg | ConvertTo-Json -Depth 5 | Set-Content -Path (Join-Path $AppDir "package.json") -Encoding UTF8

Write-Host "[tedcub-win-zip] Installing lean server runtime dependencies into app/node_modules..."
Push-Location $AppDir
try {
  npm install --omit=dev --no-audit --no-fund --no-package-lock
  if ($LASTEXITCODE -ne 0) { throw "npm install for portable app runtime failed" }
} finally {
  Pop-Location
}

# Clean up any leftover caches or pycache
Get-ChildItem $AppDir -Recurse -Force -Include "__pycache__", "*.pyc", ".DS_Store" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

# 4. Compress stage directory contents directly into top-level zip archive
$ZipName = "Tedcub-Windows-x64.zip"
$ZipPath = Join-Path $DistWinDir $ZipName
if (Test-Path $ZipPath) {
  Remove-Item $ZipPath -Force
}

Write-Host "[tedcub-win-zip] Creating $ZipPath ..."
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $StageDir,
  $ZipPath,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $false
)

$ZipSizeMb = [Math]::Round((Get-Item $ZipPath).Length / 1MB, 2)
Write-Host "[tedcub-win-zip] Packaged successfully: $ZipPath ($ZipSizeMb MB)"
Write-Host "[tedcub-win-zip] Top-level contents: Tedcub.exe, Start-Tedcub-Web.bat, WebView2 DLLs, README.txt, app/"
