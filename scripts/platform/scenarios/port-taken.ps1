# Another program already listens on Symbio's port: `sym` must say so, not hang or open it.
$port = if ($env:SYMBIO_PORT) { $env:SYMBIO_PORT } else { "4399" }
# Encoded, so no quoting can break it on the way to the other PowerShell.
$listener = @"
`$l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
`$l.Start()
while (`$true) {
  `$c = `$l.AcceptTcpClient()
  `$b = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 200 OK``r``nContent-Length: 2``r``nConnection: close``r``n``r``nok")
  `$c.GetStream().Write(`$b, 0, `$b.Length)
  `$c.Close()
}
"@
$encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($listener))
Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile", "-EncodedCommand", $encoded
Start-Sleep 3
$taken = Test-NetConnection 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue
Info "prepared: another program listening on port $port ($taken)"
$env:SMOKE_EXPECT_PORT_TAKEN = "1"
