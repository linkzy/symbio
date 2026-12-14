# Updating as most people will: the line run again while Symbio runs in the background (on by
# default). The installer stops it, updates, and starts it again.
$env:SMOKE_UPDATE_RUNNING = "1"
$env:SMOKE_RUNTIMES = "none"
