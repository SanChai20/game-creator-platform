# HearthCade workbench, for Windows. Run it in PowerShell, in your game's folder:
#
#   irm __SERVER__/acp/start.ps1 | iex
#
# What it does, and nothing else:
#   1. Uses Node.js 22 or newer if this computer has it. If not, downloads Node.js __NODE_VERSION__ from nodejs.org once,
#      checks its SHA-256 against the sum written below, and keeps it in %USERPROFILE%\.hearthcade\runtime (nothing is
#      installed system-wide and no admin rights are needed).
#   2. Downloads the workbench bridge __BRIDGE_VERSION__ from __SERVER__ once, checks its SHA-256 against the sum
#      written below, and keeps it in %USERPROFILE%\.hearthcade\bridge.
#   3. Starts the bridge in this folder. The first time, it shows a code to approve in your console. Then you pick and
#      start agents in the workbench page; they work in this folder. Press Ctrl+C to stop them all.
#
# To start an agent the workbench does not list, set its command first:
#   $env:HEARTHCADE_AGENT_COMMAND = 'my-agent --acp'; irm __SERVER__/acp/start.ps1 | iex
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is many times slower while it draws progress
  $Server = '__SERVER__'
  $BridgeVersion = '__BRIDGE_VERSION__'
  $BridgeSha256 = '__BRIDGE_SHA256__'
  $NodeVersion = '__NODE_VERSION__'
  $NodeSha256 = @{ 'x64' = '__NODE_SHA_win-x64__'; 'arm64' = '__NODE_SHA_win-arm64__' }
  $Root = if ($env:HEARTHCADE_HOME) { $env:HEARTHCADE_HOME } else { Join-Path $HOME '.hearthcade' }
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  # this runs inside your PowerShell window (iex), so it never calls exit: a problem stops it with a message instead
  function Stop-With($Message) { Write-Host "x $Message" -ForegroundColor Red; throw 'hearthcade: stopped' }
  # $Url, $File, the SHA-256 it must have
  function Get-Checked($Url, $File, $Want) {
    try { Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $File } catch { Stop-With "Could not download $Url ($($_.Exception.Message))" }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()
    if ($got -ne $Want) { Remove-Item -LiteralPath $File -Force; Stop-With "The download of $Url does not match its checksum (got $got). Nothing was run. If the workbench was just updated, copy the command from the workbench page again; otherwise try again later." }
  }

  $oldPath = $env:Path
  try {
    # 1. Node.js
    $node = $null
    $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) {
      $major = 0
      try { $major = [int](& $found.Source -p "process.versions.node.split('.')[0]") } catch { }
      if ($major -ge 22) { $node = $found.Source }
    }
    if (-not $node) {
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } elseif ([Environment]::Is64BitOperatingSystem) { 'x64' } else { $null }
      if (-not $arch) { Stop-With 'Node.js has no build for 32-bit Windows. Use a 64-bit Windows, or install Node.js 22 or newer yourself.' }
      $name = "node-$NodeVersion-win-$arch"
      $dir = Join-Path $Root "runtime\$name"
      if (-not (Test-Path -LiteralPath (Join-Path $dir 'node.exe'))) {
        Write-Host "Getting Node.js $NodeVersion (once, about 35 MB) from nodejs.org..."
        New-Item -ItemType Directory -Force -Path (Join-Path $Root 'runtime') | Out-Null
        $zip = Join-Path $Root "runtime\.$name.$PID.zip"
        try {
          Get-Checked "https://nodejs.org/dist/$NodeVersion/$name.zip" $zip $NodeSha256[$arch]
          if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
          Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $Root 'runtime') -Force
        } finally {
          if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue }
        }
      }
      $node = Join-Path $dir 'node.exe'
      $env:Path = "$dir;$env:Path"   # so agents that start with npx find it too; put back when the bridge stops
    }

    # 2. the bridge, kept by version and checksum so a changed build is never mixed up with a kept one
    $b = Join-Path $Root ("bridge\$BridgeVersion-" + $BridgeSha256.Substring(0, 12))
    if (-not (Test-Path -LiteralPath (Join-Path $b '.ok'))) {
      if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { Stop-With 'This needs tar.exe, which comes with Windows 10 (1803) and later.' }
      New-Item -ItemType Directory -Force -Path (Join-Path $Root 'bridge') | Out-Null
      $tgz = Join-Path $Root "bridge\.hearthcade-acp.$PID.tgz"
      $part = "$b.part.$PID"
      try {
        Get-Checked "$Server/acp/hearthcade-acp-$BridgeVersion.tgz" $tgz $BridgeSha256
        if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $part | Out-Null
        & tar.exe -xzf $tgz -C $part --strip-components 1
        if ($LASTEXITCODE -ne 0) { Stop-With 'Could not unpack the bridge.' }
        New-Item -ItemType File -Force -Path (Join-Path $part '.ok') | Out-Null
        if (-not (Test-Path -LiteralPath (Join-Path $b '.ok'))) {
          try {
            if (Test-Path -LiteralPath $b) { Remove-Item -LiteralPath $b -Recurse -Force }
            Move-Item -LiteralPath $part -Destination $b -Force
          } catch {
            if (-not (Test-Path -LiteralPath (Join-Path $b '.ok'))) { throw }
          }
        }
      } finally {
        if (Test-Path -LiteralPath $tgz) { Remove-Item -LiteralPath $tgz -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force -ErrorAction SilentlyContinue }
      }
    }
    # older bridges unused for a month go (one may still run in another folder, so never the recent ones)
    (Get-Item -LiteralPath $b).LastWriteTime = Get-Date
    Get-ChildItem -LiteralPath (Join-Path $Root 'bridge') -Directory | Where-Object { $_.FullName -ne $b -and $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

    # 3. start it here
    $bridgeArgs = @((Join-Path $b 'bin\hearthcade-acp.mjs'))
    if ($Server -ne 'https://hearthcade.com') { $bridgeArgs += @('--server', $Server) }
    & $node @bridgeArgs
  } catch {
    if ("$_" -ne 'hearthcade: stopped') { Write-Host "x $_" -ForegroundColor Red }
  } finally {
    $env:Path = $oldPath
    # the agent's command given for this run is not left behind in this window
    Remove-Item Env:HEARTHCADE_AGENT_COMMAND -ErrorAction SilentlyContinue
    Remove-Item Env:HEARTHCADE_AGENT_NAME -ErrorAction SilentlyContinue
    Remove-Item Env:HEARTHCADE_NEW -ErrorAction SilentlyContinue
  }
}
