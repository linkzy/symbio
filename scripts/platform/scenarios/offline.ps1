# sandbox: no-network
# No internet (an office behind a proxy, a laptop offline): the installer can't download Node.js. It
# must say why in words and leave nothing half-installed.
$env:SMOKE_EXPECT_INSTALL_FAIL = "1"
$env:SMOKE_RUNTIMES = "none"
