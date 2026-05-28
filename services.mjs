#!/usr/bin/env node
/**
 * Local dev service manager.
 *
 * Subcommands:
 *   start [name|all]
 *   stop  [name|all]
 *   restart <name|all>
 *   status [--json]
 *   logs <name> [--tail N] [--follow]
 *   clear-logs [name|all]
 *   task <task-name>             run a config-defined task with stop/lock/restart
 *
 * Services and tasks are defined in service-manager.config.mjs (or .json) at
 * the working directory. Services survive shell exit (detached + unref on
 * POSIX; non-detached + unref on Windows because cmd.exe + detached breaks
 * stdio fd inheritance).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, openSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import {
  IS_WIN, CWD,
  getConfig, getServices, getServiceNames, getService as getServiceSafe,
  getExternal, getTasks, ensureStateDir, taskLockFile,
  pidFile, logFile, metaFile,
  readPid, readMeta, isAlive, pidLooksLikeOurs, findPortOwnerPid,
  checkPort, httpHealth, waitFor, serviceState, formatUptime,
  getProcessStartTimeMs, normalizeCommand, buildWinCmdLine,
  snapshotProcesses, findSupervisorChain,
} from './_shared.mjs';

const COLOR = process.stdout.isTTY ? {
  reset: '\x1b[0m', dim: '\x1b[90m', red: '\x1b[31m', green: '\x1b[32m',
  yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m',
} : { reset: '', dim: '', red: '', green: '', yellow: '', cyan: '', bold: '' };

function fail(msg, code = 2) {
  console.error(`${COLOR.red}error:${COLOR.reset} ${msg}`);
  process.exit(code);
}

async function getService(name) {
  try { return await getServiceSafe(name); }
  catch (e) { fail(e.message); }
}

// Returns the set of task names that have a held lock right now.
async function heldTaskLocks() {
  const tasks = await getTasks();
  const held = new Set();
  for (const taskName of Object.keys(tasks)) {
    if (existsSync(await taskLockFile(taskName))) held.add(taskName);
  }
  return held;
}

// Returns a Map<serviceName, taskName> of services blocked by currently-held
// task locks (which task owns each block, for error messages).
async function blockedByTask() {
  const held = await heldTaskLocks();
  if (!held.size) return new Map();
  const tasks = await getTasks();
  const blocked = new Map();
  for (const taskName of held) {
    for (const svc of tasks[taskName]?.stopServices ?? []) {
      if (!blocked.has(svc)) blocked.set(svc, taskName);
    }
  }
  return blocked;
}

// Convenience wrapper that returns just the names, for the start/restart paths.
async function blockedServiceNames() {
  return new Set((await blockedByTask()).keys());
}

// ---------------------------------------------------------------- start ----

async function cmdStart(target) {
  await ensureStateDir();
  const blocked = await blockedServiceNames();
  if (target && target !== 'all' && blocked.has(target)) {
    fail(`task lock present; refusing to start "${target}"`, 1);
  }
  const targets = await resolveTargets(target);
  let hadFailure = false;
  for (const svc of targets) {
    const result = await startOne(svc, blocked);
    if (result === 'failed') hadFailure = true;
  }
  process.exit(hadFailure ? 1 : 0);
}

// Returns 'started' | 'already' | 'skipped' | 'failed'.
async function startOne(svc, blockedSet) {
  if (blockedSet?.has(svc.name)) {
    console.error(`${COLOR.yellow}skip ${svc.name}:${COLOR.reset} task lock present`);
    return 'skipped';
  }

  const st = await serviceState(svc);

  if (st.state === 'running') {
    console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} already running (pid ${st.pid}, port ${svc.port})`);
    return 'already';
  }
  if (st.state === 'starting') {
    console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} already starting (pid ${st.pid}); waiting for port ${svc.port}`);
    const up = await waitFor(() => checkPort(svc.port), { timeoutMs: 30_000 });
    if (!up) {
      console.error(`${COLOR.red}${svc.name}:${COLOR.reset} did not become ready in 30s`);
      return 'failed';
    }
    console.log(`${COLOR.green}${svc.name}:${COLOR.reset} ready`);
    return 'already';
  }
  // Pre-spawn orphan cleanup: if a previous manager session recorded a
  // supervisor chain and any chain entry is still alive (a watcher process
  // that out-survived its parent and keeps respawning its worker), kill it
  // before we spawn a parallel chain. Without this, a watcher that's
  // currently between worker respawns hides from the port-only state check —
  // `serviceState` reports `stopped`, we spawn a second tree, and now two
  // watchers fight for the port (EADDRINUSE crash loop).
  //
  // Only acts on recorded chain pids that still pass the PID-recycle guard,
  // so we never touch processes the manager didn't start.
  {
    const prevMeta = await readMeta(svc.name);
    const aliveEntries = (prevMeta?.supervisorChain ?? [])
      .filter((e) => e && Number.isFinite(e.pid) && isAlive(e.pid) && pidLooksLikeOurs(e.pid, e.startedAtMs));
    if (aliveEntries.length > 0) {
      const top = aliveEntries[aliveEntries.length - 1];
      console.log(`${COLOR.yellow}${svc.name}:${COLOR.reset} found ${aliveEntries.length} orphan supervisor process(es) from a previous session (pids: ${aliveEntries.map(e => e.pid).join(', ')}); cleaning up before start.`);
      killTree(top.pid);
      await waitFor(async () => !(await checkPort(svc.port)), { timeoutMs: 5_000, intervalMs: 200 });
    }
  }

  if (st.state === 'unmanaged') {
    // Re-check the port after orphan cleanup above: only refuse if something
    // we couldn't account for is still holding it.
    if (await checkPort(svc.port)) {
      console.error(`${COLOR.red}${svc.name}:${COLOR.reset} port ${svc.port} is in use by an UNMANAGED process. ` +
        `Refusing to adopt it. Stop that process, then retry.`);
      return 'failed';
    }
  }

  const pidPath = await pidFile(svc.name);
  if (existsSync(pidPath)) { try { unlinkSync(pidPath); } catch {} }

  const logPath = await logFile(svc.name);
  const logFd = openSync(logPath, 'w');

  // On Windows: invoke cmd.exe directly (NOT shell:true). shell:true breaks
  // both windowsHide (each child gets a visible console) and fd inheritance
  // for the log file. Without detached:true the child inherits our fds
  // correctly; Windows processes survive parent exit without DETACHED_PROCESS,
  // and child.unref() releases our event loop.
  const [userCmd, userArgs] = normalizeCommand(svc.command);
  const cmd  = IS_WIN ? 'cmd.exe' : userCmd;
  const args = IS_WIN
    ? ['/d', '/s', '/c', buildWinCmdLine(userCmd, userArgs)]
    : userArgs;

  const child = spawn(cmd, args, {
    cwd: svc.cwd ? path.resolve(CWD, svc.cwd) : CWD,
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
    shell: false,
    env: { ...process.env, ...(svc.env || {}) },
  });

  if (!child.pid) {
    console.error(`${COLOR.red}${svc.name}:${COLOR.reset} failed to spawn`);
    return 'failed';
  }

  writeFileSync(pidPath, String(child.pid));
  writeFileSync(await metaFile(svc.name), JSON.stringify({
    startedAt: new Date().toISOString(),
    port: svc.port,
    cmd: `${cmd} ${args.join(' ')}`,
    pid: child.pid,
  }, null, 2));

  child.unref();
  console.log(`${COLOR.cyan}${svc.name}:${COLOR.reset} spawned pid ${child.pid}; waiting for port ${svc.port}…`);

  const portTimeoutMs = (svc.startTimeoutSec ?? 180) * 1000;
  const portUp = await waitFor(() => checkPort(svc.port), { timeoutMs: portTimeoutMs });
  if (!portUp) {
    console.error(`${COLOR.red}${svc.name}:${COLOR.reset} port ${svc.port} did not open within ${portTimeoutMs/1000}s — check \`services logs ${svc.name} --tail 100\``);
    // Kill the wrapper tree AND clean state. Otherwise a slow build (e.g.
    // `nx build --skip-nx-cache`) that finishes after the timeout would still
    // spawn its child, bind the port, and surface as `unmanaged` on the next
    // status call — with the .pid file pointing at the now-dead wrapper.
    // Better to fail cleanly and let the user retry with a longer
    // startTimeoutSec than to leave orphan processes + stale state behind.
    // Apply the same PID-reuse guard stopOne uses: only kill if the PID still
    // looks like the wrapper we spawned (image + start time within tolerance).
    const timeoutMeta = await readMeta(svc.name);
    const expectedStart = timeoutMeta?.startedAt ? Date.parse(timeoutMeta.startedAt) : undefined;
    if (isAlive(child.pid) && pidLooksLikeOurs(child.pid, expectedStart)) {
      killTree(child.pid);
    }
    await cleanupState(svc.name);
    return 'failed';
  }

  // Resolve the real listener PID. On Windows the cmd.exe wrapper has already
  // exited; the long-lived worker is what owns the port.
  const ownerPid = findPortOwnerPid(svc.port);
  if (ownerPid && ownerPid !== child.pid) {
    writeFileSync(pidPath, String(ownerPid));
    const meta = (await readMeta(svc.name)) || {};
    meta.pid = ownerPid;
    meta.wrapperPid = child.pid;
    const actualStart = getProcessStartTimeMs(ownerPid);
    if (actualStart != null) meta.startedAt = new Date(actualStart).toISOString();
    // Record the supervisor chain (worker → wrappers → topmost ancestor that
    // is still one of our expected images). `stop` taskkill /T /F's the
    // topmost living entry, which takes out the entire watcher tree in one
    // shot — not just the leaf worker the supervisor would otherwise
    // respawn. Each entry carries a startedAt snapshot for PID-recycle
    // protection at kill time.
    const chainPids = findSupervisorChain(snapshotProcesses(), ownerPid, process.pid);
    if (chainPids.length > 0) {
      meta.supervisorChain = chainPids.map((p) => ({
        pid: p,
        startedAtMs: getProcessStartTimeMs(p),
      }));
    }
    writeFileSync(await metaFile(svc.name), JSON.stringify(meta, null, 2));
  }

  if (svc.healthUrl) {
    const healthOk = await waitFor(() => httpHealth(svc.port, svc.healthUrl, svc.healthExpect ?? 'ok'),
      { timeoutMs: (svc.healthTimeoutSec ?? 30) * 1000 });
    if (!healthOk) {
      console.error(`${COLOR.yellow}${svc.name}:${COLOR.reset} port ${svc.port} open but ${svc.healthUrl} did not respond OK`);
      return 'failed';
    }
  }

  console.log(`${COLOR.green}${svc.name}:${COLOR.reset} ready on port ${svc.port}`);
  return 'started';
}

// ----------------------------------------------------------------- stop ----

async function cmdStop(target) {
  await ensureStateDir();
  const targets = await resolveTargets(target);
  let hadFailure = false;
  for (const svc of targets) {
    const ok = await stopOne(svc);
    if (!ok) hadFailure = true;
  }
  process.exit(hadFailure ? 1 : 0);
}

async function stopOne(svc) {
  const pid = await readPid(svc.name);
  const meta = await readMeta(svc.name);

  if (!pid) {
    const portOpen = await checkPort(svc.port);
    if (portOpen) {
      console.error(`${COLOR.yellow}${svc.name}:${COLOR.reset} port ${svc.port} is open but no managed PID file exists. ` +
        `This is an UNMANAGED process; not killing it.`);
      return false;
    }
    console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} not running`);
    return true;
  }

  if (!isAlive(pid)) {
    console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} stale pid file (pid ${pid} not alive) — cleaning`);
    // Even with the leaf dead, a supervisor higher in the chain may still be
    // alive and respawning workers. Walk the recorded chain and kill the
    // topmost living entry so a subsequent `start` doesn't race a watcher
    // that's about to grab the port back.
    killSupervisorOrWorker(meta, pid);
    const portClosed = await waitFor(async () => !(await checkPort(svc.port)), { timeoutMs: 5_000, intervalMs: 200 });
    await cleanupState(svc.name);
    if (!portClosed) {
      console.error(`${COLOR.yellow}${svc.name}:${COLOR.reset} cleaned stale state but port ${svc.port} is still open — something else may be listening`);
      return false;
    }
    return true;
  }
  const expectedStart = meta?.startedAt ? Date.parse(meta.startedAt) : undefined;
  if (!pidLooksLikeOurs(pid, expectedStart)) {
    console.error(`${COLOR.red}${svc.name}:${COLOR.reset} pid ${pid} is alive but does not look like a process we spawned. ` +
      `Refusing to kill it. (Stale .pid removed.)`);
    await cleanupState(svc.name);
    return false;
  }

  console.log(`${COLOR.cyan}${svc.name}:${COLOR.reset} stopping pid ${pid}…`);
  // Prefer killing the topmost living supervisor recorded at start time —
  // taskkill /T /F propagates down through the whole watcher tree (e.g.
  // tsc-watch → cmd.exe → node main.js for a Nest dev server), so the
  // supervisor can't respawn the worker right after we kill it. Falls back
  // to the worker pid when no chain was recorded (older meta format) or
  // every chain entry is gone / has been PID-recycled.
  killSupervisorOrWorker(meta, pid);

  const gone = await waitFor(() => Promise.resolve(!isAlive(pid)), { timeoutMs: 10_000, intervalMs: 250 });
  if (!gone) {
    console.error(`${COLOR.red}${svc.name}:${COLOR.reset} pid ${pid} still alive after 10s`);
    return false;
  }
  const portClosed = await waitFor(async () => !(await checkPort(svc.port)), { timeoutMs: 10_000, intervalMs: 250 });
  await cleanupState(svc.name);

  if (!portClosed) {
    console.error(`${COLOR.yellow}${svc.name}:${COLOR.reset} pid is gone but port ${svc.port} is still open`);
    return false;
  }
  console.log(`${COLOR.green}${svc.name}:${COLOR.reset} stopped`);
  return true;
}

function killTree(pid) {
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch {}
    setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 3000).unref?.();
  }
}

// Kill the topmost still-alive entry in the recorded supervisor chain. Falls
// back to the worker pid when no chain is recorded or every chain entry has
// died / been PID-recycled. Iterating top-down means we kill at the highest
// surviving ancestor, so taskkill /T takes out everything beneath it in one
// shot — the worker dies with its supervisor and can't be respawned.
function killSupervisorOrWorker(meta, workerPid) {
  const chain = Array.isArray(meta?.supervisorChain) ? meta.supervisorChain : [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const entry = chain[i];
    if (!entry || !Number.isFinite(entry.pid) || !isAlive(entry.pid)) continue;
    if (!pidLooksLikeOurs(entry.pid, entry.startedAtMs)) continue;
    killTree(entry.pid);
    return;
  }
  killTree(workerPid);
}

async function cleanupState(name) {
  for (const f of [await pidFile(name), await metaFile(name)]) {
    try { if (existsSync(f)) unlinkSync(f); } catch {}
  }
}

// -------------------------------------------------------------- restart ----

async function cmdRestart(target) {
  if (!target) fail('restart requires <name|all>');
  await ensureStateDir();
  const blocked = await blockedByTask();
  const targets = await resolveTargets(target);
  // Refuse before stopping anything — otherwise "restart api while migrate
  // is running" would *stop* the api and then skip the start, leaving the
  // user worse off than they started.
  for (const svc of targets) {
    if (blocked.has(svc.name)) {
      fail(`task "${blocked.get(svc.name)}" lock present; refusing to restart "${svc.name}"`, 1);
    }
  }
  let hadFailure = false;
  for (const svc of targets) {
    if (!(await stopOne(svc))) hadFailure = true;
    const result = await startOne(svc);
    if (result === 'failed') hadFailure = true;
  }
  process.exit(hadFailure ? 1 : 0);
}

// --------------------------------------------------------------- status ----

async function cmdStatus(asJson) {
  await ensureStateDir();
  const services = await getServices();
  const external = await getExternal();
  const held = await heldTaskLocks();
  const rows = await Promise.all(services.map(serviceState));
  const extRows = await Promise.all(external.map(async (e) => ({
    name: e.name, port: e.port, portOpen: await checkPort(e.port), managed: false,
  })));

  if (asJson) {
    process.stdout.write(JSON.stringify({
      services: rows,
      external: extRows,
      taskLocks: [...held],
      generatedAt: new Date().toISOString(),
    }, null, 2) + '\n');
    process.exit(0);
  }

  console.log(`${COLOR.bold}Services${COLOR.reset}`);
  console.log('');
  console.log('  ' + 'SERVICE'.padEnd(16) + 'PORT'.padEnd(7) + 'PID'.padEnd(8) +
              'UPTIME'.padEnd(11) + 'PORT-OPEN'.padEnd(11) + 'STATE');
  console.log('  ' + '-'.repeat(64));

  const stateColor = { running: COLOR.green, stopped: COLOR.dim, starting: COLOR.yellow, unmanaged: COLOR.red };
  for (const r of rows) {
    console.log('  ' +
      r.name.padEnd(16) +
      String(r.port).padEnd(7) +
      String(r.pid ?? '-').padEnd(8) +
      formatUptime(r.uptimeSec).padEnd(11) +
      (r.portOpen ? 'yes' : 'no').padEnd(11) +
      (stateColor[r.state] || '') + r.state + COLOR.reset);
  }
  for (const e of extRows) {
    console.log('  ' + e.name.padEnd(16) + String(e.port).padEnd(7) + '-'.padEnd(8) +
                '-'.padEnd(11) + (e.portOpen ? 'yes' : 'no').padEnd(11) +
                COLOR.dim + 'external' + COLOR.reset);
  }

  const running = rows.filter((r) => r.state === 'running').length;
  const unmanaged = rows.filter((r) => r.state === 'unmanaged').length;
  console.log('');
  console.log(`  ${running}/${rows.length} managed services running` +
    (unmanaged ? `  ${COLOR.red}(${unmanaged} unmanaged port collision${unmanaged > 1 ? 's' : ''})${COLOR.reset}` : ''));
  if (held.size) {
    console.log(`  ${COLOR.yellow}task locks held:${COLOR.reset} ${[...held].join(', ')}`);
  }
  process.exit(0);
}

// ----------------------------------------------------------------- logs ----

async function cmdLogs(name, opts) {
  if (!name) fail('logs requires <name>');
  const svc = await getService(name);
  const file = await logFile(svc.name);
  if (!existsSync(file)) {
    console.log(`${COLOR.dim}(no log file at ${file})${COLOR.reset}`);
    process.exit(0);
  }
  if (opts.follow) { await followLog(file); return; }
  const tail = opts.tail ?? 100;
  const out = await readTail(file, tail);
  process.stdout.write(out);
  process.exit(0);
}

async function readTail(file, lines) {
  if (!Number.isFinite(lines) || lines <= 0) lines = 100;
  const chunkSize = 64 * 1024;
  const fh = await fsOpen(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size === 0) return '';
    let pos = size;
    const pieces = [];
    let collected = 0;
    while (pos > 0 && collected <= lines) {
      const start = Math.max(0, pos - chunkSize);
      const length = pos - start;
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, start);
      pieces.unshift(buf);
      collected += (buf.toString('utf8').match(/\n/g) || []).length;
      pos = start;
    }
    const text = Buffer.concat(pieces).toString('utf8');
    let arr = text.split('\n');
    if (pos > 0 && arr.length > 0) arr.shift();
    if (arr.length > 0 && arr[arr.length - 1] === '') arr.pop();
    const tail = arr.slice(-lines);
    return tail.length ? tail.join('\n') + '\n' : '';
  } finally { await fh.close(); }
}

async function followLog(file) {
  let pos = statSync(file).size;
  console.log(`${COLOR.dim}(following ${file}; Ctrl+C to stop)${COLOR.reset}`);
  const tick = async () => {
    try {
      const { size } = statSync(file);
      if (size < pos) pos = 0;
      if (size > pos) {
        const fh = await fsOpen(file, 'r');
        try {
          const len = size - pos;
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, pos);
          process.stdout.write(buf);
          pos = size;
        } finally { await fh.close(); }
      }
    } catch {}
  };
  setInterval(tick, 500);
  await new Promise(() => {});
}

// ----------------------------------------------------------- clear-logs ----

async function cmdClearLogs(target) {
  await ensureStateDir();
  const targets = await resolveTargets(target);
  for (const svc of targets) {
    const f = await logFile(svc.name);
    if (existsSync(f)) {
      try { writeFileSync(f, ''); console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} cleared ${f}`); }
      catch (e) { console.error(`${COLOR.red}${svc.name}:${COLOR.reset} ${e.message}`); }
    } else {
      console.log(`${COLOR.dim}${svc.name}:${COLOR.reset} (no log)`);
    }
  }
  process.exit(0);
}

// ----------------------------------------------------------------- task ----

// Run a configured task with the same coordination guarantees as the original
// db:migrate: stop listed services, hold a lock under .dev-services/, run the
// command with full stdio, clean lock in finally and on signals, restart only
// services that were running before.
async function cmdTask(taskName) {
  if (!taskName) fail('task requires <task-name>');
  const tasks = await getTasks();
  const task = tasks[taskName];
  if (!task) fail(`unknown task "${taskName}". Defined tasks: ${Object.keys(tasks).join(', ') || '(none)'}`);
  await ensureStateDir();

  const lockPath = await taskLockFile(taskName);
  if (existsSync(lockPath)) fail(`task "${taskName}" already in progress (lock: ${lockPath}); refusing to overlap`, 1);

  // Refuse to start if ANY other in-flight task already holds a block on one
  // of our target services — otherwise two tasks that both stop the api can
  // run concurrently and race on shared state (the DB, fixture files, etc.).
  const blocked = await blockedByTask();
  for (const name of task.stopServices ?? []) {
    if (blocked.has(name)) {
      fail(`task "${blocked.get(name)}" is currently holding "${name}"; refusing to start "${taskName}" concurrently`, 1);
    }
  }

  const services = await getServices();
  const stopList = task.stopServices ?? [];
  const stoppedOnEntry = [];
  for (const name of stopList) {
    const svc = services.find((s) => s.name === name);
    if (!svc) fail(`task "${taskName}".stopServices references unknown service "${name}"`);
    const st = await serviceState(svc);
    if (st.state === 'unmanaged') fail(`service "${name}" port is held by UNMANAGED process; aborting task`, 1);
    if (st.state === 'running' || st.state === 'starting') {
      console.log(`${COLOR.cyan}task ${taskName}:${COLOR.reset} stopping ${name}`);
      if (!(await stopOne(svc))) fail(`could not stop ${name} cleanly`, 1);
      const closed = await waitFor(async () => !(await checkPort(svc.port)), { timeoutMs: 10_000, intervalMs: 250 });
      if (!closed) fail(`${name} port ${svc.port} did not close; aborting`, 1);
      stoppedOnEntry.push(svc);
    }
  }

  writeFileSync(lockPath, JSON.stringify({
    startedAt: new Date().toISOString(),
    stoppedOnEntry: stoppedOnEntry.map((s) => s.name),
    pid: process.pid,
  }, null, 2));

  let lockRemoved = false;
  const onSignal = (sig) => () => {
    if (!lockRemoved) { lockRemoved = true; try { unlinkSync(lockPath); } catch {} }
    console.error(`${COLOR.yellow}task ${taskName}:${COLOR.reset} received ${sig} — exiting`);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  const sigint  = onSignal('SIGINT');
  const sigterm = onSignal('SIGTERM');
  const sigbreak = IS_WIN ? onSignal('SIGBREAK') : null;
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  if (sigbreak) process.on('SIGBREAK', sigbreak);

  let taskExit = 0;
  try {
    console.log(`${COLOR.cyan}task ${taskName}:${COLOR.reset} running`);
    const [userCmd, userArgs] = normalizeCommand(task.command);
    // Mirror the service-spawn pattern: on Windows invoke cmd.exe directly
    // with a properly-quoted command line so args with spaces survive
    // re-tokenization. shell:false because we're invoking cmd.exe ourselves.
    const cmd  = IS_WIN ? 'cmd.exe' : userCmd;
    const args = IS_WIN
      ? ['/d', '/s', '/c', buildWinCmdLine(userCmd, userArgs)]
      : userArgs;
    const res = spawnSync(cmd, args, {
      cwd: task.cwd ? path.resolve(CWD, task.cwd) : CWD,
      stdio: 'inherit',
      env: { ...process.env, ...(task.env || {}) },
      shell: false,
    });
    taskExit = res.status ?? 1;
  } finally {
    try { unlinkSync(lockPath); } catch {}
    lockRemoved = true;
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
    if (sigbreak) process.off('SIGBREAK', sigbreak);
  }

  if (taskExit !== 0) {
    console.error(`${COLOR.red}task ${taskName}:${COLOR.reset} exited with code ${taskExit}`);
    if (stoppedOnEntry.length) {
      console.error(`${COLOR.yellow}task ${taskName}:${COLOR.reset} not restarting services (task failed). ` +
        `Inspect, fix, then restart manually: services start ${stoppedOnEntry.map(s => s.name).join(' ')}`);
    }
    process.exit(taskExit);
  }

  for (const svc of stoppedOnEntry) {
    console.log(`${COLOR.cyan}task ${taskName}:${COLOR.reset} restarting ${svc.name}`);
    const result = await startOne(svc);
    if (result === 'failed') {
      console.error(`${COLOR.red}task ${taskName}:${COLOR.reset} ${svc.name} failed to restart`);
      process.exit(1);
    }
  }
  console.log(`${COLOR.green}task ${taskName}:${COLOR.reset} done`);
  process.exit(0);
}

// --------------------------------------------------------------- common ----

async function resolveTargets(target) {
  const services = await getServices();
  if (!target || target === 'all') return services;
  return [await getService(target)];
}

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.flags.json = true;
    else if (a === '--follow' || a === '-f') out.flags.follow = true;
    else if (a === '--tail') {
      const next = argv[i + 1];
      const n = next && !next.startsWith('-') ? Number(next) : NaN;
      if (Number.isFinite(n) && n > 0) { out.flags.tail = n; i++; }
      else fail('`--tail` requires a positive integer');
    }
    else if (a.startsWith('--tail=')) {
      const n = Number(a.slice('--tail='.length));
      if (!Number.isFinite(n) || n <= 0) fail('`--tail=<N>` requires a positive integer');
      out.flags.tail = n;
    }
    else out._.push(a);
  }
  return out;
}

async function printHelp() {
  const names = (await getServiceNames().catch(() => [])).join(', ') || '(no config found)';
  console.log(`services <subcommand>

Subcommands:
  start [name|all]                    Start one or all managed services
  stop  [name|all]                    Stop one or all managed services
  restart <name|all>                  Restart
  status [--json]                     One-shot status (--json for machine-readable)
  logs <name> [--tail N] [--follow]   Tail logs (default --tail 100)
  clear-logs [name|all]               Truncate log files
  task <task-name>                    Run a config-defined task (stops services + holds lock)

Services: ${names}
Config:   ./service-manager.config.mjs|.js|.json
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [sub, ...rest] = args._;

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    await printHelp();
    process.exit(sub ? 0 : 2);
  }

  switch (sub) {
    case 'start':       await cmdStart(rest[0]); break;
    case 'stop':        await cmdStop(rest[0]); break;
    case 'restart':     await cmdRestart(rest[0]); break;
    case 'status':      await cmdStatus(!!args.flags.json); break;
    case 'logs':        await cmdLogs(rest[0], { tail: args.flags.tail, follow: !!args.flags.follow }); break;
    case 'clear-logs':  await cmdClearLogs(rest[0]); break;
    case 'task':        await cmdTask(rest[0]); break;
    default: fail(`unknown subcommand "${sub}". Try \`services help\`.`);
  }
}

main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
