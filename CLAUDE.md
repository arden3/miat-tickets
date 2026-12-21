# MIAT seat bot

Read `HANDOVER.md` first. It has the current state, how the bot works, the Monday checklist, and the known gotchas.

Rules for this repo:
- Never commit `.env` or `run_miat.ps1` (credentials). Never print credentials in output or docs.
- A booking is real and only one online check-in is allowed per day. Never cancel one, and use `--dry-run` for tests.
- The site is geofenced to Mongolia, so the bot only runs on the user's Windows machines. Do not propose cloud hosting.
- Launch real runs through Task Scheduler, not `Start-Process`. After any restart, check the node process and the log tail, not just the dashboard.
