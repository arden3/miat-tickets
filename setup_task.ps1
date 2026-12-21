# One-time setup on a new Windows machine: registers the Monday 14:00 Task Scheduler job
# that runs run_reserve.ps1. Run from the repo folder after `npm ci` and creating .env.
#
# Alternating machines (one books on even weeks, the other on odd weeks):
#   laptop : .\setup_task.ps1 -WeeksInterval 2 -FirstRun 2026-12-21
#   desktop: .\setup_task.ps1 -WeeksInterval 2 -FirstRun 2026-12-28
# -FirstRun must be a Monday; it fixes which weeks this machine runs.
param(
  [string]$TaskName = 'MIAT Seat Reservation',
  [int]$WeeksInterval = 1,
  [datetime]$FirstRun = (Get-Date).Date
)
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js not found on PATH - install Node 20+ first.' }
if (-not (Test-Path (Join-Path $dir '.env'))) { throw '.env missing - copy .env.example to .env and fill in MIAT_USER / MIAT_SAP.' }
if (-not (Test-Path (Join-Path $dir 'node_modules\playwright'))) { throw "Run 'npm ci' in $dir first." }
$edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ }
if (-not $edge) { Write-Warning 'Microsoft Edge not found; the bot will fall back to Chrome/Chromium.' }
if ((Get-TimeZone).BaseUtcOffset.TotalHours -ne 8) { Write-Warning "Time zone is $((Get-TimeZone).Id), not UTC+8 (Ulaanbaatar). The bot's schedule uses local time - fix the Windows time zone." }

$action    = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$dir\run_reserve.ps1`"" -WorkingDirectory $dir
if ($WeeksInterval -gt 1 -and $FirstRun.DayOfWeek -ne 'Monday') { throw "-FirstRun $($FirstRun.ToString('yyyy-MM-dd')) is a $($FirstRun.DayOfWeek), not a Monday." }
$trigger   = New-ScheduledTaskTrigger -Weekly -WeeksInterval $WeeksInterval -DaysOfWeek Monday -At $FirstRun.Date.AddHours(14)
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 4 -Minutes 30)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
$i = $t | Get-ScheduledTaskInfo
"Registered '$TaskName' - every $WeeksInterval week(s) on Monday 14:00, next run: $($i.NextRunTime)  (runs only while $env:USERNAME is signed in)"
