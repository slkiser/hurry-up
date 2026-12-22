import { timeLeft } from '../src/store.mjs';
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { execFileSync } from 'node:child_process';

// Whether any process of this host CLI is running for this user: true, false, or null when it cannot be told (Windows, or ps
// failed). Only the executable (or, for node/bun/python launchers, the script) is compared, never other arguments.
export const HOST_NAMES = {
  codex: ['codex'],
  claude: ['claude'],
  opencode: ['opencode'],
  pi: ['pi'],
  grok: ['grok', 'gork', 'xai-grok-pager'],
  antigravity: ['agy', 'antigravity'],
  copilot: ['copilot'],
  cursor: ['cursor', 'cursor-agent', 'Cursor']
};
// Grok's installer (x.ai/cli/install.sh) links
// ~/.grok/bin/grok to its download, grok-<platform> (grok-macos-aarch64, grok-linux-x86_64): Linux names a process by that
// file. A copy kept by version is grok-<version>.
export const HOST_PATTERNS = { grok: /^grok-(?:\d+\.\d+\.\d+|(?:macos|linux|windows)-)/ };
export function hostProcessRunning(host, executable) {
  if (process.platform === 'win32') return null;
  // comm is the executable's own path (whole, spaces included); args is the command line, whose words cannot be split back
  // into argv when a path contains spaces. Both are read; if either cannot be, the answer is unknown (null).
  const ps = field =>
    execFileSync('/bin/ps', ['-A', '-o', `pid=,${field}=`], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  let args, comm;
  try {
    args = ps('args');
    comm = ps('comm');
  } catch {
    return null;
  }
  return hostProcessIn(args, host, executable, [process.pid, process.ppid], comm);
}
// A process is this host CLI when its executable (comm) is, or, for a node/bun/deno/python launcher, when the script it runs
// is; a process that renamed its own command line (process.title) is matched by that name. The script is read from the command
// line: each path that ends at a space before the first option is a candidate, so a script path with spaces is still found (a
// false match only keeps a record 'running'). Without comm (tests, or a ps that lacks it) the first word stands in for it.
export function hostProcessIn(psOutput, host, executable, self = [process.pid, process.ppid], commOutput) {
  const strip = token => basename(token ?? '').replace(/\.(?:js|mjs|cjs|exe|cmd)$/, '');
  const exact = new Set([...(HOST_NAMES[host] ?? []), ...(executable ? [executable] : [])].map(strip)),
    pattern = HOST_PATTERNS[host];
  const names = { has: name => exact.has(name) || Boolean(pattern?.test(name)) };
  const interpreter = name => /^(?:node|bun|deno|python\d*(?:\.\d+)?)$/.test(name);
  const rows = text =>
    new Map(
      (text ?? '')
        .split('\n')
        .map(line => /^\s*(\d+)\s+(.+?)\s*$/.exec(line))
        .filter(Boolean)
        .map(m => [Number(m[1]), m[2]])
    );
  const commands = rows(psOutput),
    executables = commOutput === undefined ? null : rows(commOutput);
  const leading = text => {
    const out = [];
    let path = '';
    for (const word of text.split(' ')) {
      if (path && word.startsWith('-')) break;
      path = path ? `${path} ${word}` : word;
      if (word) out.push(path);
    }
    return out;
  };
  for (const [pid, command] of commands) {
    if (self.includes(pid)) continue;
    let exe = executables ? executables.get(pid) : command.split(' ')[0];
    // A process that started or ended between the two ps reads has no comm: every leading path of its command line is tried.
    if (exe === undefined) {
      if (leading(command).some(path => names.has(strip(path)))) return true;
      exe = leading(command).find(path => interpreter(strip(path)));
      if (!exe) continue;
    }
    if (names.has(strip(exe))) return true;
    // The command line starts with the executable's path, or (a renamed process, or argv[0] as typed) with one word.
    const argv0 = command.startsWith(exe) ? exe : command.split(' ')[0];
    if (argv0 !== exe && names.has(strip(argv0))) return true;
    if (!interpreter(strip(exe))) continue;
    const words = command.slice(argv0.length).trim().split(' ').filter(Boolean),
      first = words.findIndex(word => !word.startsWith('-'));
    if (first >= 0 && leading(words.slice(first).join(' ')).some(script => names.has(strip(script)))) return true;
  }
  return false;
}

// The CLI process that started this hook, as { pid, executable }: the hook's parent, or the first process above it through
// shells only (a CLI that runs hooks with sh -c). Any other process in between ends the search, so a CLI started from
// another one's terminal is never taken for it. null when not found or the platform cannot tell (Windows): a wrong pid would
// let uninstall treat a running session as ended, so nothing is assumed.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'tcsh', 'csh']);
export function hostAncestor(host, { start = process.ppid, row = processRow, platform = process.platform } = {}) {
  if (platform === 'win32') return null;
  for (let pid = start, level = 0; Number.isSafeInteger(pid) && pid > 1 && level < 4; level++) {
    const r = row(pid);
    if (!r) return null;
    if (hostProcessIn(`${pid} ${r.args}`, host, undefined, [], `${pid} ${r.comm}`))
      return { pid, executable: r.comm, ...(r.started ? { started: r.started } : {}) };
    // macOS names a process by the path it was started as: a link (~/.grok/bin/agent) is also tried as the file it names.
    const real = r.comm.startsWith('/')
      ? (() => {
          try {
            return realpathSync(r.comm);
          } catch {
            return null;
          }
        })()
      : null;
    if (real && real !== r.comm && hostProcessIn(`${pid} ${real}`, host, undefined, [], `${pid} ${real}`))
      return { pid, executable: r.comm, ...(r.started ? { started: r.started } : {}) };
    if (!SHELLS.has(basename(r.comm).replace(/^-/, ''))) return null;
    pid = r.ppid;
  }
  return null;
}
// One process's parent, executable path and command line (Linux /proc; elsewhere ps), or null. A sandboxed CLI (macOS
// sandbox-exec) cannot start the setuid ps: pgrep then gives the executable's name and command line, and lsof the parent.
export function processRow(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Fields after pid and comm start with state (3). starttime (22)
      // disambiguates a PID reused during the same boot.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return {
        ppid: Number(fields[1]),
        started: fields[19],
        comm: readlinkSync(`/proc/${pid}/exe`),
        args: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ')
      };
    }
    const run = (file, args) =>
      execFileSync(file, args, { encoding: 'utf8', timeout: Math.max(1, timeLeft(2000)), maxBuffer: 16 * 1024 * 1024 });
    try {
      const ps = (...fields) => run('/bin/ps', [...fields.flatMap(f => ['-o', `${f}=`]), '-p', String(pid)]).trim();
      const m = /^(\d+)\s+(.+)$/.exec(ps('ppid', 'comm'));
      return m ? { ppid: Number(m[1]), comm: m[2], args: ps('args') } : null;
    } catch (error) {
      if (error?.code !== 'EPERM') return null;
      const line = flags =>
        run('/usr/bin/pgrep', [flags, '.'])
          .split('\n')
          .map(l => /^(\d+) (.*)$/.exec(l))
          .find(m => m && Number(m[1]) === pid)?.[2];
      const comm = line('-al'),
        args = line('-alf'),
        parent = /^R(\d+)$/m.exec(run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-F', 'R']))?.[1];
      return comm && args ? { ppid: parent ? Number(parent) : null, comm, args } : null;
    }
  } catch {
    return null;
  }
}
