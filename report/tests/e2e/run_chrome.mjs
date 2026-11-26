#!/usr/bin/env node
// Headless end-to-end smoke test: opens a built report in Chrome via the
// DevTools protocol, waits for the app to reach data-status="ready" (or
// "error"), reports console errors, probes a few DOM facts and saves a
// screenshot. Exit code 0 only when the page is ready with no errors.
//
//   node report/tests/e2e/run_chrome.mjs <report.html> [screenshot.png] [--chrome PATH] [--theme light|dark] [--trial <stem substring>]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const chromeFlagIdx = args.indexOf('--chrome');
let chromePath = process.env.CHROME;
if (chromeFlagIdx >= 0) { chromePath = args[chromeFlagIdx + 1]; args.splice(chromeFlagIdx, 2); }
const themeIdx = args.indexOf('--theme');
let wantTheme = null;
if (themeIdx >= 0) { wantTheme = args[themeIdx + 1]; args.splice(themeIdx, 2); }
const trialIdx = args.indexOf('--trial');
let wantTrial = null;
if (trialIdx >= 0) { wantTrial = args[trialIdx + 1]; args.splice(trialIdx, 2); }
const [htmlPath, shotPath] = args;
if (!htmlPath) { console.error('usage: run_chrome.mjs <report.html> [screenshot.png] [--chrome PATH]'); process.exit(2); }

const candidates = [
  chromePath,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const chrome = candidates.find(p => existsSync(p));
if (!chrome) { console.error('no Chrome/Chromium found; set CHROME=/path/to/chrome'); process.exit(2); }

const port = 9222 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(path.join(tmpdir(), 'kinviz-chrome-'));
const proc = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--allow-file-access-from-files', '--no-first-run', '--no-default-browser-check', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--window-size=1500,2400', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
proc.stderr.on('data', d => { stderr += d; });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitForDevtools() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find(t => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch (_) { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('DevTools endpoint did not come up\n' + stderr);
}

function cdp(ws) {
  let id = 0;
  const pending = new Map();
  const consoleErrors = [];
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push('console.error: ' + msg.params.args.map(a => a.value ?? a.description).join(' '));
  });
  const send = (method, params = {}) => new Promise(resolve => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  return { send, evaluate, consoleErrors };
}

let exitCode = 1;
try {
  const wsUrl = await waitForDevtools();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const { send, evaluate, consoleErrors } = cdp(ws);
  await send('Runtime.enable');
  await send('Page.enable');
  const url = 'file://' + path.resolve(htmlPath);
  await send('Page.navigate', { url });

  let status = 'loading';
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    status = await evaluate('document.body && document.body.dataset.status');
    if (status === 'ready' || status === 'error') break;
    await sleep(250);
  }
  await sleep(1500); // let the first frame render and any late errors surface
  const errors = await evaluate('document.getElementById("errors").textContent');
  const facts = await evaluate(`(() => {
    const k = window.__kinviz || {};
    const v = document.getElementById('video');
    return {
      title: document.title,
      checks: document.querySelectorAll('#checks li').length,
      panels: document.querySelectorAll('.panel').length,
      uplots: document.querySelectorAll('.uplot').length,
      summaryRows: document.querySelectorAll('#summary tr').length - 1,
      summaryCols: document.querySelectorAll('#summary th').length,
      statusOpen: document.getElementById('status-details').open,
      statusBrief: document.getElementById('status-brief').textContent,
      panelsBeforeSummary: (() => { const p = document.getElementById('panels'), s = document.getElementById('summary'); return !!(p.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING); })(),
      trials: k.ctx ? k.ctx.trials.length : null,
      currentTrial: k.current ? k.current.trial.stem : null,
      scoreVisible: !document.getElementById('score').hidden,
      scoreRows: document.querySelectorAll('#score-table tr').length,
      scoreTotals: Array.from(document.querySelectorAll('#score-totals .big')).map(e => e.textContent),
      scoreNa: document.querySelectorAll('#score-table td.na').length,
      strips: document.querySelectorAll('.strip').length,
      manifestRows: document.querySelectorAll('#manifest tr').length,
      frame: k.playback && k.playback.frame,
      time: k.playback && k.playback.t,
      videoReady: v ? v.readyState : null,
      videoDuration: v ? v.duration : null,
      viewer: !!k.viewer,
      timeLabel: document.getElementById('time-label').textContent,
      frameStatus: document.getElementById('frame-status').textContent,
    };
  })()`);
  // optional theme switch through the real toggle button (exercises persistence + redraw)
  let theme = null;
  if (wantTheme) {
    for (let i = 0; i < 2; i++) {
      const cur = await evaluate('document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")');
      if (cur === wantTheme) break;
      await evaluate('document.getElementById("theme-toggle").click()');
      await sleep(300);
    }
    theme = await evaluate('JSON.stringify({attr: document.documentElement.dataset.theme, stored: localStorage.getItem("kinviz-theme")})');
  }
  // switch trials once to exercise disposal, then come back
  const switched = await evaluate(`(async () => { const k = window.__kinviz; if (!k || k.ctx.trials.length < 2) return null;
    const a = k.current.trial.index, b = k.ctx.trials.find(t => t.index !== a).index;
    await k.openTrial(b); const mid = k.current.trial.stem; await k.openTrial(a); return { visited: mid, back: k.current.trial.stem }; })()`);
  facts.switched = switched;
  // seek to the first scored moment (or the clip middle) so the screenshot shows a meaningful pose;
  // --trial <substring> picks the clip whose stem contains it instead
  await evaluate(`(async () => { const k = window.__kinviz; if (!k) return;
    const want = ${JSON.stringify(wantTrial)};
    const items = k.metrics.score.available ? k.metrics.score.items.filter(i => i.trial !== null && i.frame >= 0) : [];
    const item = want ? items.find(i => k.ctx.trials.find(t => t.index === i.trial).stem.includes(want)) : items[0];
    if (item) await k.openTrial(item.trial, item.frame);
    else if (want) { const t = k.ctx.trials.find(t => t.stem.includes(want)); if (t) await k.openTrial(t.index, Math.floor(t.H.N / 2)); }
    else k.playback.seekFrame(Math.floor(k.playback.H.N / 2)); })()`);
  await sleep(1200);
  facts.frameAfterSeek = await evaluate('window.__kinviz.playback.frame');
  facts.videoVsClockMs = await evaluate('Math.round(1000 * Math.abs(document.getElementById("video").currentTime - window.__kinviz.playback.t))');
  if (shotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    if (shot.result?.data) writeFileSync(shotPath, Buffer.from(shot.result.data, 'base64'));
  }
  console.log(JSON.stringify({ status, errors, consoleErrors, theme, facts }, null, 2));
  exitCode = status === 'ready' && !errors && consoleErrors.length === 0 ? 0 : 1;
  ws.close();
} catch (e) {
  console.error('e2e failed:', e);
} finally {
  proc.kill('SIGKILL');
  rmSync(profile, { recursive: true, force: true });
}
process.exit(exitCode);
