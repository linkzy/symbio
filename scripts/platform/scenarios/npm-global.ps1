# Someone with their own Node.js who installs the way npm packages are: npm install -g symbio, then
# sym. No installer: no private Node.js, shortcuts or git from Symbio.
Add-Node 22
$env:SMOKE_VIA_NPM = "1"
$env:SYMBIO_NO_PATH = "1"
$env:SYMBIO_NO_SHORTCUT = "1"
$env:SYMBIO_NO_GIT = "1"
$env:SMOKE_RUNTIMES = "opencode"
