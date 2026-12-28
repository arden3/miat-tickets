# MIAT seat bot — handover

Last updated: 2026-12-21 (Monday). Read this first; everything a new session needs is here.

## What this is

`reserve.js` is a Playwright bot for **ot.miat.com** (Oyu Tolgoi online check-in, flight KHB → UBN, operated by MIAT). Registration opens at an unannounced time on Mondays, roughly 16:00 Ulaanbaatar time, and the good seats go within minutes. The bot polls the login until the site opens, then books the first free business-class seat and completes the registration.

The site is **geofenced to Mongolia**. GitHub-hosted runners and any cloud host outside Mongolia cannot reach it, so the bot must run on a machine in Mongolia.

## Current state (2026-12-21, ~09:00 local)

- **Last Monday (Dec 14) worked.** The desktop ran 15:00 to 16:05, made 51 login attempts, the site opened at 16:05, and the bot booked **seat 2A** on attempt #51. The fixes below are therefore proven on the real site.
- The Dec 14 win ran Antigravity's commits `2a61848` and `5af426a`, pushed at 14:51 and 15:00 that day. They are the proven baseline.
- **The machines alternate weeks.** The user is on site with the laptop one week and at home with the desktop the next, and only one machine books each Monday:
  - **Laptop:** every 2 weeks from **2026-12-21** (Dec 21, Jan 4, Jan 18, …). Set on 2026-12-21.
  - **Desktop:** every 2 weeks from **2026-12-28** (Dec 28, Jan 11, …). **Not set up yet.** The desktop was off at home on Dec 21. When the user is next at home, run `git pull`, then `powershell -ExecutionPolicy Bypass -File .\setup_task.ps1 -WeeksInterval 2 -FirstRun 2026-12-28`, before Dec 28 14:00. Until then it still runs every Monday.
- The repo is in sync with GitHub (HEAD `0088e0f`, the desktop's last status push). Working tree is clean apart from three untracked files (see "Loose ends").

## How a run works

1. Task Scheduler runs `run_reserve.ps1`, which keeps Windows awake and runs `node reserve.js --schedule --stop-at 18:00`, logging to `logs\run-YYYY-MM-DD.log`.
2. `reserve.js` logs in every N seconds (`intervalForNow()`): **300 s before 15:00, 120 s from 15:00, 60 s from 15:30, 15 s from 15:55, 10 s from 16:15, 60 s from 17:00**, with small jitter and a 5 s floor. Each attempt itself takes about 4–7 s. A "flashed" or error result retries after 15 s, or sooner if the current interval is shorter.
3. `tryLogin()` only counts the seat map as open if it **stays up for 4 s** (`STABLE_MS`). Near opening, the site flashes the seat map for about 0.5 s and then bounces back to the login page with "Online check-in is not available yet". Without this check the bot thought it had opened and failed (see "What went wrong on Dec 7").
4. `runSeatMap()` tries seats in this order: 3F, 3A, 2F, 2A, 1F, 3D, 3C, 2D, 2C, 1D, 1A, 1C (business class; order set by the user on 2026-12-28). For each: click the seat, Register, tick the dangerous-goods box, Continue, then press "No" on the luggage question. Success is only declared when the resulting page shows a BOARDING PASS containing that seat.
5. After every attempt the bot writes `docs/status.json` and runs `git add / commit / push`. GitHub Pages serves `docs/index.html`, which reads that file, at https://arden3.github.io/miat-tickets/. Pages lags a minute or two behind each push.
6. The bot also serves the same dashboard on `http://localhost:3000` (and the LAN IP), with no delay.

Exit codes: 0 booked, 2 no business-class seat free, 3 already registered / unexpected page, 4 stop time (18:00) reached, 1 gave up or exited without booking.

Flags: `--once` (single attempt), `--dry-run` (stops before the final "No"), `--seats 6F,7A` (override priority list), `--headed`, `--schedule`, `--stop-at HH:MM`, `--interval`, `--port`.

## Setting up a machine

Needs Windows, Node 20+, Git, Microsoft Edge, and a Mongolian IP.

```
git clone https://github.com/arden3/miat-tickets.git
cd miat-tickets
npm ci
copy .env.example .env        # then fill in MIAT_USER and MIAT_SAP
powershell -ExecutionPolicy Bypass -File .\setup_task.ps1
```

- Set the Windows time zone to **Ulaanbaatar (UTC+8)**. The schedule and the 18:00 stop use local time. `setup_task.ps1` warns if it is wrong.
- Set the git identity once (`git config user.name` / `user.email`) and sign in to GitHub once by hand, or status pushes fail silently.
- `.env` is gitignored. Credentials live only there.
- The task runs only while the user is **signed in** (a locked screen is fine). A task can wake a machine from sleep or hibernate, **not** from a full shutdown. For a week-long absence use hibernate, or BIOS auto-power-on at about 13:45 plus Windows auto-login.
- Quick check without waiting a week: `Start-ScheduledTask 'MIAT Seat Reservation'`, then read the log for `login attempt #1...` and `registration not open yet`. Stop it before the site opens (before about 15:50) so two machines never run at once.

## Monday checklist

1. This week's machine (laptop on the Dec 21 / Jan 4 cycle, desktop on the Dec 28 / Jan 11 cycle) is on AC power, lid open, signed in, on a Mongolian connection, time zone UTC+8, task enabled. The laptop's wake timers are off on battery.
2. The other machine is off, or its task is on the opposite week.
3. Around 14:10, confirm `logs\run-<today>.log` on the desktop shows login attempts, and that the dashboard or `git log origin/master` shows fresh status commits.
4. If the bot is not running, start it by running the scheduled task. Do not start it with `Start-Process` (see below).

## What went wrong on Dec 7 (and what was fixed)

- The scheduled run hit the flashed-map bug: the bot saw the seat map for half a second, clicked every seat, got bounced, failed all three sweeps and exited "no seats available" at 15:42. Fixed by the 4 s stability check, and by making failed sweeps keep polling instead of exiting (`gave-up` / `lost-session` results).
- Popup waits raised from 5 s to 10 s.
- `run_reserve.ps1` threw on `SetThreadExecutionState(0x80000001)` because PowerShell 5.1 reads the hex literal as a negative Int32. The P/Invoke parameter is now declared `int`.
- Runs I started by hand with `Start-Process` died silently within minutes, three times. Cause **never found**. Runs launched by Task Scheduler lasted. Always launch through the scheduler.

## Gotchas

- **One online check-in per day.** The site's cancel dialog says "You cannot check-in online twice today!". Cancelling a booking forfeits the online route for that day, so never cancel to rebook; moving seats means the airport counter.
- A test booking is a real booking. Use `--dry-run` for tests.
- Emergency-exit rows 12 and 13 show as available window seats. They have eligibility rules, so the bot never picks them.
- The dashboard text "18:00 limit" and the schedule phases (`PHASES` and the `ph0`–`ph5` boxes) are hard-coded in `docs/index.html`; change them together with `intervalForNow()`.
- The task has `StartWhenAvailable`. If a machine is off at 14:00 on its own week and is switched on later, the task starts late and polls until 18:00 that day. If the run starts after 18:00, it exits at once.
- Logs show mojibake for Mongolian text (PowerShell piping encoding). Cosmetic; the English half of each site message is readable.
- `.github/workflows/reserve.yml` is manual-dispatch only and targets a self-hosted runner. It is not used.

## Open items

- **No heartbeat or alert.** If the bot dies quietly nothing tells the user. Idea: alert when `docs/status.json` has not updated for more than 2 minutes during the 14:00–18:00 window.
- `pushStatus()` swallows git errors, so a broken push (identity, credentials, non-fast-forward) is invisible. Write push errors to the log.
- Unexplained silent exits of hand-started runs (above).
- After a successful booking the bot exits; nothing stops the other machine's task from running the same Monday, and the "already registered" path (exit 3) is handled roughly.

## Loose ends in the working tree (untracked, not committed)

- `run_miat.ps1`: legacy launcher with the **SAP ID hard-coded**. Do not commit it. Delete it, or move the values into `.env`.
- `login_notify.py` (committed): legacy login-only checker that also writes `STATUS.md`.
- `STATUS.md`, `login_failure.png`: generated by that legacy script, stale since Nov 9. The screenshot may show a filled-in login form. Safe to delete.

## Files

| File | Purpose |
|---|---|
| `reserve.js` | The bot |
| `run_reserve.ps1` | Task Scheduler entry point (keep-awake, logging) |
| `setup_task.ps1` | One-time scheduled-task setup for a new machine |
| `docs/index.html`, `docs/status.json` | Dashboard and the data it reads |
| `.env.example` | Credential template (real `.env` is gitignored) |
| `login_notify.py` | Legacy login checker |
| `.github/workflows/reserve.yml` | Unused manual workflow |
