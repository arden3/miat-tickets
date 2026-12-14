"""Open a site headlessly, log in, and play a sound on success.

Credentials come from environment variables (never hard-code them):
    SITE_USER, SITE_PASS

Example:
    $env:SITE_USER = "me"; $env:SITE_PASS = "secret"
    py login_notify.py https://example.com/login `
        --user-selector "#username" --pass-selector "#password" `
        --submit-selector "button[type=submit]" `
        --success-selector "#logout"

Success is decided by --success-selector (an element that only appears when
logged in) and/or --success-url (substring the URL must contain afterwards).
"""
import argparse
import os
import sys
import time

from playwright.sync_api import TimeoutError as PWTimeout
from playwright.sync_api import sync_playwright

try:
    import winsound
except ImportError:  # non-Windows fallback
    winsound = None


def beep(ok: bool) -> None:
    if winsound is None:
        print("\a", end="", flush=True)
        return
    if ok:  # rising triple beep
        for freq in (800, 1000, 1300):
            winsound.Beep(freq, 180)
    else:  # low long beep
        winsound.Beep(300, 800)


def site_message(page) -> str:
    """Message the site shows via showToast("...") in an inline script, if any.
    Only <script> bodies are searched, so the static onclick="showToast('invalid
    firstname')" help icons on the form are ignored."""
    import re
    html = page.content()
    msgs = []
    for body in re.findall(r"<script[^>]*>(.*?)</script>", html, re.S):
        msgs += [m[1] for m in re.findall(r"""showToast\((["'])(.*?)\1\)""", body, re.S)]
    return " / ".join(m.strip() for m in msgs)


def write_status(path: str, ok: bool, detail: str) -> None:
    """Rewrite STATUS.md: latest result on top, plus a rolling history (last 50)."""
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"| {now} | {'✅ SUCCESS' if ok else '❌ FAILED'} | {detail.replace('|', '/')} |"
    history = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            history = [l.rstrip("\n") for l in f if l.startswith("| 20")]
    history = ([line] + history)[:50]
    head = "# ✅ LOGIN OK" if ok else "# ❌ LOGIN FAILED"
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"{head}\n\nLast attempt: **{now}**\n\n{detail}\n\n## History\n\n"
                "| Time | Result | Detail |\n|---|---|---|\n" + "\n".join(history) + "\n")


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("url", help="login page URL")
    p.add_argument("--user-selector", default="input[name=username], input[type=email], #username")
    p.add_argument("--pass-selector", default="input[type=password]")
    p.add_argument("--submit-selector", default="button[type=submit], input[type=submit]")
    p.add_argument("--success-selector", help="element visible only when logged in")
    p.add_argument("--success-url", help="substring expected in URL after login")
    p.add_argument("--fail-text", help="text that, if present after submit, means failure")
    p.add_argument("--status-file", default="STATUS.md", help="markdown file updated each run")
    p.add_argument("--timeout",type=int, default=15, help="seconds to wait for success")
    p.add_argument("--channel", default="msedge",
                   help="installed browser to use: msedge, chrome, or '' for Playwright's Chromium")
    p.add_argument("--headed",action="store_true", help="show the browser (debugging)")
    p.add_argument("--save-state", help="save cookies/session to this JSON file on success")
    p.add_argument("--interval", type=int, default=0,
                   help="retry every N seconds until success (0 = try once)")
    p.add_argument("--step-every", type=int, default=0,
                   help="every N seconds of running, shorten the interval by --step (0 = never)")
    p.add_argument("--step", type=int, default=60, help="seconds to subtract at each step")
    p.add_argument("--min-interval", type=int, default=60, help="never retry faster than this")
    args = p.parse_args()

    user, pw = os.environ.get("SITE_USER"), os.environ.get("SITE_PASS")
    if not user or not pw:
        print("Set SITE_USER and SITE_PASS environment variables.", file=sys.stderr)
        return 2

    started = time.time()

    def current_interval() -> int:
        if not args.step_every:
            return args.interval
        steps = int((time.time() - started) // args.step_every)
        return max(args.min_interval, args.interval - steps * args.step)

    attempt_no = 0
    while True:
        attempt_no += 1
        ok, detail = attempt(args, user, pw)
        stamp = time.strftime("%H:%M:%S")
        print(f"[{stamp}] attempt {attempt_no}: {'SUCCESS' if ok else 'FAILED'} - {detail}", flush=True)
        if ok or not args.interval:
            write_status(args.status_file, ok, detail)
            beep(ok)
            return 0 if ok else 1
        # Retrying: stay quiet (no beep), but keep STATUS.md current.
        wait = current_interval()
        write_status(args.status_file, ok,
                     f"attempt {attempt_no}; retrying in {wait}s. {detail}")
        time.sleep(wait)


def attempt(args, user: str, pw: str):
    """One login try. Returns (ok, detail)."""
    ms = args.timeout * 1000
    ok = False
    detail = ""
    with sync_playwright() as pw_:
        browser = pw_.chromium.launch(headless=not args.headed, channel=args.channel or None)
        ctx = browser.new_context()
        page = ctx.new_page()
        try:
            page.goto(args.url, wait_until="domcontentloaded", timeout=ms)
            page.fill(args.user_selector, user, timeout=ms)
            page.fill(args.pass_selector, pw, timeout=ms)
            page.click(args.submit_selector, timeout=ms)

            if args.success_url:
                page.wait_for_url(f"**{args.success_url}**", timeout=ms)
            if args.success_selector:
                page.wait_for_selector(args.success_selector, state="visible", timeout=ms)
            if not (args.success_url or args.success_selector):
                # No explicit criteria: success = the login form went away.
                # Poll so a rejection (form still there + site message) is
                # reported immediately instead of after the full timeout.
                deadline = time.time() + args.timeout
                while True:
                    time.sleep(0.5)
                    try:
                        msg = site_message(page)
                        form_gone = page.query_selector(args.pass_selector) is None
                    except Exception:  # page mid-navigation
                        continue
                    if form_gone:
                        break
                    if msg:
                        raise RuntimeError(f"Site says: {msg}")
                    if time.time() > deadline:
                        raise RuntimeError("login form still showing, no message from site")
            if args.fail_text and args.fail_text.lower() in page.content().lower():
                raise RuntimeError(f"page contains failure text {args.fail_text!r}")
            msg = site_message(page)
            detail = f"landed on {page.url}" + (f" - site says: {msg}" if msg else "")
            ok = True
            if args.save_state:
                ctx.storage_state(path=args.save_state)
        except Exception as e:  # timeouts, network errors, etc. - never kill the retry loop
            detail = f"{type(e).__name__}: {str(e).splitlines()[0] if str(e) else ''}"
            try:
                page.screenshot(path="login_failure.png")
                detail += " (screenshot: login_failure.png)"
            except Exception:
                pass
        finally:
            browser.close()

    return ok, detail


if __name__ == "__main__":
    sys.exit(main())
