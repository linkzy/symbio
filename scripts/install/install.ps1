# Symbio's one-line installer for Windows:
#
#   irm https://symbio.linkzy.dev/install.ps1 | iex
#
# Installs Symbio without needing Node.js first: a private copy of Node.js (the official archive
# from nodejs.org, checked against its SHASUMS256) in ~/.symbio/node, Symbio from npm in
# ~/.symbio/app, the `sym` command, Start-menu and desktop shortcuts and, unless told not to, git.
# Nothing system-wide but git; no admin rights (git's installer may ask). Running it again updates
# or repairs the install. Symbio still updates itself from npm, as with `npm install -g symbio`.
#
# Options, as environment variables set before the line:
#   $env:SYMBIO_UNINSTALL = "1"    remove what this installed (your projects and Symbio's data stay)
#   $env:SYMBIO_VERSION = "0.36.0" install that version instead of the latest
#   $env:SYMBIO_NO_GIT = "1"       don't install git
#   $env:SYMBIO_NO_SHORTCUT = "1"  no Start-menu or desktop shortcut
#   $env:SYMBIO_NO_START = "1"     don't start Symbio at the end
#   $env:SYMBIO_NO_PATH = "1"      don't add `sym` to your PATH (run it from ~/.symbio/app/launcher)
#   $env:SYMBIO_NO_TELEMETRY = "1" don't tell symbio.linkzy.dev how far the install got (see below)
#
# It tells symbio.linkzy.dev, anonymously, how far it got: each step's name, the system (Windows,
# its processor), the Symbio version and the seconds since it started, with a random id made for
# this run only (never stored, never sent by Symbio afterwards). No names, paths or error texts.
# That's how we learn where installs get stuck. SYMBIO_NO_TELEMETRY=1 (or SYMBIO_UPDATE_URL=off,
# which also stops Symbio's own update checks) turns it off.
#
# Written for Windows PowerShell 5.1 (what a new Windows has) as well as PowerShell 7. It runs
# inside `iex`, in the user's own session: it never calls `exit` (that would close their window)
# and puts back what it changes in the session. $global:SymbioInstallOk says how it went.

& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue" # Windows PowerShell's progress bar makes downloads many times slower
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $global:SymbioInstallOk = $false

  $SymbioHome = if ($env:SYMBIO_HOME) { $env:SYMBIO_HOME } else { Join-Path $env:USERPROFILE ".symbio" }
  $NodeDir = Join-Path $SymbioHome "node"
  $AppDir = Join-Path $SymbioHome "app"
  $BinDir = Join-Path $AppDir "launcher"
  $Registry = if ($env:SYMBIO_INSTALL_REGISTRY) { $env:SYMBIO_INSTALL_REGISTRY.TrimEnd("/") } else { "https://registry.npmjs.org" }

  $RunId = [Guid]::NewGuid().ToString()
  $Started = Get-Date
  $SignalUrl = if ($env:SYMBIO_INSTALL_SIGNAL_URL) { $env:SYMBIO_INSTALL_SIGNAL_URL } else { "https://symbio.linkzy.dev/install/signal" }
  $Signals = $env:SYMBIO_NO_TELEMETRY -ne "1" -and $env:SYMBIO_UPDATE_URL -ne "off"
  $Http = $null
  $CurrentStep = "start"

  function Say($text) { Write-Host "  $text" }
  function Step($text) { Write-Host ""; Write-Host "> $text" -ForegroundColor Cyan }
  function Good($text) { Write-Host "  $text" -ForegroundColor Green }
  function Warn($text) { Write-Host "  $text" -ForegroundColor Yellow }

  # How far the install got, without waiting for an answer (a slow or missing site never holds it up).
  function Send-Signal($stage, $version = "") {
    if (-not $Signals) { return }
    try {
      if (-not $script:Http) {
        Add-Type -AssemblyName System.Net.Http
        $script:Http = New-Object System.Net.Http.HttpClient
        $script:Http.Timeout = [TimeSpan]::FromSeconds(5)
      }
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
      $secs = [int]((Get-Date) - $Started).TotalSeconds
      $q = "stage=$stage&step=$CurrentStep&os=windows&arch=$arch&version=$([Uri]::EscapeDataString($version))&run=$RunId&secs=$secs"
      [void]$script:Http.GetAsync("$SignalUrl`?$q")
    } catch {}
  }

  function Format-Elapsed($secs) { if ($secs -ge 60) { "{0}m {1:00}s" -f [int][Math]::Floor($secs / 60), ($secs % 60) } else { "${secs}s" } }
  # One line, rewritten in place (a spinner, a bar), then cleared.
  function Show-Line($text) { Write-Host -NoNewline ("`r  " + $text.PadRight(72).Substring(0, 72)) }
  function Clear-Line { Write-Host -NoNewline ("`r" + (" " * 76) + "`r") }

  # A program that works without a word (the Visual C++ runtime, git's installer, npm): a spinner
  # and the time so far, so it doesn't look stuck. Returns its exit code.
  function Wait-Busy($proc, $label) {
    $null = $proc.Handle # without it, Windows PowerShell can lose the exit code
    $spin = "|/-\"
    $i = 0
    $t0 = Get-Date
    while (-not $proc.HasExited) {
      Show-Line ("{0} {1} ({2})" -f $spin[$i++ % 4], $label, (Format-Elapsed ([int]((Get-Date) - $t0).TotalSeconds)))
      Start-Sleep -Milliseconds 250
    }
    Clear-Line
    $proc.WaitForExit()
    return $proc.ExitCode
  }

  # A download with a bar: MB so far, of the total, and the share.
  function Get-File($url, $out, $label) {
    $req = [Net.HttpWebRequest]::Create($url)
    $req.UserAgent = "symbio-installer"
    $res = $req.GetResponse()
    $total = $res.ContentLength
    $in = $res.GetResponseStream()
    $file = [IO.File]::Create($out)
    $buffer = New-Object byte[] 262144
    $got = 0
    $shown = [DateTime]::MinValue
    try {
      while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $file.Write($buffer, 0, $n)
        $got += $n
        if (((Get-Date) - $shown).TotalMilliseconds -ge 200) {
          $shown = Get-Date
          if ($total -gt 0) {
            $share = $got / $total
            $bar = ("#" * [int](24 * $share)).PadRight(24, ".")
            Show-Line ("{0} [{1}] {2:N1} of {3:N1} MB" -f $label, $bar, ($got / 1MB), ($total / 1MB))
          } else {
            Show-Line ("{0}: {1:N1} MB" -f $label, ($got / 1MB))
          }
        }
      }
    } finally {
      $file.Dispose(); $in.Dispose(); $res.Dispose()
      Clear-Line
    }
  }

  function Get-NodeMajor($exe) {
    try { $v = & $exe --version 2>$null; if ($v -match "^v(\d+)\.") { return [int]$Matches[1] } } catch {}
    return 0
  }

  # The user's PATH (not the session's), as a list, read and written as it's stored: entries like
  # %USERPROFILE%\... stay unexpanded ([Environment]::SetEnvironmentVariable would expand them all).
  function Get-UserPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment")
    $p = if ($key) { $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { "" }
    if ($key) { $key.Close() }
    if ($p) { @($p.Split(";") | Where-Object { $_ }) } else { @() }
  }
  function Set-UserPath($dirs) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment")
    $key.SetValue("Path", (@($dirs) -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString)
    $key.Close()
    # Tell open programs (Explorer, so new terminals) that the environment changed.
    [Environment]::SetEnvironmentVariable("SYMBIO_INSTALL_PING", "1", "User")
    [Environment]::SetEnvironmentVariable("SYMBIO_INSTALL_PING", $null, "User")
  }
  # The session's PATH as a new terminal would have it (after installing git, for example).
  function Update-SessionPath {
    $env:Path = (@([Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User")) | Where-Object { $_ }) -join ";"
  }

  function Get-ShortcutPaths {
    @((Join-Path ([Environment]::GetFolderPath("Programs")) "Symbio.lnk"), (Join-Path ([Environment]::GetFolderPath("Desktop")) "Symbio.lnk"))
  }

  # Runs a .cmd quietly through cmd.exe: Windows PowerShell turns a native program's stderr into
  # errors that stop the script when it's redirected.
  function Invoke-Quiet($exe, $arguments) { cmd.exe /c "`"$exe`" $arguments >nul 2>&1" }

  # npm, judged by its exit code only: what it writes to stderr (a notice that a newer npm exists)
  # would otherwise stop the script in Windows PowerShell whenever the output is captured.
  # It runs with a spinner (npm says nothing for minutes at this log level); what it printed is shown
  # when it fails. Sets $LASTEXITCODE like a call would.
  function Invoke-Npm($npm, $arguments, $label = "Downloading and installing") {
    $all = @($arguments) + @("--no-fund", "--no-audit", "--no-update-notifier", "--loglevel=error")
    $line = ($all | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join " "
    $out = [IO.Path]::GetTempFileName()
    $err = [IO.Path]::GetTempFileName()
    try {
      $proc = Start-Process $npm -ArgumentList $line -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
      $global:LASTEXITCODE = Wait-Busy $proc $label
      if ($LASTEXITCODE -ne 0) { Get-Content $out, $err | Where-Object { $_ } | ForEach-Object { Write-Host "  $_" } }
    } finally {
      Remove-Item $out, $err -Force -ErrorAction SilentlyContinue
    }
  }

  # Stops the Symbio this installer put here, if it runs (Windows keeps running files locked).
  function Stop-OwnSymbio {
    $sym = Join-Path $BinDir "sym.cmd"
    if (Test-Path $sym) { Invoke-Quiet $sym "stop" }
  }

  # ---- uninstall
  if ($env:SYMBIO_UNINSTALL -eq "1") {
    try {
      Step "Removing Symbio"
      Stop-OwnSymbio
      foreach ($dir in @($AppDir, $NodeDir)) { if (Test-Path $dir) { Remove-Item -Recurse -Force $dir; Say "Removed $dir" } }
      $paths = @(Get-UserPath)
      $kept = @($paths | Where-Object { $_.TrimEnd("\") -ne $BinDir })
      if ($kept.Count -ne $paths.Count) { Set-UserPath $kept; Say "Removed $BinDir from your PATH" }
      # Only shortcuts to this copy: with SYMBIO_HOME set, another Symbio's stay.
      $shell = New-Object -ComObject WScript.Shell
      foreach ($lnk in Get-ShortcutPaths) {
        if (-not (Test-Path $lnk)) { continue }
        $target = $shell.CreateShortcut($lnk).TargetPath
        $ours = $target.StartsWith($BinDir, [StringComparison]::OrdinalIgnoreCase) -or (-not $env:SYMBIO_HOME -and $target -like "*\sym.cmd")
        if ($ours) { Remove-Item -Force $lnk }
      }
      Good "Symbio is removed. Your projects weren't touched."
      Say "Symbio's own data (settings, history, backups) is still in $SymbioHome; delete that folder to remove it too."
      $global:SymbioInstallOk = $true
    } catch {
      Write-Host "  Symbio couldn't be removed: $($_.Exception.Message)" -ForegroundColor Red
      Say "Close Symbio (sym stop) and run the line again."
    }
    return
  }

  try {
    Write-Host ""
    Write-Host "Symbio installer" -ForegroundColor Cyan
    Say "A team of AI agents on your computer. This takes a few minutes."
    if ($Signals) { Say "It tells symbio.linkzy.dev anonymously how far it gets, to find where installs get stuck (SYMBIO_NO_TELEMETRY=1 turns that off)." }
    Send-Signal "started"

    # ---- which Symbio, and the Node.js it needs
    Step "Checking the latest Symbio"
    $spec = if ($env:SYMBIO_VERSION) { $env:SYMBIO_VERSION } else { "latest" }
    $meta = Invoke-RestMethod "$Registry/symbio/$spec"
    $version = $meta.version
    $minNode = 22
    if ($meta.engines -and ($meta.engines.node -match "(\d+)")) { $minNode = [int]$Matches[1] }
    Say "Symbio $version (needs Node.js $minNode or newer)"
    $CurrentStep = "node"

    # A copy installed earlier with npm (npm install -g symbio) is updated where it is, not doubled.
    # Not when SYMBIO_HOME is set: that's a separate copy (a test, a second Symbio), which must
    # leave the usual one alone.
    $existing = if ($env:SYMBIO_HOME) { $null } else { Get-Command sym.cmd -ErrorAction SilentlyContinue | Where-Object { -not $_.Source.StartsWith($AppDir, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1 }
    $systemNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existing -and $systemNode -and ((Get-NodeMajor $systemNode.Source) -ge $minNode)) {
      Step "Updating the Symbio installed with npm"
      Say "Found $($existing.Source)"
      $CurrentStep = "symbio"
      Invoke-Quiet $existing.Source "stop"
      Invoke-Npm (Get-Command npm.cmd).Source @("install", "-g", "symbio@$version") "Updating Symbio $version (a minute or two)"
      if ($LASTEXITCODE -ne 0) { throw "npm couldn't install Symbio $version (see above)." }
      $sym = $existing.Source
    } else {
      # ---- a private Node.js
      Step "Node.js"
      $node = Join-Path $NodeDir "node.exe"
      $haveMajor = Get-NodeMajor $node
      $have = if ($haveMajor) { (& $node --version).Trim() } else { "" }
      # The newest LTS Node.js. One already in place is replaced when it's older (security fixes);
      # if nodejs.org can't be reached, it stays.
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
      $pick = $null
      try {
        $releases = Invoke-RestMethod "https://nodejs.org/dist/index.json"
        $pick = $releases | Where-Object { $_.lts -and ([int]($_.version.TrimStart("v").Split(".")[0]) -ge $minNode) -and ($_.files -contains "win-$arch-zip") } | Select-Object -First 1
      } catch {
        if ($haveMajor -lt $minNode) { throw "Couldn't reach nodejs.org." }
      }
      $older = $pick -and $have -and ([version]$have.TrimStart("v").Split("-")[0] -lt [version]$pick.version.TrimStart("v"))
      if ($haveMajor -ge $minNode -and -not $older) {
        Say "Symbio's Node.js $have is in place"
      } else {
        if (-not $pick) { throw "No Node.js $minNode+ build for Windows $arch was found on nodejs.org." }
        $v = $pick.version
        if ($haveMajor -ge $minNode) { Say "Updating Symbio's Node.js $have to $v (security and bug fixes)" }
        $name = "node-$v-win-$arch"
        Say "Downloading Node.js $v (a private copy for Symbio, about 40 MB)"
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ("symbio-node-" + [Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Path $tmp | Out-Null
        try {
          $zip = Join-Path $tmp "$name.zip"
          Get-File "https://nodejs.org/dist/$v/$name.zip" $zip "Node.js"
          $sums = [Text.Encoding]::UTF8.GetString((Invoke-WebRequest "https://nodejs.org/dist/$v/SHASUMS256.txt" -UseBasicParsing).RawContentStream.ToArray())
          $line = ($sums -split "`n") | Where-Object { $_ -match "\s$([regex]::Escape("$name.zip"))\s*$" } | Select-Object -First 1
          if (-not $line) { throw "Node.js's checksum list has no entry for $name.zip." }
          $expected = ($line.Trim() -split "\s+")[0]
          $actual = (Get-FileHash $zip -Algorithm SHA256).Hash
          if ($actual -ne $expected.ToUpper()) { throw "The Node.js download doesn't match its published checksum; nothing was installed. Try again." }
          Say "Checked against nodejs.org's SHA-256 checksums"
          Show-Line "Unpacking Node.js..."
          Expand-Archive $zip -DestinationPath $tmp -Force
          Clear-Line
          Stop-OwnSymbio
          if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
          New-Item -ItemType Directory -Path $SymbioHome -Force | Out-Null
          Move-Item (Join-Path $tmp $name) $NodeDir
        } finally {
          Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
        }
        Good "Node.js $v is ready in $NodeDir"
      }
      Send-Signal "node" $version

      # ---- Symbio, with that Node.js's npm, in its own folder
      Step "Installing Symbio $version"
      $CurrentStep = "symbio"
      Say "Downloading it and what it uses from npm: a minute or two"
      Stop-OwnSymbio
      $savedPath = $env:Path
      try {
        $env:Path = "$NodeDir;$env:Path" # npm and the packages' install steps use this Node.js
        Invoke-Npm (Join-Path $NodeDir "npm.cmd") @("install", "-g", "symbio@$version", "--prefix", $AppDir, "--registry", "$Registry/") "Installing Symbio $version"
        if ($LASTEXITCODE -ne 0) { throw "npm couldn't install Symbio $version (see above)." }
      } finally {
        $env:Path = $savedPath
      }

      # `sym` runs Symbio with the private Node.js, which stays off the PATH.
      New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
      $setHome = if ($env:SYMBIO_HOME) { "set `"SYMBIO_HOME=$env:SYMBIO_HOME`"`r`n" } else { "" }
      $cmd = "@echo off`r`n$setHome`"%~dp0..\..\node\node.exe`" `"%~dp0..\node_modules\symbio\bin\symbio.js`" %*`r`n"
      foreach ($n in @("sym.cmd", "symbio.cmd")) { [IO.File]::WriteAllText((Join-Path $BinDir $n), $cmd) }
      $paths = @(Get-UserPath)
      if ($env:SYMBIO_NO_PATH -ne "1" -and -not ($paths | Where-Object { $_.TrimEnd("\") -eq $BinDir })) {
        Set-UserPath ($paths + $BinDir)
        Say "Added $BinDir to your PATH: 'sym' works in new terminals"
      }
      if (-not (($env:Path -split ";") -contains $BinDir)) { $env:Path = "$env:Path;$BinDir" }
      $sym = Join-Path $BinDir "sym.cmd"

      if ($env:SYMBIO_NO_SHORTCUT -ne "1") {
        $icon = Join-Path $AppDir "node_modules\symbio\assets\symbio.ico"
        $shell = New-Object -ComObject WScript.Shell
        foreach ($lnk in Get-ShortcutPaths) {
          $s = $shell.CreateShortcut($lnk)
          $s.TargetPath = $sym
          $s.WorkingDirectory = $env:USERPROFILE
          $s.WindowStyle = 7 # minimized: `sym` opens Symbio in the browser and returns
          $s.Description = "Symbio: a team of AI agents on your computer"
          if (Test-Path $icon) { $s.IconLocation = $icon }
          $s.Save()
        }
        Say "Shortcuts: Symbio in the Start menu and on the desktop"
      }
    }
    Good "Symbio $version is installed"
    Send-Signal "symbio" $version

    # ---- the Microsoft Visual C++ runtime: the module Symbio reaches Credential Manager with (to keep
    # stored passwords and tokens) needs it, and a new Windows may not have it.
    if (-not (Test-Path (Join-Path $env:SystemRoot "System32\vcruntime140.dll"))) {
      Step "Microsoft Visual C++ runtime"
      $CurrentStep = "vcredist"
      Say "Installing it, so Symbio can keep passwords and tokens in Windows' Credential Manager (Windows may ask for permission)"
      Say "Microsoft's installer works silently: this usually takes one to three minutes"
      $vcArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
      $vcExe = Join-Path ([IO.Path]::GetTempPath()) "vc_redist.$vcArch.exe"
      try {
        # Microsoft's own download, signed; /quiet installs it with no questions besides Windows' permission.
        Get-File "https://aka.ms/vs/17/release/vc_redist.$vcArch.exe" $vcExe "Visual C++ runtime"
        $code = Wait-Busy (Start-Process $vcExe -ArgumentList "/install", "/quiet", "/norestart" -PassThru) "Installing the Visual C++ runtime"
        if ($code -in 0, 1638, 3010) { Good "The Visual C++ runtime is installed"; Send-Signal "vcredist" $version }
        else { Warn "The Visual C++ runtime didn't install (code $code). Symbio runs without it, but can't store passwords and tokens: get it from https://aka.ms/vs/17/release/vc_redist.$vcArch.exe" }
      } catch {
        Warn "The Visual C++ runtime couldn't be installed ($($_.Exception.Message)). Symbio runs without it, but can't store passwords and tokens: get it from https://aka.ms/vs/17/release/vc_redist.$vcArch.exe"
      } finally {
        Remove-Item $vcExe -Force -ErrorAction SilentlyContinue
      }
    }

    # ---- git: lets helpers work in parallel, each in its own copy
    Step "git"
    $CurrentStep = "git"
    if (Get-Command git.exe -ErrorAction SilentlyContinue) {
      Say "git is installed"
    } elseif ($env:SYMBIO_NO_GIT -eq "1") {
      Warn "Skipped (SYMBIO_NO_GIT). Without git, helpers share the project folder instead of working in parallel."
    } else {
      Say "Installing git, so helpers can work in parallel in their own copies (Windows may ask for permission)"
      Say "This usually takes two to four minutes"
      $done = $false
      if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
        & winget.exe install --id Git.Git -e --source winget --silent --accept-package-agreements --accept-source-agreements | Out-Host
        Update-SessionPath
        $done = [bool](Get-Command git.exe -ErrorAction SilentlyContinue)
      }
      if (-not $done) {
        # Without winget: Git for Windows' own installer, from its latest release, silently.
        $rel = Invoke-RestMethod "https://api.github.com/repos/git-for-windows/git/releases/latest" -Headers @{ "User-Agent" = "symbio-installer" }
        $want = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64\.exe$" } else { "64-bit\.exe$" }
        $asset = $rel.assets | Where-Object { $_.name -match "^Git-.*-$want" } | Select-Object -First 1
        if ($asset) {
          $exe = Join-Path ([IO.Path]::GetTempPath()) $asset.name
          Get-File $asset.browser_download_url $exe "git"
          $null = Wait-Busy (Start-Process $exe -ArgumentList "/VERYSILENT", "/NORESTART", "/NOCANCEL", "/SP-", "/SUPPRESSMSGBOXES" -PassThru) "Installing git"
          Remove-Item $exe -Force -ErrorAction SilentlyContinue
          Update-SessionPath
          $done = [bool](Get-Command git.exe -ErrorAction SilentlyContinue)
        }
      }
      if ($done) { Good "git is installed"; Send-Signal "git" $version }
      else { Warn "git couldn't be installed. Symbio works without it (helpers share the project folder); get it from https://git-scm.com/downloads later." }
      if ((Test-Path $BinDir) -and -not (($env:Path -split ";") -contains $BinDir)) { $env:Path = "$env:Path;$BinDir" }
    }

    # ---- done
    Write-Host ""
    Good "All set."
    Say "Start Symbio with 'sym' in a terminal, or from the Symbio shortcut."
    # Installed with npm, 'sym' is a PowerShell script first (sym.ps1), which Windows PowerShell 5 won't run
    # where scripts are disabled (Windows' default): say what works, rather than let 'sym' fail.
    $symHere = Get-Command sym -ErrorAction SilentlyContinue | Select-Object -First 1
    $policy = "$(Get-ExecutionPolicy -ErrorAction SilentlyContinue)"
    if ($symHere -and $symHere.CommandType -eq "ExternalScript" -and $policy -in @("Restricted", "AllSigned", "Undefined")) {
      Warn "In this PowerShell, running scripts is disabled, so type 'sym.cmd' instead of 'sym' (npm installs both)."
      Say "Or allow your own scripts once (Microsoft's recommended setting for your user): Set-ExecutionPolicy RemoteSigned -Scope CurrentUser"
    }
    Say "On its first start, Symbio uses an agent runtime you already have (OpenCode, GitHub Copilot CLI, Claude Code or Codex), or installs one for you."
    Say "Remove it later with:  `$env:SYMBIO_UNINSTALL='1'; irm https://symbio.linkzy.dev/install.ps1 | iex"
    $global:SymbioInstallOk = $true
    Send-Signal "done" $version
    if ($env:SYMBIO_NO_START -ne "1") {
      Step "Starting Symbio"
      & $sym
    }
  } catch {
    Clear-Line
    Send-Signal "failed" $version
    Write-Host ""
    # No connection (offline, a proxy or firewall in the way) is told in words, whatever Windows' language:
    # by the kind of error, not its (translated) text.
    $offline = $false
    for ($e = $_.Exception; $e; $e = $e.InnerException) {
      if (($e -is [System.Net.WebException] -and "$($e.Status)" -in "NameResolutionFailure", "ConnectFailure", "Timeout", "ProxyNameResolutionFailure", "SendFailure") -or $e -is [System.Net.Sockets.SocketException]) { $offline = $true }
    }
    if ($offline) {
      Write-Host "  Symbio couldn't be installed: this computer couldn't reach the internet ($($_.Exception.Message))" -ForegroundColor Red
      Say "Check the connection (and a proxy or firewall, at work), then run the line again."
    } else {
      Write-Host "  Symbio couldn't be installed: $($_.Exception.Message)" -ForegroundColor Red
    }
    Say "Running the line again picks up where it stopped. If it keeps failing, tell us: https://github.com/linkzy/symbio/issues"
  }
}
