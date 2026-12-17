# Symbio's platform smoke test for Windows, run as the user on a clean Windows (the Windows Sandbox
# from windows-sandbox.ps1, a VM). It installs Symbio the way a new user does (the installer through
# `iex`, under the default execution policy), starts it, and checks what a fresh machine tends to
# break: the PATH, the private Node.js, shortcuts, git, the vault (Credential Manager), the runtime
# downloads, Defender, update in place, uninstall. See docs/platform-testing.md.
#
# Windows PowerShell 5.1 compatible, and run through `iex` (so no param block and no exit):
#   Get-Content -Raw smoke.ps1 | iex
#
#   $env:SMOKE_INSTALLER   the installer: a file (default: install.ps1 next to this script) or an
#                          https:// address (fetched with irm, as users do)
#   $env:SMOKE_RUNTIMES    runtimes to install through Symbio (default "opencode copilot"; "none")
#   $env:SMOKE_DIR         the folder with this script and the installer; the report, the installer's
#                          log and a "done" file go there too (default: C:\symbio-smoke)
#   $env:SMOKE_KEEP        "1": leave Symbio installed at the end
#   $env:SMOKE_PACKAGE     a Symbio package (npm pack's .tgz) put in place of the published one
#                          after each install: how a change is tried before it's released
#   $env:SMOKE_SCENARIO    a script from scenarios/ (copied next to this one) run first: it prepares
#                          the machine like a given person's (an OpenCode already installed, an old
#                          Node.js, a home folder with accents…) and sets what to check:
#                          SMOKE_COMPUTER (a runtime on the PATH to choose) and SMOKE_COMPUTER_EXPECT
#                          ("runs", "refused", "own": Symbio's copy runs instead), SMOKE_EXPECT_PORT_TAKEN,
#                          SMOKE_VIA_NPM (npm install -g symbio instead of the installer), SMOKE_UPDATE_RUNNING
#                          (the installer run again while Symbio runs), SMOKE_EXPECT_INSTALL_FAIL (offline)
#
# On a machine you use (a dry run of this script), keep away from your Symbio: set SYMBIO_HOME to a
# temporary folder and SYMBIO_NO_PATH, SYMBIO_NO_SHORTCUT and SYMBIO_NO_GIT to "1" (those checks are
# then skipped). The vault key always goes to its own credential entry, never Symbio's.
#
# The installed copy never asks the update endpoint (it would be counted as a user), and it uses its
# own port so it can't meet a Symbio running elsewhere.

# Through iex there's no $PSScriptRoot: the folder the Sandbox maps, or SMOKE_DIR.
$smokeDir = if ($env:SMOKE_DIR) { $env:SMOKE_DIR } elseif ($PSScriptRoot) { $PSScriptRoot } else { "C:\symbio-smoke" }
$env:SYMBIO_UPDATE_URL = "off"
$env:SYMBIO_NO_OPEN = "1"
if (-not $env:SYMBIO_PORT) { $env:SYMBIO_PORT = "4399" }
if (-not $env:SYMBIO_KEYRING_SERVICE) { $env:SYMBIO_KEYRING_SERVICE = "symbio-smoke" }
$smokeHome = if ($env:SYMBIO_HOME) { $env:SYMBIO_HOME } else { Join-Path $env:USERPROFILE ".symbio" }
$smokeBase = "http://127.0.0.1:$($env:SYMBIO_PORT)/api"
$smokeInstaller = if ($env:SMOKE_INSTALLER) { $env:SMOKE_INSTALLER } else { Join-Path $smokeDir "install.ps1" }
# "none" for none (Windows drops a variable set to "").
$smokeRuntimes = if ($env:SMOKE_RUNTIMES -eq "none") { "" } elseif ($env:SMOKE_RUNTIMES) { $env:SMOKE_RUNTIMES } else { "opencode copilot" }
$smokeReport = Join-Path $smokeDir "report.txt"
$smokeSym = Join-Path $smokeHome "app\launcher\sym.cmd"
$script:smokeFails = 0
Set-Content -Path $smokeReport -Value @() -Encoding UTF8

function Out-Smoke([string]$line) { Write-Host $line; Add-Content -Path $smokeReport -Value $line -Encoding UTF8 }
function Pass([string]$what) { Out-Smoke "PASS $what" }
function Fail([string]$what, [string]$detail = "") { $script:smokeFails++; Out-Smoke ("FAIL $what" + $(if ($detail) { ": $detail" } else { "" })) }
function Info([string]$what) { Out-Smoke "INFO $what" }
function Invoke-Installer {
  if ($env:SMOKE_VIA_NPM -eq "1") {
    # As someone with their own Node.js does: npm, global (the package under test, or the published one).
    $what = if ($env:SMOKE_PACKAGE) { "`"$($env:SMOKE_PACKAGE)`"" } else { "symbio" }
    $verb = if ($env:SYMBIO_UNINSTALL -eq "1") { "uninstall -g symbio" } else { "install -g $what" }
    cmd.exe /c "npm $verb --no-fund --no-audit --loglevel=error 2>&1" | Add-Content -Path (Join-Path $smokeDir "installer.log") -Encoding UTF8
    return $LASTEXITCODE -eq 0
  }
  $global:SymbioInstallOk = $false
  $text = if ($smokeInstaller -match '^https?://') { Invoke-RestMethod $smokeInstaller } else { Get-Content -Raw $smokeInstaller }
  $text | Invoke-Expression *>&1 | Out-String | Add-Content -Path (Join-Path $smokeDir "installer.log") -Encoding UTF8
  $ok = $global:SymbioInstallOk
  if ($ok -and $env:SMOKE_PACKAGE -and $env:SYMBIO_UNINSTALL -ne "1") {
    # With the installer's own Node.js and npm, into the folder it installed to.
    $env:Path = "$(Join-Path $smokeHome 'node');$env:Path"
    cmd.exe /c "`"$(Join-Path $smokeHome 'node\npm.cmd')`" install -g `"$($env:SMOKE_PACKAGE)`" --prefix `"$(Join-Path $smokeHome 'app')`" --no-fund --no-audit --no-update-notifier --loglevel=error 2>&1" | Add-Content -Path (Join-Path $smokeDir "installer.log") -Encoding UTF8
    $ok = $LASTEXITCODE -eq 0
  }
  $ok
}
function Invoke-Api([string]$method, [string]$path, $body = $null) {
  $req = @{ Method = $method; Uri = "$smokeBase$path"; UseBasicParsing = $true; Headers = @{ "x-symbio-token" = $script:smokeToken }; ContentType = "application/json" }
  if ($null -ne $body) { $req.Body = ($body | ConvertTo-Json -Depth 5 -Compress) }
  try {
    $r = Invoke-WebRequest @req
    @{ Status = [int]$r.StatusCode; Body = $r.Content }
  } catch {
    $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
    @{ Status = $code; Body = $_.ErrorDetails.Message }
  }
}
function Start-Symbio { & $smokeSym *>> (Join-Path $smokeDir "start.log"); Start-Sleep 5; $script:smokeToken = "$(Get-Content -Raw (Join-Path $smokeHome "ui-token") -ErrorAction SilentlyContinue)".Trim() }
function Stop-Symbio {
  & $smokeSym stop *> $null
  Start-Sleep 2
  if ((Invoke-Api GET "/runtime").Status -eq 0) { Pass "sym stop" } else { Fail "sym stop" "still answering" }
}

# An unexpected error is a FAIL with where it happened, and the test goes on (rather than ending
# with no result).
trap { Fail "smoke script" "$($_.Exception.Message) $($_.InvocationInfo.PositionMessage -replace '\s+', ' ')"; continue }

# A scenario prepares the machine first; what it sets (SYMBIO_HOME, the PATH, what to check) counts from here.
if ($env:SMOKE_SCENARIO) {
  Info "scenario: $($env:SMOKE_SCENARIO)"
  foreach ($part in "_common.ps1", "$($env:SMOKE_SCENARIO).ps1") {
    $file = Join-Path $smokeDir "scenarios\$part"
    if (Test-Path $file) { Get-Content -Raw -Encoding UTF8 $file | Invoke-Expression } else { Fail "scenario" "$file is missing" }
  }
  $smokeHome = if ($env:SYMBIO_HOME) { $env:SYMBIO_HOME } else { Join-Path $env:USERPROFILE ".symbio" }
  $smokeSym = if ($env:SMOKE_VIA_NPM -eq "1") { Join-Path $env:APPDATA "npm\sym.cmd" } else { Join-Path $smokeHome "app\launcher\sym.cmd" }
  $smokeRuntimes = if ($env:SMOKE_RUNTIMES -eq "none") { "" } elseif ($env:SMOKE_RUNTIMES) { $env:SMOKE_RUNTIMES } else { "opencode copilot" }
}

$os = Get-CimInstance Win32_OperatingSystem
Info "system: $($os.Caption) $($os.Version) ($env:PROCESSOR_ARCHITECTURE); PowerShell $($PSVersionTable.PSVersion)"
Info ("user: $env:USERNAME; execution policy: $(Get-ExecutionPolicy); installer: $smokeInstaller" + $(if ($env:SMOKE_PACKAGE) { "; package: $($env:SMOKE_PACKAGE)" } else { "" }))
foreach ($tool in "git", "node", "npm", "winget") {
  $found = Get-Command $tool -ErrorAction SilentlyContinue
  Info ("${tool}: " + $(if ($found) { $found.Source } else { "not installed" }))
}

# 1. Install, as `irm … | iex`.
$env:SYMBIO_NO_START = "1"
$installed = Invoke-Installer
if ($env:SMOKE_EXPECT_INSTALL_FAIL -eq "1") {
  # Offline: it can't work, so what matters is that it says why in words, and leaves nothing half-done.
  $said = Get-Content -Raw (Join-Path $smokeDir "installer.log") -ErrorAction SilentlyContinue
  Info ("installer said: " + (($said -split "`n" | Where-Object { $_.Trim() } | Select-Object -Last 4) -join " | "))
  if (-not $installed -and $said -match "couldn't reach the internet") { Pass "offline: the installer says why" } else { Fail "offline: the installer says why" "ok=$installed" }
  if (-not (Test-Path $smokeSym)) { Pass "offline: no half-installed Symbio" } else { Fail "offline: no half-installed Symbio" "$smokeSym exists" }
} elseif ($installed) { Pass "installer" } else { Fail "installer" "see installer.log" }
if ($env:SMOKE_VIA_NPM -ne "1" -and $env:SMOKE_EXPECT_INSTALL_FAIL -ne "1") {
  $nodeExe = Join-Path $smokeHome "node\node.exe"
  if (Test-Path $nodeExe) { Pass "private Node.js ($(& $nodeExe --version))" } else { Fail "private Node.js" "$nodeExe is missing" }
  if (Test-Path $smokeSym) { Pass "launcher" } else { Fail "launcher" "$smokeSym is missing" }
}
# Offline nothing was installed: what an install adds isn't looked for.
if ($env:SMOKE_EXPECT_INSTALL_FAIL -eq "1") { $env:SYMBIO_NO_PATH = "1"; $env:SYMBIO_NO_SHORTCUT = "1"; $env:SYMBIO_NO_GIT = "1" }
if ($env:SYMBIO_NO_PATH -ne "1") {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ";") -contains (Split-Path $smokeSym)) { Pass "sym on the user PATH (new terminals)" } else { Fail "sym on the user PATH" $userPath }
  Info "user PATH registry type: $((Get-Item "HKCU:\Environment").GetValueKind("Path"))"
}
if ($env:SYMBIO_NO_SHORTCUT -ne "1") {
  foreach ($lnk in (Join-Path ([Environment]::GetFolderPath("Programs")) "Symbio.lnk"), (Join-Path ([Environment]::GetFolderPath("Desktop")) "Symbio.lnk")) {
    if (Test-Path $lnk) { Pass "shortcut $(Split-Path -Leaf (Split-Path $lnk))\Symbio.lnk" } else { Fail "shortcut" "$lnk is missing" }
  }
}
if ($env:SYMBIO_NO_GIT -ne "1") {
  # Installed just now: this session's PATH doesn't have it yet.
  $gitExe = @((Get-Command git -ErrorAction SilentlyContinue).Source, "$env:ProgramFiles\Git\cmd\git.exe") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
  if ($gitExe) { Pass "git ($(& $gitExe --version))" } else { Fail "git" "not installed by the installer" }
}

# Windows PowerShell's default script policy (Restricted) refuses npm's npm.ps1, which comes first on the
# PATH: Symbio sets PSExecutionPolicyPreference=RemoteSigned for the processes it starts (machine.ts
# allowLocalScripts), so agents' `npm` works. Checked the way an agent's PowerShell inherits it.
$machinePolicy = "$(Get-ExecutionPolicy)"
if ($machinePolicy -in @("Restricted", "AllSigned", "Undefined") -and $env:SMOKE_EXPECT_INSTALL_FAIL -ne "1") {
  $npmCmd = if ($env:SMOKE_VIA_NPM -eq "1") { (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source } else { Join-Path $smokeHome "node\npm.cmd" }
  $npmPs1 = if ($npmCmd) { $npmCmd -replace '\.cmd$', '.ps1' } else { "" }
  if ($npmPs1 -and (Test-Path $npmPs1)) {
    $ps = { param($policy) $old = $env:PSExecutionPolicyPreference; $env:PSExecutionPolicyPreference = $policy; try { (powershell.exe -NoProfile -NonInteractive -Command "& '$npmPs1' --version" 2>&1 | Out-String).Trim() } finally { $env:PSExecutionPolicyPreference = $old } }
    $plain = & $ps ""
    $agents = & $ps "RemoteSigned"
    if ($plain -notmatch '^\d+\.\d+\.\d+$') { Pass "npm.ps1 refused by the default policy (what agents hit before)" } else { Info "npm.ps1 ran without Symbio's policy: $plain" }
    if ($agents -match '^\d+\.\d+\.\d+$') { Pass "agents' PowerShell runs npm.ps1 with Symbio's policy ($agents)" } else { Fail "agents' PowerShell runs npm.ps1 with Symbio's policy" (($agents -split "`n" | Select-Object -First 2) -join " | ") }
  } else { Info "no npm.ps1 next to $npmCmd" }
  if ($env:SMOKE_VIA_NPM -eq "1") {
    $symHere = Get-Command sym -ErrorAction SilentlyContinue | Select-Object -First 1
    Info "'sym' in Windows PowerShell resolves to $($symHere.Source) ($($symHere.CommandType)): the docs say to type sym.cmd, or allow scripts"
  }
}

if ($env:SMOKE_EXPECT_INSTALL_FAIL -ne "1" -and ($script:smokeFails -eq 0 -or (Test-Path $smokeSym))) {
  $version = & $smokeSym --version 2>&1
  if ($LASTEXITCODE -eq 0) { Pass "sym --version ($version)" } else { Fail "sym --version" "$version" }

  # 2. Start; the API answers, and only with the key.
  Start-Symbio
  if ($env:SMOKE_EXPECT_PORT_TAKEN -eq "1") {
    # Another program has the port: sym must say so (and not take it for a Symbio already running).
    $said = (Get-Content (Join-Path $smokeDir "start.log") -Raw -ErrorAction SilentlyContinue)
    if ($said -match "(?i)port $($env:SYMBIO_PORT).*(in use|busy|another program|taken)") { Pass "port taken: sym says so" } else { Fail "port taken: sym says so" (($said -split "`n" | Select-Object -Last 4) -join " | ") }
    # Then do what it suggests: start on another port.
    $env:SYMBIO_PORT = "4398"
    $script:smokeBase = "http://127.0.0.1:$($env:SYMBIO_PORT)/api"
    Start-Symbio
  }
  $script:smokeToken = ""
  $locked = Invoke-Api GET "/runtime"
  $script:smokeToken = "$(Get-Content -Raw (Join-Path $smokeHome "ui-token") -ErrorAction SilentlyContinue)".Trim()
  if ($locked.Status -eq 401) { Pass "Symbio answers, locked without the key" } else { Fail "Symbio answers" "HTTP $($locked.Status)" }
  $r = Invoke-Api GET "/runtime"
  if ($r.Status -eq 200) { Pass "API with the key" } else { Fail "API with the key" "HTTP $($r.Status) $($r.Body)" }
  $r = Invoke-Api GET "/setup"
  if ($r.Status -eq 200) { Info "setup: $($r.Body)" } else { Fail "GET /setup" "HTTP $($r.Status) $($r.Body)" }

  # 3. The vault (Windows Credential Manager).
  $r = Invoke-Api PUT "/notifications" @{ webhook = @{ url = "https://example.com/symbio-smoke" } }
  if ($r.Status -eq 200 -and ($r.Body | ConvertFrom-Json).secrets."webhook.url") { Pass "vault (a secret saved)" } else { Fail "vault (a secret saved)" "HTTP $($r.Status) $($r.Body)" }
  Info "vault key kept in: $((Invoke-Api GET '/vault').Body)"

  # 4. Runtimes downloaded by Symbio.
  foreach ($kind in ($smokeRuntimes -split " " | Where-Object { $_ })) {
    $r = Invoke-Api POST "/runtimes/$kind/install"
    if ($r.Status -ne 202) { Fail "install $kind" "HTTP $($r.Status) $($r.Body)"; continue }
    $waited = 0
    do {
      Start-Sleep 5; $waited += 5
      $view = ((Invoke-Api GET "/runtimes").Body | ConvertFrom-Json) | Where-Object { $_.kind -eq $kind }
    } while ($view.installing -and $waited -lt 600)
    if ($view.installed) { Pass "install $kind ($($view.installedVersion), ${waited}s)" }
    else { Fail "install $kind" $(if ($view.installError) { $view.installError } else { ($view.installLog | Select-Object -Last 3) -join " | " }) }
  }
  $views = (Invoke-Api GET "/runtimes").Body | ConvertFrom-Json
  Info ("runtimes: " + (($views | ForEach-Object { "$($_.kind)=$($_.state)" + $(if ($_.error) { " ($($_.error))" } else { "" }) }) -join ", "))

  # 4b. A runtime already on the computer (the scenario put it there): offered, and chosen.
  if ($env:SMOKE_COMPUTER) {
    $kind = $env:SMOKE_COMPUTER
    $expect = $env:SMOKE_COMPUTER_EXPECT
    $runtimeView = { ((Invoke-Api GET "/runtimes").Body | ConvertFrom-Json) | Where-Object { $_.kind -eq $kind } }
    # Its version is read in the background the first time it's listed.
    $waited = 0
    do { $view = & $runtimeView; if ($view.computer.version) { break }; Start-Sleep 2; $waited += 2 } while ($waited -lt 60)
    if (-not $view.computer) { Fail "computer's $kind offered" "not found on the PATH" }
    else {
      Info "computer's ${kind}: $($view.computer.path) $($view.computer.version)$(if ($view.computer.incompatible) { " (incompatible: $($view.computer.incompatible))" })"
      if ($env:SMOKE_COMPUTER_FORCE -eq "1") {
        # As a setting saved before Symbio checked versions.
        Set-Content (Join-Path $smokeHome "runtime-settings.json") "{ `"fromComputer`": { `"$kind`": true } }" -Encoding ASCII
        $set = @{ Status = 200; Body = "(written to runtime-settings.json)" }
      } else {
        $set = Invoke-Api PUT "/runtime/settings" @{ kind = $kind; fromComputer = $true }
      }
      Info "choosing it: HTTP $($set.Status) $($set.Body)"
      # Started as a project would (listing its models), then given time to come up (or fail).
      $models = Invoke-Api GET "/models?runtime=$kind"
      $waited = 0
      do { Start-Sleep 3; $waited += 3; $view = & $runtimeView } while ($view.state -ne "running" -and $waited -lt 90)
      Info "after starting: state=$($view.state) source=$($view.source) version=$($view.version) models HTTP $($models.Status)$(if ($view.error) { "; error: $($view.error)" })"
      switch ($expect) {
        "runs" { if ($view.state -eq "running" -and $view.source -eq "path") { Pass "computer's $kind runs" } else { Fail "computer's $kind runs" "state=$($view.state) source=$($view.source) $($view.error)" } }
        "refused" { if ($set.Status -eq 400 -and $set.Body -match "(?i)version|too old|needs") { Pass "computer's $kind refused, with the reason" } else { Fail "computer's $kind refused, with the reason" "HTTP $($set.Status), then state=$($view.state): $($view.error)" } }
        "own" { if ($view.state -eq "running" -and $view.source -eq "symbio") { Pass "an incompatible computer's ${kind}: Symbio's own runs instead" } else { Fail "an incompatible computer's ${kind}: Symbio's own runs instead" "state=$($view.state) source=$($view.source) $($view.error)" } }
      }
    }
  }
  Stop-Symbio

  # 5. Started again: the secret is still readable.
  Start-Symbio
  $r = Invoke-Api GET "/notifications"
  if ($r.Status -eq 200 -and ($r.Body | ConvertFrom-Json).secrets."webhook.url") { Pass "vault after a restart" } else { Fail "vault after a restart" "HTTP $($r.Status) $($r.Body)" }
  Stop-Symbio
  Get-Content (Join-Path $smokeHome "logs\symbio.log") -ErrorAction SilentlyContinue | Where-Object { $_ -match "error|warn" -and $_ -notmatch "^\s+at " } | Select-Object -Last 10 | ForEach-Object { Info "log: $_" }

  # 6. Defender: did it flag anything (the installer, Node.js, the runtimes)?
  try {
    $threats = @(Get-MpThreatDetection -ErrorAction Stop)
    if ($threats.Count -eq 0) { Pass "Defender flagged nothing" } else { Fail "Defender" (($threats | ForEach-Object { ($_.Resources -join ", ") }) -join "; ") }
  } catch { Info "Defender: couldn't ask ($($_.Exception.Message))" }

  # 7. Running the installer again updates in place; then uninstall.
  if ($env:SMOKE_UPDATE_RUNNING -eq "1") {
    # As most updates happen now (Symbio keeps running in the background): the line run again while it runs,
    # starting it as usual at the end.
    Start-Symbio
    Remove-Item Env:\SYMBIO_NO_START
    $ok = Invoke-Installer
    $env:SYMBIO_NO_START = "1"
    if ($ok) { Pass "installer again while Symbio runs" } else { Fail "installer again while Symbio runs" "see installer.log" }
    $waited = 0
    do { Start-Sleep 3; $waited += 3; $script:smokeToken = "$(Get-Content -Raw (Join-Path $smokeHome "ui-token") -ErrorAction SilentlyContinue)".Trim(); $r = Invoke-Api GET "/runtime" } while ($r.Status -ne 200 -and $waited -lt 60)
    if ($r.Status -eq 200) { Pass "Symbio running again after the update" } else { Fail "Symbio running again after the update" "HTTP $($r.Status)" }
    Stop-Symbio
  } elseif (Invoke-Installer) { Pass "installer again (in place)" } else { Fail "installer again" "see installer.log" }
}
if ($env:SMOKE_KEEP -ne "1" -and $env:SMOKE_EXPECT_INSTALL_FAIL -ne "1") {
  $env:SYMBIO_UNINSTALL = "1"
  $ok = Invoke-Installer
  Remove-Item Env:\SYMBIO_UNINSTALL
  if ($env:SMOKE_VIA_NPM -eq "1") { if ($ok -and -not (Test-Path $smokeSym)) { Pass "uninstall (npm)" } else { Fail "uninstall (npm)" "see installer.log" } }
  elseif ($ok -and -not (Test-Path (Join-Path $smokeHome "app")) -and -not (Test-Path (Join-Path $smokeHome "node"))) { Pass "uninstall" } else { Fail "uninstall" "see installer.log" }
  if ($env:SYMBIO_NO_PATH -ne "1") {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (($userPath -split ";") -contains (Split-Path $smokeSym)) { Fail "uninstall cleans the PATH" } else { Pass "uninstall cleans the PATH" }
  }
}
# Symbio's log, next to the report (the machine may be gone after this).
Copy-Item (Join-Path $smokeHome "logs\symbio.log") (Join-Path $smokeDir "symbio.log") -ErrorAction SilentlyContinue
# The vault key the test made (its own entry, see above).
if ($env:SMOKE_KEEP -ne "1") { cmdkey.exe "/delete:vault-master-key.$($env:SYMBIO_KEYRING_SERVICE)" *> $null }
Out-Smoke "RESULT $($script:smokeFails) failed"
Set-Content -Path (Join-Path $smokeDir "done") -Value $script:smokeFails
