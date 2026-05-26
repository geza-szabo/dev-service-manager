#!/usr/bin/env node
/**
 * Browser dashboard for the dev service manager.
 *
 *   node services-monitor.mjs        # listens on 127.0.0.1:3399
 *   MONITOR_PORT=4000 node services-monitor.mjs
 *
 * Read-only view: shows live status of all configured services and streams
 * each service's log file via Server-Sent Events. Start/stop/restart still
 * happen via the CLI (`services …`).
 */

import { existsSync, statSync, watch } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import http from 'node:http';
import process from 'node:process';

import {
  getServices, getServiceNames, getExternal, getConfig,
  logFile, serviceState, checkPort, taskLockFile,
} from './_shared.mjs';

const PORT = Number(process.env.MONITOR_PORT) || 3399;
const HOST = '127.0.0.1';

// Initialized in main().
let SERVICE_NAMES = [];
let ALL_NAMES = new Set();

// ---------------------------------------------------------------- helpers ----

function send(res, code, headers, body) {
  res.writeHead(code, headers);
  res.end(body);
}
function sendJson(res, code, obj) {
  send(res, code, { 'content-type': 'application/json', 'cache-control': 'no-store' },
    JSON.stringify(obj, null, 2));
}
function sendText(res, code, body) {
  send(res, code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, body);
}

function clampTailBytes(raw) {
  const n = Number(raw);
  const def = 200 * 1024;
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(Math.floor(n), 2 * 1024 * 1024);
}

async function readTailBytes(file, maxBytes) {
  const fh = await fsOpen(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length === 0) return '';
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, start);
    let s = buf.toString('utf8');
    if (start > 0) {
      const nl = s.indexOf('\n');
      if (nl >= 0) s = s.slice(nl + 1);
    }
    return s;
  } finally { await fh.close(); }
}

// ------------------------------------------------------------ SSE log tail ----

function startTail(file, onData) {
  let pos = existsSync(file) ? statSync(file).size : 0;
  let closed = false;
  let watcher = null;
  let pollTimer = null;

  const reattach = () => {
    if (closed) return;
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
    try {
      let scheduled = false;
      watcher = watch(file, () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => { scheduled = false; pump().catch(() => {}); });
      });
      watcher.on('error', () => { reattach(); });
    } catch {
      if (!pollTimer) pollTimer = setInterval(() => pump().catch(() => {}), 500);
    }
  };

  const pump = async () => {
    if (closed) return;
    let size;
    try { size = statSync(file).size; }
    catch { return; }
    if (size < pos) pos = 0;
    if (size === pos) return;
    const fh = await fsOpen(file, 'r');
    try {
      const buf = Buffer.alloc(size - pos);
      await fh.read(buf, 0, buf.length, pos);
      pos = size;
      onData(buf.toString('utf8'));
    } finally { await fh.close(); }
  };

  reattach();
  // Re-check periodically even with the watcher, so a deleted-and-recreated
  // file is picked up within ~2s without relying on watch events that may not
  // fire for some FS-level operations.
  const safetyPoll = setInterval(() => pump().catch(() => {}), 2000);

  return () => {
    closed = true;
    if (watcher) { try { watcher.close(); } catch {} }
    if (pollTimer) clearInterval(pollTimer);
    clearInterval(safetyPoll);
  };
}

function attachSseHeaders(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    'connection': 'keep-alive',
    'x-accel-buffering': 'no',
  });
}

async function streamSingle(req, res, name) {
  const file = await logFile(name);
  attachSseHeaders(res);
  res.write(`: tailing ${name}\n\n`);

  const stop = startTail(file, (text) => {
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) res.write(`data: ${line}\n`);
    res.write('\n');
  });
  const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch {} }, 25_000);
  const cleanup = () => { clearInterval(keepalive); stop(); try { res.end(); } catch {} };
  req.on('close', cleanup); req.on('aborted', cleanup);
}

async function streamAll(req, res) {
  attachSseHeaders(res);
  res.write(': tailing all services\n\n');

  const stops = [];
  for (const svcName of SERVICE_NAMES) {
    const file = await logFile(svcName);
    stops.push(startTail(file, (text) => {
      const lines = text.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      for (const line of lines) res.write(`data: [${svcName}] ${line}\n`);
      res.write('\n');
    }));
  }
  const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch {} }, 25_000);
  const cleanup = () => { clearInterval(keepalive); for (const s of stops) s(); try { res.end(); } catch {} };
  req.on('close', cleanup); req.on('aborted', cleanup);
}

// --------------------------------------------------------------- routes ----

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(HTML);
    return;
  }

  if (url.pathname === '/api/status') {
    const services = await getServices();
    const external = await getExternal();
    const cfg = await getConfig();
    const rows = await Promise.all(services.map(serviceState));
    const extRows = await Promise.all(external.map(async (e) => ({
      name: e.name, port: e.port, portOpen: await checkPort(e.port), managed: false,
    })));
    const taskLocks = [];
    for (const name of Object.keys(cfg.tasks)) {
      if (existsSync(await taskLockFile(name))) taskLocks.push(name);
    }
    sendJson(res, 200, {
      services: rows,
      external: extRows,
      taskLocks,
      generatedAt: new Date().toISOString(),
    });
    return;
  }

  if (url.pathname === '/api/logs/initial') {
    const name = url.searchParams.get('service');
    if (!ALL_NAMES.has(name)) return sendText(res, 400, `bad service "${name}"`);
    const tailBytes = clampTailBytes(url.searchParams.get('tail'));
    if (name === 'all') {
      const parts = [];
      for (const svcName of SERVICE_NAMES) {
        const f = await logFile(svcName);
        if (!existsSync(f)) continue;
        try {
          const text = await readTailBytes(f, Math.floor(tailBytes / SERVICE_NAMES.length) || tailBytes);
          for (const line of text.split('\n')) {
            if (line.length) parts.push(`[${svcName}] ${line}`);
          }
        } catch {}
      }
      return sendText(res, 200, parts.join('\n') + '\n');
    }
    const f = await logFile(name);
    if (!existsSync(f)) return sendText(res, 200, '');
    try { return sendText(res, 200, await readTailBytes(f, tailBytes)); }
    catch (e) { return sendText(res, 500, String(e?.message || e)); }
  }

  if (url.pathname === '/api/logs/stream') {
    const name = url.searchParams.get('service');
    if (!ALL_NAMES.has(name)) return sendText(res, 400, `bad service "${name}"`);
    if (name === 'all') return streamAll(req, res);
    return streamSingle(req, res, name);
  }

  send(res, 404, { 'content-type': 'text/plain' }, 'not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    try { sendJson(res, 500, { error: String(e?.message || e) }); } catch {}
  });
});

async function main() {
  SERVICE_NAMES = await getServiceNames();
  ALL_NAMES = new Set([...SERVICE_NAMES, 'all']);
  server.listen(PORT, HOST, () => {
    console.log(`monitor listening on http://${HOST}:${PORT}`);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref();
  });
}

main().catch((e) => { console.error(e?.stack || e); process.exit(1); });

// =================================================================== UI ====

const HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>dev-service-manager monitor</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: -apple-system, Segoe UI, sans-serif; background: #0d1117; color: #c9d1d9; }
  header { padding: 10px 14px; border-bottom: 1px solid #21262d; }
  h1 { font-size: 13px; font-weight: 600; margin: 0 0 8px 0; color: #8b949e; letter-spacing: 0.04em; text-transform: uppercase; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: #161b22; border: 1px solid #30363d; font-size: 12px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #6e7681; }
  .chip.running .dot { background: #3fb950; box-shadow: 0 0 6px #3fb950; }
  .chip.starting .dot { background: #d29922; }
  .chip.unmanaged .dot { background: #f85149; }
  .chip .pid { color: #6e7681; font-size: 10px; }
  .lock { margin-left: auto; color: #d29922; font-size: 11px; }
  nav { display: flex; gap: 1px; padding: 0 8px; background: #010409; border-bottom: 1px solid #21262d; overflow-x: auto; }
  nav button { background: transparent; color: #8b949e; border: 0; padding: 8px 14px; font-size: 12px; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; }
  nav button:hover { color: #c9d1d9; }
  nav button.active { color: #f0f6fc; border-bottom-color: #58a6ff; }
  .toolbar { display: flex; gap: 8px; align-items: center; padding: 6px 12px; background: #0d1117; border-bottom: 1px solid #21262d; font-size: 11px; color: #8b949e; }
  .toolbar button { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer; }
  .toolbar button:hover { background: #30363d; }
  .conn { margin-left: auto; }
  .conn.ok { color: #3fb950; }
  .conn.bad { color: #f85149; }
  #log { padding: 8px 14px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; line-height: 1.4; white-space: pre-wrap; word-break: break-all; overflow-y: auto; height: calc(100vh - 132px); background: #010409; }
  .jump { position: fixed; right: 24px; bottom: 24px; background: #1f6feb; color: white; border: 0; border-radius: 999px; padding: 8px 14px; font-size: 12px; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,0.4); }
  .jump.hidden { display: none; }
</style>
</head>
<body>
<header>
  <h1>Services</h1>
  <div class="chips" id="chips">loading…</div>
</header>
<nav id="tabs"></nav>
<div class="toolbar">
  <button id="pause">Pause</button>
  <button id="clear">Clear screen</button>
  <span>Tailing <b id="current">–</b></span>
  <span class="conn" id="conn">connecting…</span>
</div>
<pre id="log"></pre>
<button id="jump" class="jump hidden">▼ Jump to bottom</button>

<script>
let SERVICE_NAMES = [];
let TABS = [];
let active = null;
let es = null;
let paused = false;
let autoScroll = true;

const $chips = document.getElementById('chips');
const $tabs = document.getElementById('tabs');
const $log = document.getElementById('log');
const $current = document.getElementById('current');
const $conn = document.getElementById('conn');
const $pause = document.getElementById('pause');
const $clear = document.getElementById('clear');
const $jump = document.getElementById('jump');

function renderTabs() {
  $tabs.innerHTML = '';
  for (const name of TABS) {
    const b = document.createElement('button');
    b.textContent = name;
    if (name === active) b.classList.add('active');
    b.onclick = () => selectTab(name);
    $tabs.appendChild(b);
  }
}

async function refreshStatus() {
  try {
    const r = await fetch('/api/status');
    const data = await r.json();
    // First call: populate tabs from server-known names.
    if (!SERVICE_NAMES.length) {
      SERVICE_NAMES = data.services.map(s => s.name);
      TABS = [...SERVICE_NAMES, 'all'];
      active = SERVICE_NAMES[0] || 'all';
      renderTabs();
      $current.textContent = active;
      selectTab(active);
    }
    const chips = data.services.map(s => {
      const cls = ['chip', s.state].join(' ');
      const pid = s.pid ? '#' + s.pid : '-';
      return '<span class="' + cls + '"><span class="dot"></span>' + s.name + ' ' + s.port + ' <span class="pid">' + pid + '</span></span>';
    }).join('');
    const ext = (data.external || []).map(e => {
      return '<span class="chip"><span class="dot"></span>' + e.name + ' ' + e.port + ' <span class="pid">ext</span></span>';
    }).join('');
    const locks = (data.taskLocks || []).length ? '<span class="lock">⚑ task locks: ' + data.taskLocks.join(', ') + '</span>' : '';
    $chips.innerHTML = chips + ext + locks;
  } catch (e) {
    $chips.textContent = 'status fetch failed';
  }
}

const ANSI = {
  '30':'#6e7681','31':'#f85149','32':'#3fb950','33':'#d29922',
  '34':'#58a6ff','35':'#bc8cff','36':'#39c5cf','37':'#c9d1d9',
  '90':'#6e7681','91':'#ff7b72','92':'#56d364','93':'#e3b341',
  '94':'#79c0ff','95':'#d2a8ff','96':'#56d4dd','97':'#f0f6fc',
};
function esc(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function ansiToHtml(line) {
  let out = '', open = 0, i = 0;
  const ESC = String.fromCharCode(27);
  while (i < line.length) {
    const e = line.indexOf(ESC, i);
    if (e === -1) { out += esc(line.slice(i)); break; }
    if (e > i) out += esc(line.slice(i, e));
    // Try to match an SGR sequence ESC[<digits and ;>m
    const sgr = /^\\[([0-9;]*)m/.exec(line.slice(e + 1));
    if (sgr) {
      const codes = sgr[1].split(';').filter(Boolean);
      for (const code of codes) {
        if (code === '0' || code === '') { while (open > 0) { out += '</span>'; open--; } continue; }
        if (code === '1') { out += '<span style="font-weight:bold">'; open++; continue; }
        const color = ANSI[code];
        if (color) { out += '<span style="color:' + color + '">'; open++; }
      }
      i = e + 1 + sgr[0].length;
    } else {
      // Unknown escape (OSC, cursor query, etc.) — skip just the ESC and continue.
      i = e + 1;
    }
  }
  while (open > 0) { out += '</span>'; open--; }
  return out;
}

function appendLines(text) {
  if (paused) return;
  const lines = text.split('\\n');
  const html = lines.map(ansiToHtml).join('\\n');
  $log.insertAdjacentHTML('beforeend', html);
  if (autoScroll) $log.scrollTop = $log.scrollHeight;
}

function closeStream() {
  if (es) { es.close(); es = null; }
  $conn.textContent = 'disconnected';
  $conn.className = 'conn bad';
}

async function selectTab(name) {
  active = name;
  $current.textContent = name;
  renderTabs();
  closeStream();
  $log.innerHTML = '';
  // A new tab should always start at the bottom showing current activity,
  // regardless of whether the user had scrolled up in the previous tab.
  autoScroll = true;
  $jump.classList.add('hidden');
  // Open stream FIRST so we don't drop lines during the fetch round-trip.
  startStream(name);
  try {
    const r = await fetch('/api/logs/initial?service=' + encodeURIComponent(name) + '&tail=200000');
    const text = await r.text();
    // Prepend backfill. If the user has scrolled up to read a line that
    // arrived via live tail before the backfill resolved, preserve their
    // visible content by compensating scrollTop for the prepended height.
    const beforeH = $log.scrollHeight;
    const wasAtBottom = autoScroll;
    $log.insertAdjacentHTML('afterbegin', text.split('\\n').map(ansiToHtml).join('\\n'));
    if (wasAtBottom) {
      $log.scrollTop = $log.scrollHeight;
    } else {
      const delta = $log.scrollHeight - beforeH;
      $log.scrollTop += delta;
    }
  } catch {
    if (autoScroll) $log.scrollTop = $log.scrollHeight;
  }
}

function startStream(name) {
  es = new EventSource('/api/logs/stream?service=' + encodeURIComponent(name));
  es.onopen = () => { $conn.textContent = 'connected'; $conn.className = 'conn ok'; };
  es.onerror = () => { $conn.textContent = 'reconnecting…'; $conn.className = 'conn bad'; };
  es.onmessage = (ev) => { appendLines(ev.data + '\\n'); };
}

$pause.onclick = () => { paused = !paused; $pause.textContent = paused ? 'Resume' : 'Pause'; };
$clear.onclick = () => { $log.innerHTML = ''; };
$jump.onclick = () => { autoScroll = true; $log.scrollTop = $log.scrollHeight; $jump.classList.add('hidden'); };
$log.addEventListener('scroll', () => {
  const atBottom = $log.scrollTop + $log.clientHeight >= $log.scrollHeight - 20;
  autoScroll = atBottom;
  $jump.classList.toggle('hidden', atBottom);
});

refreshStatus();
setInterval(refreshStatus, 2000);
</script>
</body>
</html>
`;
