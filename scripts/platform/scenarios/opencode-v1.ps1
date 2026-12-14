# Someone who already uses OpenCode, installed the way older guides and Windows package managers
# give it: OpenCode 1.x (the "opencode-ai" npm package), on the PATH before Symbio. Symbio finds it
# and offers it on the first screen. Symbio needs OpenCode 2: it must say so, not try and fail.
Add-Node 22
Npm-Global "opencode-ai@1"
$env:SMOKE_COMPUTER = "opencode"
$env:SMOKE_COMPUTER_EXPECT = "refused"
$env:SMOKE_RUNTIMES = "none"
