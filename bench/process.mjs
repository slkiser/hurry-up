import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { check, hash, token, directory, writeJSON } from './util.mjs';
import { windowsAclEnvironment } from '../src/store.mjs';

// Identity is checked again before recovery signals. An executable name is never a target.
// allowExited: the identity of a child this process just spawned and has not reaped yet, even if it already exited (a zombie):
// only the spawn handler uses it. Everywhere else an exited process has no identity (it is not alive).
export function processIdentity(pid, { allowExited = false } = {}) {
  try {
    if (process.platform === 'linux') {
      const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = s.slice(s.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z' && !allowExited) return null;
      return hash([fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), fields[19]]);
    }
    if (process.platform === 'win32') {
      // .NET only (Get-Process autoloads a module, which can outlast the timeout on a fresh runner), with the environment
      // PowerShell needs to start (the same set the product's Windows state check passes).
      const env = windowsAclEnvironment(process.env, '', false);
      const out = execFileSync(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `[System.Diagnostics.Process]::GetProcessById(${Number(pid)}).StartTime.ToUniversalTime().Ticks`
        ],
        { encoding: 'utf8', timeout: 15000, windowsHide: true, env }
      );
      const ticks = out.trim();
      return /^\d+$/.test(ticks) ? hash(ticks) : null;
    }
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return out && (allowExited || !/\sZ\S*$/.test(out)) ? hash(out.replace(/\s+\S+$/, '')) : null;
  } catch {
    return null;
  }
}
// A CLI's own helpers (MCP servers, hook runners) finish shutting down just after it exits: Codex 0.147.0 that errors out on a
// failed provider stream leaves them for under a second (live round 16). Only descendants still running after this grace are
// left for the bench to stop. Returns whether any still run.
export const EXIT_GRACE_MS = 3000;
export async function descendantsOutlive(
  record,
  { graceMs = EXIT_GRACE_MS, isAlive = alive, now = Date.now, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}
) {
  const members = record?.members ?? [],
    until = now() + graceMs;
  for (;;) {
    if (!members.some(isAlive)) return false;
    if (now() >= until) return true;
    await wait(Math.min(50, Math.max(1, until - now())));
  }
}
export function alive(record) {
  return Boolean(record.identity && processIdentity(record.pid) === record.identity);
}
export function collectDescendants(record) {
  if (!record) return;
  if (process.platform === 'win32' && record.jobName) return;
  if (process.platform === 'win32') {
    try {
      // No cmdlets (Get-CimInstance and ConvertTo-Json autoload modules): WMI through its type accelerator, one "pid parent" per line.
      const raw = execFileSync(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "foreach($p in ([wmisearcher]'SELECT ProcessId,ParentProcessId FROM Win32_Process').Get()){[string]$p.ProcessId+' '+[string]$p.ParentProcessId}"
        ],
        { encoding: 'utf8', timeout: 15000, windowsHide: true, env: windowsAclEnvironment(process.env, '', false) }
      );
      const rows = raw
        .split(/\r?\n/)
        .map(l => l.trim().split(' ').map(Number))
        .filter(r => r.length === 2 && r.every(Number.isSafeInteger))
        .map(([ProcessId, ParentProcessId]) => ({ ProcessId, ParentProcessId }));
      check(rows.length > 0, 'DESCENDANT_INSPECTION', 'No process list.');
      const ids = new Set([record.pid, ...(record.members ?? []).map(x => x.pid)]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const p of rows)
          if (ids.has(p.ParentProcessId) && !ids.has(p.ProcessId)) {
            ids.add(p.ProcessId);
            changed = true;
          }
      }
      record.members ??= [];
      for (const pid of ids)
        if (pid !== record.pid && !record.members.some(m => m.pid === pid)) {
          const identity = processIdentity(pid);
          if (identity) record.members.push({ pid, identity, group: false });
        }
    } catch {
      record.descendantInspectionFailed = true;
    }
    return;
  }
  if (!record.group) return;
  try {
    const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 3000 })
      .trim()
      .split('\n')
      .map(x => x.trim().split(/\s+/).map(Number));
    const ids = new Set([record.pid, ...(record.members ?? []).map(x => x.pid)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pid, ppid, pgid] of rows)
        if (pid !== record.pid && !ids.has(pid) && (ids.has(ppid) || pgid === record.pid)) {
          ids.add(pid);
          changed = true;
        }
    }
    record.members ??= [];
    for (const pid of ids)
      if (pid !== record.pid && !record.members.some(m => m.pid === pid)) {
        const identity = processIdentity(pid);
        if (identity) record.members.push({ pid, identity, group: false });
      }
  } catch {
    record.descendantInspectionFailed = true;
  }
}
export async function terminate(record) {
  if (process.platform === 'win32' && record.jobName) {
    check(/^Local\\HurryUpBench_[a-f0-9]{48}$/.test(record.jobName), 'JOB_IDENTITY', 'Invalid job identity.');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        fileURLToPath(new URL('./windows-job.ps1', import.meta.url)),
        '-Action',
        'stop',
        '-JobName',
        record.jobName
      ],
      { timeout: 20000, windowsHide: true, stdio: 'ignore' }
    );
    if (alive(record))
      execFileSync('taskkill.exe', ['/PID', String(record.pid), '/T', '/F'], { timeout: 10000, windowsHide: true, stdio: 'ignore' });
    for (let i = 0; i < 80 && alive(record); i++) await delay(25);
    check(!alive(record), 'JOB_ALIVE', 'Owned Windows supervisor did not exit.', 1);
    record.jobVerified = true;
    return true;
  }
  check(!record.descendantInspectionFailed, 'DESCENDANT_INSPECTION', 'Cannot prove owned descendant identity; recovery remains required.');
  for (const child of (record.members ?? []).slice().reverse()) await terminate(child);
  if (!alive(record)) {
    check(!processIdentity(record.pid), 'PROCESS_REUSED', 'Process identity changed; refusing termination.');
    return true;
  }
  if (process.platform === 'win32') {
    // taskkill /T operates on this verified owned root, never an image-name pattern.
    execFileSync('taskkill.exe', ['/PID', String(record.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
  } else {
    try {
      process.kill(record.group ? -record.pid : record.pid, 'SIGTERM');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
    for (let i = 0; i < 30 && alive(record); i++) await delay(50);
    if (alive(record)) process.kill(record.group ? -record.pid : record.pid, 'SIGKILL');
  }
  for (let i = 0; i < 40 && alive(record); i++) await delay(50);
  check(!alive(record), 'PROCESS_ALIVE', 'Owned process did not exit.', 1);
  return true;
}
let runSignal;
export function setRunSignal(signal) {
  runSignal = signal;
}
// Windows: the program the bench starts and its exact command line. A program's arguments are quoted for CreateProcess (the
// rules CommandLineToArgvW and the C runtime parse). A .cmd/.bat shim (pnpm.cmd, npm.cmd) runs through cmd.exe /d /s /c with
// the whole line in one outer pair of quotes and every part in its own quotes, passed verbatim: cmd.exe does not read
// backslash-escaped quotes, so quoting that line again as one argument breaks it ("'\"\"C:\\...\\pnpm.cmd\"' is not
// recognized"). The selected PATH shim itself runs (any local policy wrapper included), never an alternate entry point.
export function windowsQuote(value) {
  const s = String(value);
  if (s && !/[\s"]/.test(s)) return s;
  let out = '"',
    slashes = 0;
  for (const c of s) {
    if (c === '\\') {
      slashes++;
      continue;
    }
    out += c === '"' ? '\\'.repeat(slashes * 2 + 1) + c : '\\'.repeat(slashes) + c;
    slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2) + '"';
}
// Windows names are case-insensitive: keep one entry per name, as Node's spawn does (sorted keys, first match wins).
export function windowsEnvironment(env) {
  const out = {},
    seen = new Set();
  for (const key of Object.keys(env).sort())
    if (!seen.has(key.toUpperCase())) {
      seen.add(key.toUpperCase());
      out[key] = env[key];
    }
  return out;
}
export function windowsInvocation(executable, args, env = process.env, exists = fs.existsSync) {
  const w = path.win32,
    get = name => {
      const key = Object.keys(env ?? {}).find(k => k.toUpperCase() === name);
      return key ? env[key] : undefined;
    };
  let command = executable;
  if (!w.isAbsolute(command))
    command =
      (get('PATH') ?? '')
        .split(';')
        .filter(Boolean)
        .flatMap(p => ['.exe', '.com', '.cmd', ''].map(ext => w.join(p, command + ext)))
        .find(p => exists(p)) ?? command;
  if (/\.(?:cmd|bat)$/i.test(command)) {
    check(
      [command, ...args].every(x => !/[\r\n"%!]/.test(x)),
      'WINDOWS_SHELL_ARGUMENT',
      'Command-shell shim arguments must not contain expansion or quote characters.',
      2
    );
    const shell = get('COMSPEC') ?? w.join(get('SYSTEMROOT') ?? 'C:\\Windows', 'System32', 'cmd.exe');
    return { executable: shell, commandLine: `${windowsQuote(shell)} /d /s /c "${[command, ...args].map(x => `"${x}"`).join(' ')}"` };
  }
  return { executable: command, commandLine: [command, ...args].map(windowsQuote).join(' ') };
}
export function launch(
  executable,
  args,
  {
    cwd,
    env,
    wallMs = 30000,
    maxBytes = 4 * 1024 * 1024,
    input,
    keepOpen = false,
    onSpawn = () => {},
    onData = () => {},
    onUpdate = () => {},
    signal = runSignal,
    ignoreAbort = false
  } = {}
) {
  if (ignoreAbort) signal = undefined;
  if (signal?.aborted) {
    return { result: Promise.resolve({ code: null, watchdog: true, stdout: '', stderr: '', durationMs: 0 }), stop: async () => {} };
  }
  check(Number.isFinite(wallMs) && wallMs > 0, 'WALL_BOUND', 'A process wall-time bound is required.');
  let [command, argv] = nodeScript(executable, args),
    job;
  if (process.platform === 'win32') {
    const started = windowsInvocation(command, argv, env ?? process.env);
    command = started.executable;
    argv = started.commandLine;
    const base = directory(env?.TMPDIR ?? fs.realpathSync(os.tmpdir()));
    const root = fs.mkdtempSync(path.join(base, 'hurry-up-job-')),
      nonce = token();
    job = {
      root,
      jobName: 'Local\\HurryUpBench_' + nonce,
      barrier: path.join(root, 'journal-ready'),
      result: path.join(root, 'result.json')
    };
    const request = path.join(root, 'request.json');
    writeJSON(
      request,
      { ...job, executable: command, commandLine: argv, cwd: cwd ?? process.cwd(), env: windowsEnvironment(env ?? process.env) },
      true
    );
    command = 'powershell.exe';
    argv = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      fileURLToPath(new URL('./windows-job.ps1', import.meta.url)),
      '-Request',
      request
    ];
  }
  const child = spawn(command, argv, {
    cwd,
    env,
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let record,
    timer,
    scan,
    watchdog = false,
    outputLimited = false,
    total = 0,
    stdout = '',
    stderr = '',
    stopError,
    failed = false;
  const started = Date.now();
  const stop = async () => {
    if (record)
      try {
        collectDescendants(record);
        onUpdate(record);
        await terminate(record);
      } catch (e) {
        stopError = e.code || 'STOP_FAILED';
      }
  };
  const result = new Promise((resolve, reject) => {
    child.once('error', e => {
      if (job) fs.rmSync(job.root, { recursive: true, force: true });
      reject(e);
    });
    child.once('spawn', () => {
      // A short-lived child can already have exited (unreaped) on a slow machine: its identity is still readable here.
      record = {
        pid: child.pid,
        identity: processIdentity(child.pid, { allowExited: true }),
        group: process.platform !== 'win32',
        started,
        members: [],
        ...(job ? { jobName: job.jobName, jobDirectory: job.root, jobVerified: false } : {})
      };
      try {
        check(record.identity, 'PROCESS_IDENTITY', 'Cannot establish process identity.');
        onSpawn(record);
        if (job) fs.writeFileSync(job.barrier, 'journaled', { flag: 'wx', mode: 0o600 });
      } catch (e) {
        // Report what the child itself said: wait for it to close, then reject with its exit code and the tail of its stderr.
        failed = true;
        child.kill();
        child.once('close', (code, sig) => {
          e.detail = { ...e.detail, exitCode: code, signal: sig, stderr: stderr.slice(-2000) };
          reject(e);
        });
        return;
      }
      scan = setInterval(() => {
        collectDescendants(record);
        onUpdate(record);
      }, 250);
      timer = setTimeout(() => {
        watchdog = true;
        void stop();
      }, wallMs);
    });
    for (const [stream, label] of [
      [child.stdout, 'stdout'],
      [child.stderr, 'stderr']
    ])
      stream.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          outputLimited = true;
          void stop();
          return;
        }
        const text = chunk.toString('utf8');
        if (label === 'stdout') stdout += text;
        else stderr += text;
        onData(text, label);
      });
    child.once('close', (code, sig) => {
      if (failed) return;
      clearTimeout(timer);
      clearInterval(scan);
      if (job && record && fs.existsSync(job.result)) {
        try {
          const receipt = JSON.parse(fs.readFileSync(job.result, 'utf8').replace(/^\uFEFF/, ''));
          record.jobVerified = receipt.empty === true && receipt.jobName === record.jobName;
        } catch {
          stopError = 'JOB_RECEIPT';
        }
      }
      if (record) {
        collectDescendants(record);
        onUpdate(record);
      }
      signal?.removeEventListener('abort', abort);
      resolve({ code, signal: sig, stdout, stderr, watchdog, outputLimited, stopError, durationMs: Date.now() - started, process: record });
    });
  });
  const abort = () => {
    watchdog = true;
    void stop();
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  child.stdin.on('error', () => {});
  if (!keepOpen) child.stdin.end(input);
  else if (input) child.stdin.write(input);
  return {
    child,
    result,
    stop,
    get record() {
      return record;
    }
  };
}
export async function command(executable, args, options) {
  return launch(executable, args, options).result;
}
export async function requireCommand(executable, args, options) {
  const r = await command(executable, args, options);
  // The command and how it failed travel with the error (detail.stderr is dropped from any retained evidence by redact()).
  if (!(r.code === 0 && !r.watchdog && !r.outputLimited))
    throw Object.assign(
      new Error(
        `A bounded preparation or lifecycle command failed: ${path.basename(executable)} ${args[0] ?? ''} (exit ${r.code}${r.watchdog ? ', timed out' : ''}${r.outputLimited ? ', output limit' : ''}).`
      ),
      {
        code: 'COMMAND_FAILED',
        exitCode: 1,
        detail: {
          command: path.basename(executable),
          verb: args[0] ?? null,
          exitCode: r.code,
          watchdog: r.watchdog === true,
          stderr: r.stderr.slice(-1500)
        }
      }
    );
  return r;
}
// macOS kernel policy: the CLI and descendants may connect only to this attempt's loopback gateway.
// Hidden paths (the trusted task store) are denied to reads and writes by real path; `hide` is empty by default.
export function hiddenRules(hide = []) {
  return hide
    .map(p => {
      const real = fs.realpathSync(p);
      check(!/["\\\r\n]/.test(real), 'SANDBOX_PATH', 'Sandbox paths must not contain quotes, backslashes or newlines.', 2);
      return ` (deny file-read* file-write* (subpath ${JSON.stringify(real)}))`;
    })
    .join('');
}
export function loopbackSandbox(port, executable, args, { hide = [] } = {}) {
  check(
    process.platform === 'darwin',
    'PROBE_CONFINEMENT',
    'Loopback probes currently require macOS sandbox-exec. Other platforms must not run unconfined.',
    2
  );
  check(Number.isInteger(port) && port > 0 && port < 65536, 'PROBE_PORT', 'Invalid loopback port.');
  const policy = `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${port}"))${hiddenRules(hide)}`;
  return { executable: '/usr/bin/sandbox-exec', args: ['-p', policy, executable, ...args] };
}
const nodeScript = (executable, args) => {
  const script = /\.(?:mjs|cjs|js)$/.test(executable);
  return script ? [process.execPath, [executable, ...args]] : [executable, args];
};
// Scripts run through the current Node binary, matching launch().
export function confinedCommand(port, executable, args, options) {
  const [e, a] = nodeScript(executable, args);
  return loopbackSandbox(port, e, a, options);
}
// Live cells with isolation.hideTaskStore: network stays open (the CLI must reach its gateway); only the store is denied.
// sandbox-exec cannot nest, so a CLI that applies its own Seatbelt profile to tools (Codex) is refused at planning.
export function hiddenCommand(hide, executable, args) {
  check(process.platform === 'darwin', 'STORE_DENIAL', 'Task-store read denial currently requires macOS sandbox-exec.', 2);
  check(hide.length > 0, 'STORE_DENIAL', 'Nothing to hide.');
  const [e, a] = nodeScript(executable, args);
  return { executable: '/usr/bin/sandbox-exec', args: ['-p', '(version 1) (allow default)' + hiddenRules(hide), e, ...a] };
}
// Prove, under the exact wrapper, that a probe file in the store is unreadable while the workspace stays readable.
export async function storeDenied(wrap, store, { cwd, env }) {
  const probe = path.join(store, '.read-probe-' + token());
  fs.writeFileSync(probe, 'hidden', { flag: 'wx', mode: 0o600 });
  try {
    const script = `const fs=require('fs');let hidden=false;try{fs.readFileSync(${JSON.stringify(probe)});}catch{hidden=true;}try{fs.readdirSync(${JSON.stringify(cwd)});}catch{process.exit(9);}process.exit(hidden?0:8);`;
    const c = wrap(process.execPath, ['-e', script]),
      r = await command(c.executable, c.args, { cwd, env, wallMs: 10000, ignoreAbort: true });
    check(r.code === 0 && !r.watchdog, 'STORE_DENIAL', 'Task-store read denial self-check failed.');
    return true;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
// Prove the policy denies a different live loopback listener before the CLI starts.
export async function loopbackDenied(port, { cwd, env }) {
  const http = await import('node:http'),
    server = http.createServer((req, res) => {
      res.writeHead(204);
      res.end();
    });
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    const control = loopbackSandbox(port, process.execPath, [
      '-e',
      `fetch(${JSON.stringify(`http://127.0.0.1:${server.address().port}/`)}).then(()=>process.exit(8),()=>process.exit(0))`
    ]);
    const denied = await command(control.executable, control.args, { cwd, env, wallMs: 10000, ignoreAbort: true });
    check(denied.code === 0 && !denied.watchdog, 'PROBE_POLICY', 'Kernel network confinement self-check failed.');
    return true;
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
}
// Traffic-free inspection: on macOS deny all network to the CLI and its descendants
// (version/help must never trigger host update checks or fetches). Elsewhere unconfined.
export function offlineCommand(executable, args, platform = process.platform) {
  const [e, a] = nodeScript(executable, args);
  return platform === 'darwin'
    ? { executable: '/usr/bin/sandbox-exec', args: ['-p', '(version 1) (allow default) (deny network*)', e, ...a], confined: true }
    : { executable: e, args: a, confined: false };
}
