# OpenCode 1.x on the PATH, and Symbio's own OpenCode installed too, with the computer's copy
# chosen anyway (as a setting saved before this check existed): Symbio runs its own instead.
Add-Node 22
Npm-Global "opencode-ai@1"
$env:SMOKE_COMPUTER = "opencode"
$env:SMOKE_COMPUTER_EXPECT = "own"
$env:SMOKE_COMPUTER_FORCE = "1"
$env:SMOKE_RUNTIMES = "opencode"
