#!/usr/bin/env node
/**
 * MIAT / Oyu Tolgoi (ot.miat.com) seat reservation bot.
 *
 *  1. Tries to log in every ~3 minutes until registration opens (login form
 *     is rejected until then).
 *  2. Once the seat map loads, clicks the first selectable seat from the
 *     priority list (business class, window seats first).
 *  3. Register  ->  tick the dangerous-goods checkbox + Continue
 *             ->  luggage question: press "No"  (this completes registration).
 *
 * Usage:
 *   node reserve.js                      # real run, headless
 *   node reserve.js --headed             # watch it work
 *   node reserve.js --dry-run --seats 6A # test: stops on the luggage popup, does NOT press No
 *   node reserve.js --once               # single login attempt, no waiting loop
 *
 * Options:
 *   --user "Munkh-Erdene"    (or env MIAT_USER)
 *   --sap  9523546           (or env MIAT_SAP)
 *   --interval 180           seconds between login attempts (default 180, +-10 s jitter)
 *   --seats 1A,1F,...        override the seat priority list
 *   --dry-run                go through every step except the final "No" click
 *   --headed                 show the browser window
 *   --browser msedge|chrome|chromium   (default msedge, falls back to the others)
 *   --max-hours 48           give up after this long (default 48)
 *   --schedule               interval by time of day: 5 min until 15:00, 2 min until 15:30, 1 min until 16:00, 30 s after
 *   --stop-at 18:00          give up at this local time today (exit code 4)
 */
const { chromium } = require('playwright');
const { execFile, execFileSync } = require('child_process');
const { networkInterfaces } = require('os');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- config ----
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const BASE = 'https://ot.miat.com';
// Load a local .env file if present (never committed — see .gitignore)
(function loadEnv() {
  const envFile = path.join(__dirname, '.env');
  try {
    fs.readFileSync(envFile, 'utf8').split(/\r?\n/).forEach((line) => {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    });
  } catch {}
})();

const USER = opt('user', process.env.MIAT_USER || '');
const SAP  = opt('sap',  process.env.MIAT_SAP  || '');
if (!USER || !SAP) {
  console.error('ERROR: credentials not set. Add MIAT_USER and MIAT_SAP to .env or pass --user / --sap.');
  process.exit(1);
}
const INTERVAL_S = Number(opt('interval', 180));
const MAX_HOURS = Number(opt('max-hours', 48));
const STOP_AT = opt('stop-at', ''); // "HH:MM" local time today, e.g. 18:00
const SCHEDULE = flag('schedule'); // time-of-day dependent interval (see intervalForNow)

/**
 * --schedule mode (local time):
 *   before 15:00 -> 300 s,   15:00-15:30 -> 120 s,   15:30-16:00 -> 60 s,   16:00 onward -> 30 s
 */
function intervalForNow(d = new Date()) {
  const m = d.getHours() * 60 + d.getMinutes();
  if (m >= 16 * 60) return 30;
  if (m >= 15 * 60 + 30) return 60;
  if (m >= 15 * 60) return 120;
  return 300;
}

/** Today's HH:MM as an epoch ms (null if unset/invalid). */
function stopTime() {
  const mt = /^(\d{1,2}):(\d{2})$/.exec(STOP_AT);
  if (!mt) return null;
  const d = new Date();
  d.setHours(Number(mt[1]), Number(mt[2]), 0, 0);
  return d.getTime();
}
const DRY_RUN = flag('dry-run');
const HEADED = flag('headed');
const ONCE = flag('once');
const SHOTS = path.join(__dirname, 'shots');

// Business class = rows 1-3, columns A C | D F (12 seats). Window seats (A, F)
// first, then the aisle seats (C, D); front row first within each group.
const BC_ORDER = ['1A', '1F', '2A', '2F', '3A', '3F', '1C', '1D', '2C', '2D', '3C', '3D'];
const SEATS = opt('seats', '') ? opt('seats').split(',').map((s) => s.trim().toUpperCase()) : BC_ORDER;

// A seat is clickable only when it has class "seatAvailable" and none of these.
const BLOCKING = ['seatUnavailable', 'noSeatStorage', 'noSeatGalley', 'noSeatLavatory', 'Emergency'];

// ------------------------------------------------------------------ utils ----
const ts = () => new Date().toLocaleTimeString('en-GB');
const log = (...a) => console.log(`[${ts()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.join(__dirname, 'docs'), { recursive: true });

// ---------------------------------------------------------------- status ----
const STATUS_FILE = path.join(__dirname, 'docs', 'status.json');
const PORT = Number(opt('port', 3000));

function readStatus() {
  try { return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch { return {}; }
}

/**
 * Merge `fields` into status.json and persist.
 * Pass `logMsg` (string) to append a log entry; pass `logType` ('info'|'success'|'warn'|'error') optionally.
 * Pass `clearLog: true` to reset the log array (used on fresh start).
 */
function writeStatus(fields) {
  const cur = readStatus();
  const next = { ...cur, ...fields, updatedAt: new Date().toISOString() };
  if (fields.clearLog) next.log = [];
  if (fields.logMsg) {
    const arr = (fields.clearLog ? [] : (cur.log || [])).slice(-49);
    arr.push({ time: new Date().toISOString(), msg: fields.logMsg, type: fields.logType || 'info' });
    next.log = arr;
  }
  // remove internal-only keys from the file
  delete next.logMsg; delete next.logType; delete next.clearLog;
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify(next, null, 2)); } catch {}
  pushStatus();
}

/** Run a git command asynchronously and return { ok, stdout, stderr }. */
function gitAsync(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: __dirname, timeout }, (err, stdout = '', stderr = '') => {
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr || (err && err.message) || '') });
    });
  });
}

/** Run a git command synchronously and return { ok, stdout, stderr }. */
function gitSync(args, timeout = 15000) {
  try {
    const stdout = execFileSync('git', args, { cwd: __dirname, stdio: 'pipe', timeout }).toString();
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const stdout = err.stdout ? err.stdout.toString() : '';
    const stderr = (err.stderr ? err.stderr.toString() : '') || err.message || '';
    return { ok: false, stdout, stderr };
  }
}

const firstLine = (s) => (s || '').trim().split(/\r?\n/)[0] || 'unknown error';
const isNothingToCommit = (r) => /nothing to commit|no changes added/i.test(`${r.stdout}\n${r.stderr}`);
const isPushRejected = (r) => /rejected|non-fast-forward|fetch first/i.test(r.stderr);

let pushTimer = null;
let pushInFlight = false;
let pushQueued = false;

async function runPushStatus() {
  pushInFlight = true;
  pushQueued = false;
  try {
    const add = await gitAsync(['add', 'docs/status.json']);
    if (!add.ok) { log(`  git add failed: ${firstLine(add.stderr)}`); return; }

    const commit = await gitAsync(['commit', '--only', 'docs/status.json', '-m', 'status [skip ci]', '--no-verify']);
    if (!commit.ok && !isNothingToCommit(commit)) {
      log(`  git commit failed: ${firstLine(commit.stderr)}`);
      return;
    }

    let push = await gitAsync(['push']);
    if (!push.ok && isPushRejected(push)) {
      log('  git push rejected (remote ahead) — rebasing onto origin...');
      const pull = await gitAsync(['pull', '--rebase', '--autostash', '-X', 'theirs']);
      if (!pull.ok) {
        await gitAsync(['rebase', '--abort']);
        log(`  git rebase failed: ${firstLine(pull.stderr)}`);
        return;
      }
      push = await gitAsync(['push']);
    }
    if (!push.ok) log(`  git push failed: ${firstLine(push.stderr)}`);
  } finally {
    pushInFlight = false;
    if (pushQueued) {
      pushQueued = false;
      pushStatus();
    }
  }
}

/** Debounced, serialized git commit + push of status.json (non-blocking, used mid-run). */
function pushStatus() {
  if (pushInFlight) { pushQueued = true; return; }
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => { pushTimer = null; runPushStatus(); }, 250);
}

/** Synchronous push — used for the final status write before process.exit(). */
function pushStatusSync() {
  clearTimeout(pushTimer);
  pushTimer = null;
  pushQueued = false;
  const add = gitSync(['add', 'docs/status.json']);
  if (!add.ok) { log(`  git add failed: ${firstLine(add.stderr)}`); return; }

  const commit = gitSync(['commit', '--only', 'docs/status.json', '-m', 'status [skip ci]', '--no-verify']);
  if (!commit.ok && !isNothingToCommit(commit)) {
    log(`  git commit failed: ${firstLine(commit.stderr)}`);
    return;
  }

  let push = gitSync(['push']);
  if (!push.ok && isPushRejected(push)) {
    log('  git push rejected (remote ahead) — rebasing onto origin...');
    const pull = gitSync(['pull', '--rebase', '--autostash', '-X', 'theirs'], 20000);
    if (!pull.ok) {
      gitSync(['rebase', '--abort']);
      log(`  git rebase failed: ${firstLine(pull.stderr)}`);
      return;
    }
    push = gitSync(['push']);
  }
  if (!push.ok) log(`  git push failed: ${firstLine(push.stderr)}`);
}

/** Wait for any in-flight async push to finish, then synchronously push the latest status. */
async function flushStatus() {
  clearTimeout(pushTimer);
  pushTimer = null;
  pushQueued = false;
  const waitUntil = Date.now() + 10000;
  while (pushInFlight && Date.now() < waitUntil) await sleep(100);
  pushStatusSync();
}

/** Start a minimal HTTP server that serves docs/ so the dashboard works on the local network. */
function startDashboard() {
  const DOCS = path.join(__dirname, 'docs');
  const TYPES = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css' };
  const srv = http.createServer((req, res) => {
    const name = req.url === '/' ? 'index.html' : path.basename(req.url.split('?')[0]);
    fs.readFile(path.join(DOCS, name), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(name)] || 'text/plain',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    });
  });
  srv.listen(PORT, '0.0.0.0', () => {
    const ips = Object.values(networkInterfaces()).flat()
      .filter((n) => n.family === 'IPv4' && !n.internal)
      .map((n) => n.address);
    log(`Dashboard → http://localhost:${PORT}`);
    if (ips.length) log(`  On phone (same WiFi) → http://${ips[0]}:${PORT}`);
    if (hasGitRemote()) {
      const remote = gitRemoteUrl();
      const match = remote && remote.match(/github\.com[:/](.+?)(?:\.git)?$/);
      if (match) log(`  GitHub Pages → https://${match[1].split('/')[0]}.github.io/${match[1].split('/')[1]}/`);
    }
  });
  srv.on('error', (e) => log(`Dashboard server error: ${e.message}`));
}

function hasGitRemote() {
  try { const { execSync } = require('child_process'); execSync('git remote', { cwd: __dirname, stdio: 'pipe' }); return true; } catch { return false; }
}
function gitRemoteUrl() {
  try { const { execSync } = require('child_process'); return execSync('git remote get-url origin', { cwd: __dirname, stdio: 'pipe' }).toString().trim(); } catch { return ''; }
}

async function shot(page, name) {
  const f = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: f, fullPage: true }).catch(() => {});
  return f;
}

async function launch() {
  const wanted = opt('browser', 'msedge');
  const order = [wanted, ...['msedge', 'chrome', 'chromium'].filter((b) => b !== wanted)];
  let lastErr;
  for (const b of order) {
    try {
      const browser = await chromium.launch(
        b === 'chromium' ? { headless: !HEADED } : { channel: b, headless: !HEADED }
      );
      log(`browser: ${b}${HEADED ? ' (headed)' : ' (headless)'}`);
      return browser;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`Could not launch any browser. Last error: ${lastErr && lastErr.message}`);
}

// ------------------------------------------------------------------ steps ----
const STABLE_MS = 4000; // seat map must stay up this long to count as really open

/** Text of any showToast("...") call in inline scripts (the site's error messages). */
async function siteMessage(page) {
  const html = await page.content().catch(() => '');
  const out = [];
  for (const s of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g))
    for (const t of s[1].matchAll(/showToast\((["'])([\s\S]*?)\1\)/g)) out.push(t[2].trim());
  return out.join(' / ');
}

/** Try to log in. Returns 'seatmap' | 'closed' | 'other'. */
async function tryLogin(page) {
  // domcontentloaded is enough — we only need the form/seat-map to be in the DOM.
  // Generous 60 s timeout to handle slow connections.
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.fill('#firstname', USER);
  await page.fill('#sapnumber', SAP);
  await page.evaluate(() => { window.__miatPre = true; }).catch(() => {});
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => {}),
    page.click('input[type=submit]'),
  ]);
  await page.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => {});

  // Near opening time the site flashes the seat map for ~0.5 s, then bounces back to the
  // login form with the "wait for registration" error. Only trust the map once it stays up.
  // `stale` = the pre-submit login page is still showing (the marker set before the click is
  // still there), i.e. the server hasn't answered yet; that must not be read as "closed".
  const probe = () => page.evaluate(() => ({
    map: document.querySelectorAll('#seatmap1 td[title]').length > 0,
    form: !!document.getElementById('firstname'),
    stale: !!window.__miatPre,
  })).catch(() => ({ map: false, form: false, stale: false }));
  const t0 = Date.now();
  let mapSince = null, formSince = null, noneSince = null;
  while (Date.now() - t0 < 20000) {
    const { map, form, stale } = await probe();
    const now = Date.now();
    const freshForm = form && (!stale || now - t0 >= 8000);
    if (map) {
      formSince = noneSince = null;
      mapSince = mapSince ?? now;
      if (now - mapSince >= STABLE_MS) return 'seatmap';
    } else if (mapSince) {
      log('  seat map appeared then closed - registration not really open');
      break;
    } else if (freshForm) {
      noneSince = null;
      formSince = formSince ?? now;
      if (now - formSince >= 2000) break;
    } else if (form) {
      formSince = noneSince = null; // old page still up, waiting for the server
    } else {
      formSince = null;
      noneSince = noneSince ?? now;
      if (now - noneSince >= 5000) return 'other';
    }
    await sleep(250);
  }
  const msg = await siteMessage(page);
  if (msg) log(`  site says: ${msg}`);
  return 'closed';
}

/** Is this seat clickable right now? */
async function seatState(page, seat) {
  const td = page.locator(`#seatmap1 td[title="${seat}"]`);
  if (!(await td.count())) return 'missing';
  const cls = (await td.first().getAttribute('class')) || '';
  if (BLOCKING.some((c) => cls.split(/\s+/).includes(c))) return 'taken/blocked';
  return cls.includes('seatAvailable') ? 'free' : `unknown(${cls})`;
}

/**
 * Click `seat`, Register, tick checkbox, Continue, then "No".
 * Returns 'done' | 'dry-run' | 'failed'.
 */
async function reserveSeat(page, seat, dialogs) {
  const td = page.locator(`#seatmap1 td[title="${seat}"]`).first();
  await td.scrollIntoViewIfNeeded();
  await td.click();

  // The page writes "SEAT: 1A" into #seatname when the selection took.
  const picked = await page
    .waitForFunction((s) => document.getElementById('seatname').innerText.includes(s), seat, { timeout: 3000 })
    .then(() => true, () => false);
  if (!picked) {
    log(`  click on ${seat} did not select it`);
    return 'failed';
  }
  log(`  selected ${seat}`);

  // Register
  await page.locator('button.mybutton', { hasText: 'Register' }).first().click();
  const m1 = page.locator('#myModal');
  await m1.waitFor({ state: 'visible', timeout: 10000 });
  log('  popup 1: carriage / dangerous goods disclaimer');
  writeStatus({ logMsg: 'Popup 1: dangerous goods disclaimer — ticking checkbox…' });
  await shot(page, 'popup1_disclaimer');

  // Checkbox + Continue (button text is "Үргэлжлүүлэх")
  await page.check('#agree');
  await m1.locator('button.mybutton').click();

  // Popup 2: luggage question  [Yes] [No]
  const m2 = page.locator('#myModal2');
  await m2.waitFor({ state: 'visible', timeout: 10000 });
  log('  popup 2: luggage question');
  writeStatus({ logMsg: 'Popup 2: luggage question — pressing No…' });
  await shot(page, 'popup2_luggage');

  const noBtn = m2.locator('button.mybutton', { hasText: /\(No\)/ });
  if (DRY_RUN) {
    log('  --dry-run: NOT pressing "No". Stopping here (nothing was submitted).');
    return 'dry-run';
  }

  const before = dialogs.length;
  const nav = page.waitForURL((u) => !/seat_map\.php/.test(u.href), { timeout: 20000 }).then(() => true, () => false);
  await noBtn.click();
  const navigated = await nav;
  await page.waitForLoadState('load').catch(() => {});
  await shot(page, 'result');
  fs.writeFileSync(path.join(SHOTS, 'result.html'), await page.content());

  const newDialogs = dialogs.slice(before);
  if (newDialogs.length) log('  page alerts:', newDialogs.join(' | '));
  log(`  final URL: ${page.url()}`);

  // Only count it as success if we really got a boarding pass for THIS seat.
  const text = await page.evaluate(() => document.body.innerText).catch(() => '');
  const ok = navigated && /BOARDING PASS/i.test(text) && new RegExp(`\\b${seat}\\b`).test(text);
  if (!ok) log('  no boarding pass for this seat - treating as failed');
  return ok ? 'done' : 'failed';
}

/** Walk the priority list on the current seat map. */
async function runSeatMap(page, dialogs) {
  // A seat can be grabbed by someone else between our scan and our final click.
  // When that happens we re-sweep the whole list (fresh map) up to MAX_SWEEPS times.
  const MAX_SWEEPS = 3;
  for (let sweep = 1; sweep <= MAX_SWEEPS; sweep++) {
    let failures = 0, missing = 0;
    for (const seat of SEATS) {
      const st = await seatState(page, seat);
      log(`seat ${seat}: ${st}`);
      if (st === 'missing') missing++;
      writeStatus({ logMsg: `Seat ${seat}: ${st}`, logType: st === 'free' ? 'info' : 'warn' });
      if (st !== 'free') continue;

      writeStatus({ logMsg: `Trying to reserve seat ${seat}…` });
      try {
        const res = await reserveSeat(page, seat, dialogs);
        if (res === 'done' || res === 'dry-run') return { res, seat };
      } catch (e) {
        log(`  error while reserving ${seat}: ${e.message.split('\n')[0]}`);
        writeStatus({ logMsg: `Error on ${seat}: ${e.message.split('\n')[0]}`, logType: 'error' });
      }
      failures++;
      log(`  ${seat} did not go through, reloading seat map...`);
      writeStatus({ logMsg: `${seat} failed (grabbed by someone else?), reloading…`, logType: 'warn' });
      await page.goto(`${BASE}/seat_map.php`, { waitUntil: 'load' }).catch(() => {});
      if (!(await page.locator('#seatmap1 td[title]').count())) return { res: 'lost-session' };
    }
    if (missing === SEATS.length) return { res: 'lost-session' }; // map vanished mid-scan
    if (!failures) return { res: 'no-seat' }; // every seat was simply taken: nothing more to try
    log(`sweep ${sweep} had ${failures} failed attempt(s), sweeping again...`);
  }
  return { res: 'gave-up' }; // seats looked free but every attempt failed: keep polling, don't exit
}

// ------------------------------------------------------------------- main ----
(async () => {
  log(`MIAT seat bot  user="${USER}"  dryRun=${DRY_RUN}  seats=${SEATS.join(',')}`);

  startDashboard();
  writeStatus({
    state: 'starting',
    startedAt: new Date().toISOString(),
    stoppedAt: null,
    totalAttempts: 0,
    lastAttemptAt: null,
    lastAttemptResult: null,
    currentIntervalS: SCHEDULE ? intervalForNow() : INTERVAL_S,
    nextAttemptAt: null,
    result: null,
    clearLog: true,
    logMsg: `Bot started. Seats: ${SEATS.join(', ')}`,
  });

  const browser = await launch();
  const deadline = stopTime() || Date.now() + MAX_HOURS * 3600 * 1000;
  log(`will stop at ${new Date(deadline).toLocaleString('en-GB')} if not successful`);
  writeStatus({ state: 'running', logMsg: `Will stop at ${new Date(deadline).toLocaleTimeString('en-GB')} if not successful` });
  let attempt = 0;
  let exitCode = 1;

  process.on('SIGINT', async () => {
    log('interrupted');
    writeStatus({ state: 'stopped', stoppedAt: new Date().toISOString(), logMsg: 'Interrupted by user', logType: 'warn' });
    await browser.close().catch(() => {});
    await flushStatus();
    process.exit(130);
  });

  while (Date.now() < deadline) {
    attempt++;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    const dialogs = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message().replace(/\s+/g, ' '));
      log(`  [alert] ${d.message().replace(/\s+/g, ' ')}`);
      d.accept().catch(() => {});
    });

    writeStatus({
      totalAttempts: attempt,
      lastAttemptAt: new Date().toISOString(),
      currentIntervalS: SCHEDULE ? intervalForNow() : INTERVAL_S,
      logMsg: `Login attempt #${attempt}…`,
    });

    let state = 'error';
    try {
      log(`login attempt #${attempt}...`);
      state = await tryLogin(page);
    } catch (e) {
      log(`  login error: ${e.message.split('\n')[0]}`);
      writeStatus({ lastAttemptResult: 'error', logMsg: `Login error: ${e.message.split('\n')[0]}`, logType: 'error' });
    }

    if (state === 'seatmap') {
      log('LOGGED IN - registration is open, seat map loaded.');
      writeStatus({ lastAttemptResult: 'logged-in', logMsg: 'Logged in — seat map loaded, scanning BC seats…', logType: 'success' });
      await shot(page, 'seatmap');
      const { res, seat } = await runSeatMap(page, dialogs);
      if (res === 'done') {
        log(`*** REGISTRATION COMPLETE: seat ${seat} ***`);
        writeStatus({
          state: 'success',
          stoppedAt: new Date().toISOString(),
          result: { seat, at: new Date().toISOString() },
          logMsg: `✅ BOOKED: seat ${seat}`,
          logType: 'success',
        });
        exitCode = 0;
        await ctx.close();
        break;
      }
      if (res === 'dry-run') {
        log(`dry run finished OK on seat ${seat}.`);
        writeStatus({ state: 'success', result: { seat, at: new Date().toISOString() }, logMsg: `Dry run OK on seat ${seat}`, logType: 'success' });
        exitCode = 0;
        await ctx.close();
        break;
      }
      if (res === 'no-seat') {
        log('None of the target seats are available.');
        writeStatus({ state: 'no-seats', stoppedAt: new Date().toISOString(), logMsg: 'All 12 BC seats are taken or blocked', logType: 'warn' });
        await shot(page, 'no_seat');
        exitCode = 2;
        await ctx.close();
        break;
      }
      log(`stopped: ${res}`);
      writeStatus({ logMsg: `Stopped unexpectedly: ${res}`, logType: 'error' });
    } else if (state === 'other') {
      const txt = await page.evaluate(() => document.body.innerText).catch(() => '');
      const seatOnPass = (txt.match(/Seat:\s*(\w+)/i) || [])[1];
      if (/BOARDING PASS/i.test(txt)) {
        log(`already registered - boarding pass shows seat ${seatOnPass || '?'}. Cancel it on the site first to re-book.`);
        writeStatus({ state: 'success', result: { seat: seatOnPass || '?', at: null }, logMsg: `Already registered — boarding pass shows seat ${seatOnPass || '?'}`, logType: 'warn' });
      }
      log(`logged in but not on a seat map -> ${page.url()}`);
      await shot(page, 'unexpected_page');
      fs.writeFileSync(path.join(SHOTS, 'unexpected_page.html'), await page.content());
      exitCode = 3;
      await ctx.close();
      break;
    } else if (state === 'error') {
      // Network error already logged in the catch block above — just retry.
    } else {
      // state === 'closed': login bounced back to the form, registration not open yet.
      const msg = 'Registration not open yet' + (dialogs.length ? ` (${dialogs.join(' | ')})` : '');
      log(msg.toLowerCase());
      writeStatus({ lastAttemptResult: 'closed', logMsg: msg });
    }

    await ctx.close();
    if (ONCE) break;
    const base = SCHEDULE ? intervalForNow() : INTERVAL_S;
    const jitter = SCHEDULE ? 3 : 10; // seconds, +-
    let wait = Math.max(30, base + (Math.random() * 2 - 1) * jitter) * 1000;
    if (Date.now() + wait >= deadline) {
      log('stop time reached, giving up.');
      writeStatus({ state: 'stopped', stoppedAt: new Date().toISOString(), logMsg: 'Stop time reached (18:00), giving up', logType: 'warn' });
      exitCode = 4;
      break;
    }
    const nextAt = new Date(Date.now() + wait).toISOString();
    log(`next attempt in ${Math.round(wait / 1000)}s`);
    writeStatus({ currentIntervalS: base, nextAttemptAt: nextAt, logMsg: `Next attempt in ${Math.round(wait / 1000)}s` });
    await sleep(wait);
  }

  if (exitCode === 1 && Date.now() >= deadline) {
    log('stop time reached, giving up.');
    writeStatus({ state: 'stopped', stoppedAt: new Date().toISOString(), logMsg: 'Stop time reached, giving up', logType: 'warn' });
  }
  // If we exited without booking (e.g. --once with no open registration),
  // mark as idle so the dashboard doesn't keep showing "running".
  if (exitCode === 1) {
    const cur = readStatus();
    const finalLog = [...(cur.log || []), { time: new Date().toISOString(), msg: 'Bot exited — registration not open yet. Will retry at next scheduled run.', type: 'info' }];
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...cur, state: 'idle', stoppedAt: new Date().toISOString(), log: finalLog, updatedAt: new Date().toISOString() }, null, 2));
  }
  await browser.close().catch(() => {});
  await flushStatus();
  process.exit(exitCode);
})();
