$projDir = "C:\Users\User\Desktop\Real Time Report - Copy"
$logDir = Join-Path $projDir "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$outFile = Join-Path $logDir "server.log"
$errFile = Join-Path $logDir "server_err.log"
Start-Process -NoNewWindow -FilePath "node" -ArgumentList "`"$projDir\server.js`"" -RedirectStandardOutput $outFile -RedirectStandardError $errFile
Write-Output "Server started."
