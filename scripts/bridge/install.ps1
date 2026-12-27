$ErrorActionPreference = "Stop"

$Version = if ($env:CONNECTOR_VERSION) { $env:CONNECTOR_VERSION } elseif ($env:YINGCE_BRIDGE_VERSION) { $env:YINGCE_BRIDGE_VERSION } else { "2.1.0" }
$BaseUrl = if ($env:CONNECTOR_BASE_URL) { $env:CONNECTOR_BASE_URL.TrimEnd("/") } elseif ($env:YINGCE_BRIDGE_BASE_URL) { $env:YINGCE_BRIDGE_BASE_URL.TrimEnd("/") } else { "https://github.com/ddcat-ai/open-ai-canvas/releases/download/bridge-v$Version" }
$InstallDir = if ($env:CONNECTOR_INSTALL_DIR) {
    $env:CONNECTOR_INSTALL_DIR
} elseif ($env:YINGCE_BRIDGE_INSTALL_DIR) {
    $env:YINGCE_BRIDGE_INSTALL_DIR
} else {
    $DefaultDir = Join-Path $env:LOCALAPPDATA "CreatorConnector\bin"
    foreach ($Folder in @("CreatorConnector", "YingceBridge", "yingce-bridge")) {
        $Candidate = Join-Path $env:LOCALAPPDATA "$Folder\bin"
        if (Test-Path -LiteralPath (Join-Path $Candidate "yingce-bridge.exe") -PathType Leaf) {
            $DefaultDir = $Candidate
            break
        }
    }
    $DefaultDir
}

$Asset = "yingce-bridge_${Version}_windows_amd64.exe"
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("yingce-bridge-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir | Out-Null

try {
    $BinPath = Join-Path $TmpDir $Asset
    $SumsPath = Join-Path $TmpDir "SHA256SUMS"
    Write-Host "正在核对创作连接器 v$Version 的校验清单…"
    Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS" -OutFile $SumsPath

    $Lines = @(Get-Content -LiteralPath $SumsPath | Where-Object { $_ -cmatch "^[0-9A-Fa-f]{64} [ *]$([regex]::Escape($Asset))$" })
    if ($Lines.Count -ne 1) { throw "校验清单中没有此版本和平台的唯一有效记录" }
    $Expected = $Lines[0].Substring(0, 64).ToLowerInvariant()
    Invoke-WebRequest -Uri "$BaseUrl/$Asset" -OutFile $BinPath
    $Actual = (Get-FileHash -Algorithm SHA256 -Path $BinPath).Hash.ToLowerInvariant()
    if ($Expected -ne $Actual) { throw "SHA256 校验失败: expected=$Expected actual=$Actual" }

    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $Target = Join-Path $InstallDir "yingce-bridge.exe"
    Move-Item -Force -Path $BinPath -Destination $Target
    $ShimPath = Join-Path $InstallDir "yc.cmd"
    Set-Content -LiteralPath $ShimPath -Value @('@echo off', '"%~dp0yingce-bridge.exe" %*') -Encoding Ascii
    # 仅为本次终端会话提供 yc 命令。
    if (($env:Path -split ';')[0] -ne $InstallDir) { $env:Path = "$InstallDir;$env:Path" }
    Write-Host "创作连接器已安装，请在网站「MCP 接入 → 本地设备」确认配对。"
    Write-Host "运行以下命令，将示例地址替换为你的工作台地址。"
    Write-Host ("& '{0}' login --server https://studio.example.com" -f $ShimPath.Replace("'", "''"))
} finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $TmpDir
}
