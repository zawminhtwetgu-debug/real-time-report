# Start MBCCS Dashboard silently in background
$ProjectDir = "C:\Users\User\Desktop\Real Time Report - Copy"
$LogFile = Join-Path $ProjectDir "logs\mbccs.log"

if (-not (Test-Path (Join-Path $ProjectDir "logs"))) {
    New-Item -ItemType Directory -Path (Join-Path $ProjectDir "logs") -Force | Out-Null
}

$timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
"[$timestamp] Starting MBCCS Dashboard on port 3001" | Out-File -FilePath $LogFile -Encoding UTF8

$serverJs = Join-Path $ProjectDir "mbccs-server.js"

Start-Process -NoNewWindow -FilePath "node" -ArgumentList "`"$serverJs`"" `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $LogFile `
    -WorkingDirectory $ProjectDir

Write-Host "MBCCS Dashboard started on http://localhost:3001"
Write-Host "Log file: $LogFile"
