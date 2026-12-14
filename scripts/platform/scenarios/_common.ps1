# Shared by the scenarios: a Node.js of a given major, unzipped (no installer, like a portable or
# nvm one) into C:\tools and put first on the user's PATH and this session's.
function Add-Node([string]$major) {
  $index = Invoke-RestMethod https://nodejs.org/dist/index.json
  $v = ($index | Where-Object { $_.version -like "v$major.*" } | Select-Object -First 1).version
  $zip = Join-Path $env:TEMP "node-$v.zip"
  Invoke-WebRequest "https://nodejs.org/dist/$v/node-$v-win-x64.zip" -OutFile $zip -UseBasicParsing
  Expand-Archive $zip C:\tools -Force
  $dir = "C:\tools\node-$v-win-x64"
  # npm's global folder, as a fresh Node.js on Windows has it.
  $npmGlobal = Join-Path $env:APPDATA "npm"
  New-Item -ItemType Directory -Force $npmGlobal | Out-Null
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  [Environment]::SetEnvironmentVariable("Path", "$dir;$npmGlobal;$userPath", "User")
  $env:Path = "$dir;$npmGlobal;$env:Path"
  & "$dir\npm.cmd" config set prefix $npmGlobal | Out-Null
  Info "prepared: Node.js $v on the PATH ($dir)"
}
function Npm-Global([string]$what) {
  $out = cmd.exe /c "npm install -g $what --no-fund --no-audit --loglevel=error 2>&1"
  if ($LASTEXITCODE -ne 0) { Fail "prepare: npm install -g $what" ($out -join " | ") } else { Info "prepared: npm install -g $what" }
}
