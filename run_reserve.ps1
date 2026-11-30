# Launched by Task Scheduler every Monday 15:00. Runs the seat bot with the
# time-of-day interval schedule and gives up at 18:00. Output goes to logs\.
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot
# Prevent the laptop from sleeping while the bot runs (a running task alone does not).
Add-Type -Namespace Win32 -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[void][Win32.Power]::SetThreadExecutionState(0x80000001)  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
New-Item -ItemType Directory -Force -Path logs | Out-Null
$log = Join-Path 'logs' ("run-{0:yyyy-MM-dd}.log" -f (Get-Date))
$node = (Get-Command node -ErrorAction Stop).Source
"=== started {0} ===" -f (Get-Date) | Out-File -FilePath $log -Append -Encoding utf8
& $node reserve.js --schedule --stop-at 18:00 2>&1 | Out-File -FilePath $log -Append -Encoding utf8
"=== exited {0} code {1} ===" -f (Get-Date), $LASTEXITCODE | Out-File -FilePath $log -Append -Encoding utf8
exit $LASTEXITCODE
