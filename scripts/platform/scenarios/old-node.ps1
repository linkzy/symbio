# An older Node.js already on the PATH (18): the installer must use its own, and `sym` must not
# start with the old one.
Add-Node 18
$env:SMOKE_RUNTIMES = "opencode"
