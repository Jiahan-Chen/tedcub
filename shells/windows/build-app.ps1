param(
  [switch]$Launch,
  [switch]$SkipWebBuild,
  [switch]$SkipServerBuild
)

$ErrorActionPreference = "Stop"

$ShellDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = (Resolve-Path (Join-Path $ShellDir "..\..")).Path
$DistDir = Join-Path $RootDir "dist\windows"
$DepsDir = Join-Path $ShellDir ".deps\webview2"
$WebView2Version = "1.0.2903.40"

Write-Host "[tedcub-win] Root: $RootDir"

# 1. Read version & build from package.json
$PkgJson = Get-Content (Join-Path $RootDir "package.json") -Raw | ConvertFrom-Json
$AppVersion = if ($PkgJson.version) { [string]$PkgJson.version } else { "0.1.36" }
$AppBuild = if ($PkgJson.tedcubBuild) { [string]$PkgJson.tedcubBuild } else { "044" }
Write-Host "[tedcub-win] Version: v$AppVersion ($AppBuild)"

# 2. Build Web UI & Precompiled Server Bundle
Push-Location $RootDir
try {
  if (-not $SkipWebBuild) {
    Write-Host "[tedcub-win] Building web-chat..."
    npm run build:web
    if ($LASTEXITCODE -ne 0) { throw "npm run build:web failed" }
  }
  if (-not $SkipServerBuild) {
    Write-Host "[tedcub-win] Building precompiled server bundle..."
    npm run build:server
    if ($LASTEXITCODE -ne 0) { throw "npm run build:server failed" }
  }
} finally {
  Pop-Location
}

# 3. Ensure WebView2 NuGet binaries (net462 + win-x64 WebView2Loader.dll)
$CoreDll = Join-Path $DepsDir "lib\net462\Microsoft.Web.WebView2.Core.dll"
$WinFormsDll = Join-Path $DepsDir "lib\net462\Microsoft.Web.WebView2.WinForms.dll"
$LoaderDll = Join-Path $DepsDir "runtimes\win-x64\native\WebView2Loader.dll"

if (-not (Test-Path $CoreDll) -or -not (Test-Path $WinFormsDll) -or -not (Test-Path $LoaderDll)) {
  Write-Host "[tedcub-win] Downloading Microsoft.Web.WebView2 $WebView2Version from NuGet..."
  if (Test-Path $DepsDir) {
    Remove-Item $DepsDir -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $DepsDir | Out-Null
  $NupkgPath = Join-Path ([System.IO.Path]::GetTempPath()) "tedcub-webview2-$WebView2Version.zip"
  $NugetUrl = "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/$WebView2Version"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $NugetUrl -OutFile $NupkgPath -UseBasicParsing
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($NupkgPath, $DepsDir)
  Remove-Item $NupkgPath -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path $CoreDll) -or -not (Test-Path $WinFormsDll) -or -not (Test-Path $LoaderDll)) {
  throw "WebView2 binaries missing after NuGet extraction in $DepsDir"
}

# 4. Generate Tedcub.ico from docs/assets/tedcub-icon.png (or docs/oss-assets/tedcub-icon.png) using .NET System.Drawing
$PngIcon = Join-Path $RootDir "docs\assets\tedcub-icon.png"
if (-not (Test-Path $PngIcon)) {
  $PngIcon = Join-Path $RootDir "docs\oss-assets\tedcub-icon.png"
}
$IcoPath = Join-Path $ShellDir "Tedcub.ico"
if ((Test-Path $PngIcon) -and -not (Test-Path $IcoPath)) {
  Write-Host "[tedcub-win] Generating Tedcub.ico..."
  Add-Type -AssemblyName System.Drawing
  $srcBmp = [System.Drawing.Bitmap]::FromFile($PngIcon)
  try {
    $sizes = @(256, 128, 64, 48, 32, 16)
    $pngBlobs = New-Object System.Collections.Generic.List[byte[]]
    foreach ($sz in $sizes) {
      $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.Clear([System.Drawing.Color]::Transparent)
      $g.DrawImage($srcBmp, 0, 0, $sz, $sz)
      $g.Dispose()
      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $pngBlobs.Add($ms.ToArray())
      $ms.Dispose()
      $bmp.Dispose()
    }
    $fs = [System.IO.File]::Open($IcoPath, [System.IO.FileMode]::Create)
    $bw = New-Object System.IO.BinaryWriter($fs)
    # ICONDIR header
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    for ($i = 0; $i -lt $sizes.Count; $i++) {
      $sz = $sizes[$i]
      $blob = $pngBlobs[$i]
      $dim = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
      $bw.Write($dim)
      $bw.Write($dim)
      $bw.Write([byte]0)
      $bw.Write([byte]0)
      $bw.Write([UInt16]1)
      $bw.Write([UInt16]32)
      $bw.Write([UInt32]$blob.Length)
      $bw.Write([UInt32]$offset)
      $offset += $blob.Length
    }
    foreach ($blob in $pngBlobs) {
      $bw.Write($blob)
    }
    $bw.Flush()
    $bw.Dispose()
    $fs.Dispose()
  } finally {
    $srcBmp.Dispose()
  }
}

# 5. Compile Tedcub.exe with built-in .NET Framework 64-bit csc.exe
$WinRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
$CscPath = Join-Path $WinRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $CscPath)) {
  throw "Could not find .NET Framework csc.exe at $CscPath"
}

New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

# Prepare version-stamped temporary source copy
$TempCs = Join-Path $ShellDir ".Program.build.cs"
$SrcCode = Get-Content (Join-Path $ShellDir "Program.cs") -Raw -Encoding UTF8
$SrcCode = $SrcCode.Replace("__TEDCUB_VERSION__", $AppVersion).Replace("__TEDCUB_BUILD__", $AppBuild)
Set-Content -Path $TempCs -Value $SrcCode -Encoding UTF8

$ExeOut = Join-Path $DistDir "Tedcub.exe"
$CscArgs = @(
  "/nologo",
  "/target:winexe",
  "/platform:x64",
  "/optimize+",
  "/utf8output",
  "/out:$ExeOut",
  "/r:System.dll",
  "/r:System.Core.dll",
  "/r:System.Drawing.dll",
  "/r:System.Net.Http.dll",
  "/r:System.Windows.Forms.dll",
  "/r:System.Web.Extensions.dll",
  "/r:$CoreDll",
  "/r:$WinFormsDll"
)
if (Test-Path $IcoPath) {
  $CscArgs += "/win32icon:$IcoPath"
}
$CscArgs += $TempCs

Write-Host "[tedcub-win] Compiling $ExeOut..."
& $CscPath @CscArgs
$CscExit = $LASTEXITCODE
Remove-Item $TempCs -Force -ErrorAction SilentlyContinue
if ($CscExit -ne 0) {
  throw "csc.exe compilation failed with exit code $CscExit"
}

# 6. Copy WebView2 runtime DLLs alongside Tedcub.exe
Copy-Item $CoreDll $DistDir -Force
Copy-Item $WinFormsDll $DistDir -Force
Copy-Item $LoaderDll $DistDir -Force

# 7. Write convenient web-mode launcher batch script
$BatPath = Join-Path $DistDir "Start-Tedcub-Web.bat"
$BatContent = @"
@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
echo [Tedcub] Starting local core server on http://127.0.0.1:3789 ...
start "" "http://127.0.0.1:3789/"
node packages\server\dist\server.mjs
pause
"@
Set-Content -Path $BatPath -Value $BatContent -Encoding ASCII

Write-Host "[tedcub-win] Build succeeded!"
Write-Host "[tedcub-win] Native Windows Desktop App: $ExeOut"
Write-Host "[tedcub-win] Web Launcher Script:        $BatPath"

if ($Launch) {
  Write-Host "[tedcub-win] Launching Tedcub.exe..."
  Start-Process -FilePath $ExeOut
}
