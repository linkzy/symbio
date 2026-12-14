# A home folder with spaces and accents (like C:\Users\José Antônio): Symbio's folder there.
$env:SYMBIO_HOME = "C:\Users\Public\Área de Trabalho\José Antônio\.symbio"
New-Item -ItemType Directory -Force (Split-Path $env:SYMBIO_HOME) | Out-Null
Info "prepared: SYMBIO_HOME = $($env:SYMBIO_HOME)"
$env:SMOKE_RUNTIMES = "opencode"
