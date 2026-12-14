# Runs windows-sandbox.ps1 once per scenario (scenarios/*.ps1), one Sandbox after the other (Windows
# runs one at a time), and prints a table of what passed and failed in each. See docs/platform-testing.md.
#
#   pwsh scripts/platform/windows-scenarios.ps1                         # every scenario, published Symbio
#   pwsh scripts/platform/windows-scenarios.ps1 -Package $env:TEMP\symbio-0.48.0.tgz
#   pwsh scripts/platform/windows-scenarios.ps1 -Only opencode-v1,opencode-v2
param(
  [string[]]$Only = @(),
  [string]$Package = "",
  [string]$Installer = "",
  [int]$TimeoutMinutes = 40
)
$here = $PSScriptRoot
$names = Get-ChildItem (Join-Path $here "scenarios") -Filter "*.ps1" | Where-Object { -not $_.Name.StartsWith("_") } | ForEach-Object { $_.BaseName }
# "a,b" arrives as one string through pwsh -File.
$Only = @($Only | ForEach-Object { $_ -split "," } | Where-Object { $_ })
if ($Only.Count) { $names = $names | Where-Object { $Only -contains $_ } }
$rows = @()
foreach ($name in $names) {
  Write-Host "`n=== $name" -ForegroundColor Cyan
  $params = @{ Scenario = $name; TimeoutMinutes = $TimeoutMinutes; Runtimes = "" }
  if ($Package) { $params.Package = $Package }
  if ($Installer) { $params.Installer = $Installer }
  # A scenario can ask for a Sandbox without network ("# sandbox: no-network" in its first lines).
  if ((Get-Content (Join-Path $here "scenarios\$name.ps1") -TotalCount 3) -match "^# sandbox: no-network") { $params.NoNetwork = $true }
  $output = & (Join-Path $here "windows-sandbox.ps1") @params 6>&1 | ForEach-Object { "$_" }
  $output | ForEach-Object { Write-Host $_ }
  $report = ($output | Select-String "^Report: (.+)$").Matches.Groups[1].Value
  $lines = if ($report -and (Test-Path $report)) { Get-Content $report } else { @() }
  $fails = @($lines | Where-Object { $_ -match "^(FAIL|TIMEOUT)" })
  $rows += [pscustomobject]@{ Scenario = $name; Result = $(if ($fails.Count) { "FAIL ($($fails.Count))" } else { "pass" }); Failed = ($fails | ForEach-Object { ($_ -replace "^FAIL ", "").Substring(0, [Math]::Min(110, ($_ -replace "^FAIL ", "").Length)) }) -join " / "; Report = $report }
}
Write-Host "`n=== Scenarios" -ForegroundColor Cyan
$rows | Format-Table -AutoSize -Wrap Scenario, Result, Failed | Out-String -Width 220 | Write-Host
$rows | ForEach-Object { "$($_.Scenario): $($_.Report)" } | Write-Host
exit ($rows | Where-Object { $_.Result -ne "pass" }).Count
