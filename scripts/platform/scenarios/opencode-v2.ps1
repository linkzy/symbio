# Someone with the current OpenCode (npm install -g @opencode/cli, the newest): Symbio runs it as it is.
Add-Node 22
Npm-Global "@opencode/cli"
$env:SMOKE_COMPUTER = "opencode"
$env:SMOKE_COMPUTER_EXPECT = "runs"
$env:SMOKE_RUNTIMES = "none"
