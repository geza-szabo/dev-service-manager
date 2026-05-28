/**
 * Shared constants and read-only helpers for the dev service manager.
 *
 * Used by both `services.mjs` (CLI) and `services-monitor.mjs` (browser
 * dashboard) so they agree on the service registry, state paths, and status
 * semantics. Nothing in this file calls process.exit() or writes to stdout —
 * keep it pure so it stays safe to import from anywhere.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const IS_WIN = process.platform === 'win32';
export const CWD    = process.cwd();

// ----------------------------------------------------------------- config ----

const CONFIG_CANDIDATES = [
  'service-manager.config.mjs',
  'service-manager.config.js',
  'service-manager.config.json',
];

async function loadConfig() {
  for (const name of CONFIG_CANDIDATES) {
    const abs = path.join(CWD, name);
    if (!existsSync(abs)) continue;
    if (name.endsWith('.json')) {
      return JSON.parse(readFileSync(abs, 'utf8'));
    }
    const mod = await import(pathToFileURL(abs).href);
    return mod.default ?? mod;
  }
  throw new Error(
    `no config found. Create one of: ${CONFIG_CANDIDATES.join(', ')} in ${CWD}\n` +
    `See service-manager.config.example.mjs in the dev-service-manager repo for a template.`
  );
}

function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('config: root must be an object');
  if (!Array.isArray(cfg.services) || cfg.services.length === 0) {
    throw new Error('config.services: must be a non-empty array');
  }
  const seenNames = new Set();
  const seenPorts = new Set();
  for (const svc of cfg.services) {
    if (!svc.name || typeof svc.name !== 'string') throw new Error('service.name: required string');
    if (seenNames.has(svc.name)) throw new Error(`service.name "${svc.name}": duplicate`);
    seenNames.add(svc.name);
    if (!Number.isFinite(svc.port) || svc.port <= 0) throw new Error(`service "${svc.name}".port: required positive integer`);
    if (seenPorts.has(svc.port)) throw new Error(`service "${svc.name}".port ${svc.port}: duplicate`);
    seenPorts.add(svc.port);
    if (!svc.command || (typeof svc.command !== 'string' && !Array.isArray(svc.command))) {
      throw new Error(`service "${svc.name}".command: required string or string[]`);
    }
  }
  cfg.stateDir = cfg.stateDir || '.dev-services';
  cfg.external = Array.isArray(cfg.external) ? cfg.external : [];
  cfg.tasks    = cfg.tasks && typeof cfg.tasks === 'object' ? cfg.tasks : {};
  return cfg;
}

// Lazy-loaded singleton: most callers can just `await getConfig()` once.
let CONFIG_PROMISE = null;
export function getConfig() {
  if (!CONFIG_PROMISE) CONFIG_PROMISE = loadConfig().then(validateConfig);
  return CONFIG_PROMISE;
}

// Convenience getters most call sites need.
export async function getServices()      { return (await getConfig()).services; }
export async function getServiceNames()  { return (await getConfig()).services.map((s) => s.name); }
export async function getExternal()      { return (await getConfig()).external; }
export async function getTasks()         { return (await getConfig()).tasks; }
export async function getStateDir()      { return path.resolve(CWD, (await getConfig()).stateDir); }

export async function getService(name) {
  const services = await getServices();
  const s = services.find((x) => x.name === name);
  if (!s) {
    const names = services.map((x) => x.name).join(', ');
    throw new Error(`unknown service "${name}". Known: ${names}`);
  }
  return s;
}

// ----------------------------------------------------------------- paths ----

export async function ensureStateDir() {
  const dir = await getStateDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export async function pidFile(name)  { return path.join(await getStateDir(), `${name}.pid`); }
export async function logFile(name)  { return path.join(await getStateDir(), `${name}.log`); }
export async function metaFile(name) { return path.join(await getStateDir(), `${name}.meta.json`); }
export async function taskLockFile(taskName) { return path.join(await getStateDir(), `.${taskName}.lock`); }

// ---------------------------------------------------------------- readers ----

export async function readPid(name) {
  try {
    const raw = readFileSync(await pidFile(name), 'utf8').trim();
    const pid = Number(raw);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

export async function readMeta(name) {
  try { return JSON.parse(readFileSync(await metaFile(name), 'utf8')); }
  catch { return null; }
}

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

// -------------------------------------------------------- pid identity ----

// PID-reuse guard: confirm the process at <pid> still looks like something we
// could have spawned, not a recycled PID held by an unrelated user process.
const EXPECTED_IMAGES_WIN   = new Set(['cmd.exe', 'node.exe', 'pnpm.exe', 'pnpm.cmd', 'npm.exe', 'npm.cmd', 'yarn.exe', 'yarn.cmd']);
const EXPECTED_IMAGES_POSIX = /^(node|pnpm|npm|yarn|sh|bash|dash|zsh)\b/;
const START_TIME_TOLERANCE_MS = 60_000;

export function pidImageMatches(pid) {
  if (!pid) return false;
  if (IS_WIN) {
    const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0 || !res.stdout) return false;
    const line = res.stdout.split(/\r?\n/).find((l) => l.trim().startsWith('"')) || '';
    const m = line.match(/^"([^"]+)"/);
    if (!m) return false;
    return EXPECTED_IMAGES_WIN.has(m[1].toLowerCase());
  }
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout) return false;
  const comm = res.stdout.trim().split(/[\\/]/).pop().toLowerCase();
  return EXPECTED_IMAGES_POSIX.test(comm);
}

export function getProcessStartTimeMs(pid) {
  if (!pid) return null;
  if (IS_WIN) {
    const ps = `try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { '' }`;
    const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0 || !res.stdout) return null;
    const t = Date.parse(res.stdout.trim());
    return Number.isFinite(t) ? t : null;
  }
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (res.status !== 0 || !res.stdout) return null;
  const t = Date.parse(res.stdout.trim());
  return Number.isFinite(t) ? t : null;
}

export function pidLooksLikeOurs(pid, expectedStartedAtMs) {
  if (!pidImageMatches(pid)) return false;
  if (expectedStartedAtMs != null && Number.isFinite(expectedStartedAtMs)) {
    const actual = getProcessStartTimeMs(pid);
    if (actual != null && Math.abs(actual - expectedStartedAtMs) > START_TIME_TOLERANCE_MS) {
      return false;
    }
  }
  return true;
}

// ------------------------------------------------------------- port checks ----

// Probe both IPv4 and IPv6 loopback: on modern Windows + Node 17+, `localhost`
// resolves to ::1 first, and some dev servers (notably Angular's `ng serve`)
// bind to ::1 only. An IPv4-only probe misses those listeners and reports the
// service as not-listening even though it is.
export function checkPort(port) {
  const probe = (host) => new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error',   () => { socket.destroy(); resolve(false); });
    socket.connect(port, host);
  });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then(([v4, v6]) => v4 || v6);
}

export function httpHealth(port, urlPath, expectStatus = 'ok') {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: 1000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (expectStatus === null) return resolve(res.statusCode === 200);
        try {
          const json = JSON.parse(body);
          resolve(res.statusCode === 200 && json?.status === expectStatus);
        } catch { resolve(res.statusCode === 200); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

// Find the PID currently listening on the given TCP port on 127.0.0.1.
export function findPortOwnerPid(port) {
  if (IS_WIN) {
    const res = spawnSync('netstat', ['-ano', '-p', 'TCP'],
      { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0 || !res.stdout) return null;
    const needle = `:${port}`;
    for (const raw of res.stdout.split(/\r?\n/)) {
      const cols = raw.trim().split(/\s+/);
      if (cols.length < 5) continue;
      if (!cols[3].toUpperCase().startsWith('LISTEN')) continue;
      if (!cols[1].endsWith(needle)) continue;
      const pid = Number(cols[4]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
    return null;
  }
  const lsof = spawnSync('lsof', ['-i', `:${port}`, '-sTCP:LISTEN', '-t', '-P'], { encoding: 'utf8' });
  if (lsof.status === 0 && lsof.stdout) {
    const pid = Number(lsof.stdout.trim().split(/\s+/)[0]);
    if (Number.isFinite(pid) && pid > 0) return pid;
  }
  const ss = spawnSync('ss', ['-tlnp', `( sport = :${port} )`], { encoding: 'utf8' });
  if (ss.status === 0 && ss.stdout) {
    const m = ss.stdout.match(/pid=(\d+)/);
    if (m) return Number(m[1]);
  }
  return null;
}

// -------------------------------------------------------------- async util ----

export async function waitFor(condFn, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condFn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// --------------------------------------------------------------- state ----

export async function serviceState(svc) {
  const pid = await readPid(svc.name);
  const meta = await readMeta(svc.name);
  const alive = isAlive(pid);
  const portOpen = await checkPort(svc.port);
  const rawStart = meta?.startedAt ? Date.parse(meta.startedAt) : undefined;
  const expectedStart = Number.isFinite(rawStart) ? rawStart : undefined;
  const managedAlive = pid && alive && pidLooksLikeOurs(pid, expectedStart);

  let state;
  if (managedAlive && portOpen)         state = 'running';
  else if (managedAlive && !portOpen)   state = 'starting';
  else if (!managedAlive && portOpen)   state = 'unmanaged';
  else                                  state = 'stopped';

  return {
    name: svc.name,
    port: svc.port,
    pid: managedAlive ? pid : null,
    startedAt: meta?.startedAt ?? null,
    uptimeSec: meta?.startedAt
      ? Math.max(0, Math.floor((Date.now() - new Date(meta.startedAt).getTime()) / 1000))
      : null,
    portOpen,
    state,
  };
}

export function formatUptime(sec) {
  if (sec == null) return '-';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------- process tree ----

// One-shot system process listing used by the supervisor-chain logic. Returns a
// Map<pid, { pid, ppid, name, cmd }>. Fetching everything in a single shell
// call is dramatically cheaper than re-invoking PowerShell / ps per pid, which
// matters when walking 5-10 hops up the parent tree to find the supervisor.
export function snapshotProcesses() {
  if (IS_WIN) {
    const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (res.status !== 0 || !res.stdout) return new Map();
    let arr;
    try { arr = JSON.parse(res.stdout); } catch { return new Map(); }
    const list = Array.isArray(arr) ? arr : [arr];
    const map = new Map();
    for (const p of list) {
      const pid = Number(p?.ProcessId);
      if (!Number.isFinite(pid)) continue;
      map.set(pid, {
        pid,
        ppid: Number(p.ParentProcessId) || 0,
        name: String(p.Name || '').toLowerCase(),
        cmd: String(p.CommandLine || ''),
      });
    }
    return map;
  }
  const res = spawnSync('ps', ['-axo', 'pid=,ppid=,comm=,args='],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout) return new Map();
  const map = new Map();
  for (const line of res.stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    map.set(pid, {
      pid,
      ppid: Number(m[2]) || 0,
      name: m[3].split(/[\\/]/).pop().toLowerCase(),
      cmd: m[4],
    });
  }
  return map;
}

// The same image whitelist used by pidImageMatches — supervisors are spawned
// via the same wrappers as the worker (cmd.exe / pnpm / node / etc.), so we
// reuse the set when deciding when to stop walking up the tree.
const SUPERVISOR_IMAGE_NAMES_WIN = new Set(['cmd.exe', 'node.exe', 'pnpm.exe', 'pnpm.cmd', 'npm.exe', 'npm.cmd', 'yarn.exe', 'yarn.cmd']);
const SUPERVISOR_IMAGE_POSIX_RE = /^(node|pnpm|npm|yarn|sh|bash|dash|zsh)$/;
function isSupervisorImage(name) {
  return IS_WIN ? SUPERVISOR_IMAGE_NAMES_WIN.has(name) : SUPERVISOR_IMAGE_POSIX_RE.test(name);
}

// Walk parents up from workerPid, returning the chain of pids (worker first,
// topmost ancestor last) until we hit a non-supervisor image, a dead parent,
// stopAtPid, pid 0/4 (Windows system), or the hop limit. `services.mjs`
// records this chain at spawn time so `stop` can taskkill /T /F the topmost
// living entry — that takes out the whole watcher tree (tsc-watch, ng serve,
// next dev, …) instead of just the leaf node worker the supervisor would
// otherwise respawn.
export function findSupervisorChain(snapshot, workerPid, stopAtPid) {
  const chain = [];
  const seen = new Set();
  let current = workerPid;
  for (let i = 0; i < 20; i++) {
    if (!current || seen.has(current)) break;
    seen.add(current);
    const info = snapshot.get(current);
    if (!info) break;
    if (!isSupervisorImage(info.name)) break;
    chain.push(current);
    const parent = info.ppid;
    if (!parent || parent === stopAtPid || parent === 0 || parent === 4) break;
    current = parent;
  }
  return chain;
}

// Normalize a command (string or string[]) into [cmd, args] suitable for spawn.
// String form is split on whitespace (use the array form if any arg contains
// spaces — quoting is then handled correctly via buildWinCmdLine on Windows).
export function normalizeCommand(cmd) {
  if (Array.isArray(cmd)) return [cmd[0], cmd.slice(1)];
  const parts = cmd.trim().split(/\s+/);
  return [parts[0], parts.slice(1)];
}

// Build a Windows command-line string (for `cmd.exe /d /s /c "..."`) that
// preserves spaces and special characters in arguments. Implements the
// msvcrt / CommandLineToArgvW escape convention used by Node and most C/C++
// runtimes on Windows:
//   - Backslashes are literal UNLESS they precede a `"`, in which case each
//     pair of backslashes becomes one literal backslash and the final
//     backslash escapes the quote.
//   - Trailing backslashes (right before the closing `"`) must be doubled so
//     they aren't treated as escaping our own closing quote.
// Args with no whitespace or quote characters are emitted verbatim — the
// argv parser will treat them as a single token.
export function buildWinCmdLine(cmd, args) {
  const quote = (s) => {
    if (s === '') return '""';
    if (!/[\s"]/.test(s)) return s;
    let out = '"';
    let backslashes = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\') {
        backslashes++;
      } else if (ch === '"') {
        // Each preceding backslash gets doubled, plus one more backslash
        // to escape the quote itself.
        out += '\\'.repeat(2 * backslashes + 1) + '"';
        backslashes = 0;
      } else {
        if (backslashes) { out += '\\'.repeat(backslashes); backslashes = 0; }
        out += ch;
      }
    }
    // Trailing backslashes: double them so the closing `"` isn't escaped.
    out += '\\'.repeat(2 * backslashes) + '"';
    return out;
  };
  return [cmd, ...args].map(quote).join(' ');
}
