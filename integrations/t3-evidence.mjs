import { canonicalPath } from '../src/config.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync, openSync, readSync, closeSync, fstatSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { processRow, hostProcessIn } from './processes.mjs';
import { check } from '../src/value.mjs';
import { UNSUPPORTED_SETUP } from '../src/core.mjs';
import { timeLeft } from '../src/store.mjs';
import { directMessage } from './t3-relay.mjs';
// T3 Code (its desktop app, or `t3 serve`) runs Claude Code, Codex and Antigravity for its threads. Before a CLI receives a turn, T3 has
// saved the message that started it, the run, and which native session runs the thread in its own database
// (<state>/statev2.sqlite). The prompt the CLI receives is not always what the user typed: T3 puts context from an earlier
// CLI before a message ("<context>\n\nUser message:\n<text>"), rewrites context links into notes, and starts turns of its
// own (a delegated task's result, a background task's notice, a resume after a usage limit, a message one agent sends
// another). Inside T3 Hurry Up reads limits from the user's recorded input or a verified relay of an explicit shortcut.
// The database is opened read-only for each lookup, and no message text is logged. A request's text is
// kept as any prompt is (in full only when it uses Hurry Up), and so is the task of a helper started under a limit, in its note.
const T3 = JSON.parse(readFileSync(new URL('./contracts/t3code.json', import.meta.url), 'utf8'));
export const T3_DRIVERS = Object.freeze(T3.drivers);

// A process started by T3 has T3's variables (T3CODE_*) when the desktop app, its `t3` launcher or T3's service started T3's
// server; T3's terminals remove them. A bare `t3 serve` passes none: a CLI without them is checked only while a T3 server's
// record (server-runtime.json) is in the default T3 home.
const marked = env => Object.keys(env).some(k => k.startsWith('T3CODE_'));
const SERVER = /\/apps\/server\/dist\/bin\.mjs(?:\s|$)/;
const versionOf = value => (typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) ? value : undefined);
const runtimes = dirs =>
  dirs.flatMap(stateDir => {
    try {
      const r = JSON.parse(readFileSync(join(stateDir, 'server-runtime.json'), 'utf8'));
      return r?.version === 1 && Number.isSafeInteger(r.pid) ? [{ pid: r.pid, stateDir, serverVersion: versionOf(r.serverVersion) }] : [];
    } catch {
      return [];
    }
  });
/**
 * The T3 Code server that started this CLI process, if one did: { pid, stateDir, args, serverArgs, serverComm, serverVersion } (stateDir: the folder
 * of server-runtime.json and statev2.sqlite; args and serverArgs: the CLI's and the server's command lines), { unknown: true }
 * when the process may be T3's but its records cannot be found (Windows or an unreadable process, with T3's variables; a
 * T3 home elsewhere), or null. The CLI's parent must be the server itself, or reached only through the CLI's own launcher
 * (npm's `node codex.js` above the native Codex) and standalone workers of the recorded t3 executable.
 * A CLI started from a shell is never a T3 session.
 */
export function t3Server(host, hostPid, { env = process.env, row = processRow, home = homedir(), platform = process.platform } = {}) {
  const t3env = marked(env);
  // Missing process evidence cannot rule out a T3 host when T3 markers are present.
  if (platform === 'win32') return t3env ? { unknown: true } : null;
  if (!Number.isSafeInteger(hostPid)) return t3env ? { unknown: true } : null;
  const servers = runtimes(
    [...new Set([env.T3CODE_HOME?.trim(), join(home, '.t3')].filter(Boolean))].flatMap(base =>
      ['userdata', 'dev'].map(sub => join(base, sub))
    )
  );
  if (!t3env && !servers.length) return null;
  // A process that cannot be read is taken for T3's only with T3's variables. args: the CLI's own command line (a T3
  // background call is told by it).
  const unread = more => (t3env ? { unknown: true, ...more } : null);
  const self = row(hostPid);
  if (!self) return unread();
  let worker = null;
  for (let pid = self.ppid, level = 0; level < 4; level++) {
    if (!Number.isSafeInteger(pid) || pid <= 1) return unread({ args: self.args });
    const r = row(pid);
    if (!r) return unread({ args: self.args });
    const matches = servers.filter(s => s.pid === pid);
    if (matches.length > 1) return { unknown: true, args: self.args };
    const server = matches[0];
    if (server) return !worker || worker === r.comm ? { ...server, args: self.args, serverArgs: r.args, serverComm: r.comm } : null;
    // Linux processRow reads /proc/<pid>/exe. Never bridge arbitrary processes sharing an interpreter (node, bash).
    if (basename(String(r.comm ?? '')) === 't3' && (!worker || worker === r.comm)) {
      worker = r.comm;
      pid = r.ppid;
      continue;
    }
    if (worker) return null;
    if (hostProcessIn(`${pid} ${r.args}`, host, undefined, [], `${pid} ${r.comm}`)) {
      pid = r.ppid;
      continue;
    }
    return SERVER.test(r.args) ? { unknown: true, args: self.args } : null;
  }
  return null;
}
// Prefer the desktop archive, then the standalone server's executable path and runtime record. Probe only the verified
// server executable itself, never a command from its arguments or PATH.
export function t3Build(args, { comm, version, probe = execFileSync } = {}) {
  const build =
    desktopBuild(args) ??
    /(?:^|[\\/])runtime[\\/]versions[\\/](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[\\/]t3(?:\.exe)?$/.exec(comm)?.[1] ??
    versionOf(version);
  if (build) return build;
  if (typeof comm !== 'string' || !isAbsolute(comm) || basename(comm) !== 't3') return null;
  try {
    if (!statSync(comm).isFile()) return null;
    const timeout = timeLeft(1000);
    if (timeout <= 0) return null;
    const output = probe(comm, ['--version'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] });
    return /^t3\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/m.exec(output)?.[1] ?? null;
  } catch {
    return null;
  }
}
// The archive's path may contain spaces: it is the one path ending in .asar,
// starting at the command line's start or after a space, that is a file; none, or more than one, is no build.
const ASAR_SERVER = '.asar/apps/server/dist/bin.mjs';
function desktopBuild(args) {
  const text = String(args ?? ''),
    end = text.indexOf(ASAR_SERVER);
  if (end < 0 || text.indexOf(ASAR_SERVER, end + 1) >= 0) return null;
  const path = text.slice(0, end + '.asar'.length);
  const files = [...path.matchAll(/(?:^| )(?=\/)/g)]
    .map(m => path.slice(m.index + m[0].length))
    .filter(p => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
  return files.length === 1 ? asarBuild(files[0]) : null;
}
// An Electron archive: [4][header size], then the header [payload size = header size - 4][JSON length][JSON, padded to 4],
// then the files' contents from byte 8 + header size, each at its index entry's offset (a decimal string).
function asarBuild(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(fd),
      read = (length, position) => {
        const b = Buffer.alloc(length);
        return readSync(fd, b, 0, length, position) === length ? b : null;
      };
    const head = read(16, 0);
    if (!head) return null;
    const [four, header, payload, length] = [0, 4, 8, 12].map(at => head.readUInt32LE(at));
    if (four !== 4 || payload !== header - 4 || length > payload - 4 || 8 + header > size || length > 64 * 1024 * 1024) return null;
    const index = read(length, 16),
      entry = index && JSON.parse(index.toString('utf8'))?.files?.['package.json'];
    if (
      !entry ||
      entry.unpacked ||
      typeof entry.offset !== 'string' ||
      !/^\d{1,15}$/.test(entry.offset) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > 1024 * 1024
    )
      return null;
    const start = 8 + header + Number(entry.offset);
    if (start + entry.size > size) return null;
    const data = read(entry.size, start),
      pkg = data && JSON.parse(data.toString('utf8'));
    return pkg?.name === 't3code' && typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
// T3's own background calls through Codex (thread titles, branch names, commit messages: CodexTextGeneration) are
// `codex exec --ephemeral ... --output-schema <file> --output-last-message <file> -`. They are not the user's work.
export const t3Housekeeping = (host, args) =>
  host === 'codex' &&
  ['exec', '--ephemeral', '--output-schema', '--output-last-message'].every(flag =>
    String(args ?? '')
      .split(' ')
      .includes(flag)
  );

// Every issue starts with UNSUPPORTED_SETUP: it refuses only a request that sets a limit, and the agent tells the user why
// (src/core.mjs).
const NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  grok: 'Grok Build',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot CLI',
  cursor: 'Cursor'
};
export const T3_ISSUES = Object.freeze({
  host: host =>
    `${UNSUPPORTED_SETUP} Hurry Up does not support ${NAMES[host] ?? host} inside T3 Code, so this limit cannot be enforced here (inside T3 Code it works with Claude Code, Codex and Antigravity). Tell the user and do no task work.`,
  records: `${UNSUPPORTED_SETUP} Hurry Up cannot find T3 Code's records for the running session. Reopen the thread and send the request again. Do no task work.`,
  server: `${UNSUPPORTED_SETUP} Hurry Up cannot find T3 Code's records because the local server could not be identified. Restart T3 Code and resend the request. Do no task work.`,
  busy: `${UNSUPPORTED_SETUP} T3 Code's database is busy. Wait for T3 to finish saving, then resend the request. Do no task work.`,
  incomplete:
    "T3 Code's continuation history is incomplete. The earlier request's limit still applies. Reopen the original thread if needed.",
  predecessor: 'T3 Code could not verify the earlier run for this continuation. Send a fresh request in the original thread.',
  missing: 'The parent request is missing. Ask the parent to restart the helper under its current limit.',
  ownership: 'T3 Code cannot verify that this request owns the cancellation target and can close it safely.',
  stale: 'The active T3 provider changed. Delegate from the current provider session.',
  different: 'The helper belongs to a different request. Start a new helper for the current request.',
  ambiguous: 'More than one pending helper could match this task. Wait for the other starts or give each task a distinct description.',
  workspace: 'Hurry Up could not note this helper without a workspace. Open the project and try again.',
  size: 'Hurry Up could not note this helper because the task exceeds 256 KiB. Shorten the task and try again.',
  environment: 'Hurry Up cannot verify this T3 server’s local environment. Remove environmentId to delegate locally.',
  global:
    'A worktree helper needs verified global Hurry Up hooks. Install and approve them on the target profile and check the checkout for disabled hooks.',
  lineage:
    'Hurry Up cannot verify this worktree helper’s checkout and parent attempt. Retry from the original checkout with shared isolation.',
  shape: `${UNSUPPORTED_SETUP} Hurry Up cannot read this T3 Code version's records (they changed), so it cannot tell what the user asked for. Reopen the thread and resend the request. Do no task work.`,
  message: `${UNSUPPORTED_SETUP} Hurry Up could not match this message to T3 Code's record of it, so it cannot tell what the user asked for. Reopen the thread and resend the request. Do no task work.`,
  helper:
    "Hurry Up could not read T3 Code's records of this helper's parent, so it cannot tell whether the parent's limit applies to it; the turn is stopped. Start the helper again.",
  unsure:
    "Hurry Up could not read T3 Code's records as this session started, so it cannot tell whether it is a helper that an agent under a limit in this folder started; the turn is stopped. Send the message again.",
  crowded:
    'Hurry Up is already waiting for 16 helpers in this folder to start for this request, and keeps a helper under the limit only once it has noted it. Wait for those helpers to start, then start this one.',
  unnoted:
    'Hurry Up could not note this helper, because local routing storage could not be updated. Check free space and file access, then retry.',
  isolated:
    'Hurry Up cannot note a helper that T3 Code starts in a checkout of its own (isolation "worktree") without a verified Git repository. Delegate it in this checkout (leave isolation out, or "shared").'
});
export const T3_KEPT =
  "HURRYUP: Hurry Up could not match this turn to T3 Code's records, so the earlier request's limit (or its open question) still applies to it. If the user asked for something new, tell them.";

// node:sqlite (Node 22.13 and later) is still marked experimental: its one-time warning would go to the hook's stderr.
let sqlite;
function database(path, timeout) {
  if (!sqlite) {
    const emit = process.emitWarning;
    process.emitWarning = () => {};
    try {
      sqlite = process.getBuiltinModule('node:sqlite');
    } finally {
      process.emitWarning = emit;
    }
  }
  return new sqlite.DatabaseSync(path, { readOnly: true, timeout });
}
// T3 writes its database in WAL mode: a reader waits only while T3 recovers or restarts the log (SQLITE_BUSY or LOCKED, also
// as extended codes), or opens nothing while the log's shared-memory file is recreated (SQLITE_CANTOPEN, the database still
// there). Such a read is tried again, for up to READ_RETRY_MS. No attempt (SQLite's own wait on a busy database included,
// up to BUSY_MS) and no pause reaches into the time the rest of the hook needs (HOOK_REST_MS).
export const HOOK_REST_MS = 1500;
const READ_RETRY_MS = 3000,
  BUSY_MS = 1000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function passing(error, path) {
  const code = Number.isInteger(error?.errcode)
    ? error.errcode & 0xff
    : /database (?:table |schema )?is (?:locked|busy)/i.test(String(error?.message))
      ? 5
      : /unable to open/i.test(String(error?.message))
        ? 14
        : null;
  return code === 5 || code === 6 || (code === 14 && existsSync(path));
}
const json = text => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};
const budget = () => check(timeLeft(HOOK_REST_MS + 1) > HOOK_REST_MS, 'deadline', "No time left to read the T3 Code thread's runs.");
export const P = 'orchestration_v2_projection_';
// Each readSnapshot opens a fresh connection with a stable schema for that read.
const snapshotColumns = new WeakMap();

/** Read-only lookups in one T3 state folder. Each call opens the database and closes it again. */
export class T3Records {
  constructor(stateDir) {
    this.path = join(stateDir, 'statev2.sqlite');
  }
  read(fn, deadline = Infinity) {
    if (this.snapshot) return fn(this.snapshot);
    const until = Math.min(deadline, performance.now() + READ_RETRY_MS),
      spare = () => Math.min(until - performance.now(), timeLeft(HOOK_REST_MS + BUSY_MS) - HOOK_REST_MS);
    for (let delay = 50; ; delay = Math.min(2 * delay, 250)) {
      try {
        budget();
        return this.readSnapshot(fn, Math.max(0, Math.min(BUSY_MS, Math.floor(spare()))));
      } catch (error) {
        if (!passing(error, this.path) || spare() < delay) throw error;
        sleep(delay);
      }
    }
  }
  // One attempt that does not wait for a busy database.
  peek(fn) {
    return this.readSnapshot(fn, 0);
  }
  readSnapshot(fn, timeout) {
    const db = database(this.path, timeout);
    try {
      db.exec('BEGIN');
      this.snapshot = db;
      try {
        return fn(db);
      } finally {
        this.snapshot = null;
        db.exec('ROLLBACK');
      }
    } finally {
      db.close();
    }
  }
  fits(db, capability) {
    let cache = snapshotColumns.get(db);
    if (!cache) {
      cache = new Map();
      snapshotColumns.set(db, cache);
    }
    const required = capability ? T3.capabilities[capability] : T3.reads;
    const tables = Array.isArray(required)
      ? required.map(name => [P + name, T3.reads[P + name]])
      : Object.entries(required).map(([name, columns]) => [capability ? P + name : name, columns]);
    return tables.every(([table, columns]) => {
      let have = cache.get(table);
      if (!have) {
        const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table);
        have = new Set(rows.map(r => r.name));
        cache.set(table, have);
      }
      return columns.every(column => have.has(column));
    });
  }
  require(db, capability) {
    check(this.fits(db, capability), 'shape', T3_ISSUES.shape);
  }
  shape() {
    return this.read(db => this.fits(db));
  }
  // Collect all facts needed by one classification, including optional relay
  // and checkout evidence. No file claims or host actions inside the snapshot.
  turn(db, natives, driver, input) {
    this.require(db, 'human');
    const thread = this.thread(db, natives, driver);
    const now = thread && this.running(db, thread);
    if (!now) return null;
    const { run, message } = now;
    const kind = predecessor(message, run.payload) !== undefined ? 'continue' : source(message);
    if (kind === 'continue') this.require(db, 'continuation');
    const child = this.delegated(db, thread.thread, run.payload?.delegatedTaskId);
    const found = {
      ...now,
      kind,
      child,
      request: kind === 'continue' ? this.request(db, thread.thread, run.ordinal) : run.id,
      previous: this.previous(db, thread.thread, now)
    };
    if (input.workspacePaths?.length > 1) found.workspace = this.workspace(db, thread.thread);
    if (child && !child.unresolved) {
      this.require(db, 'delegation');
      found.parentRequest = this.request(db, child.parent, child.ordinal);
      found.first = this.first(db, thread.thread);
      found.proof = this.checkout(db, now.thread, child);
    }
    if (typeof input.prompt === 'string') {
      try {
        found.latest = this.latestInput(db, thread.thread, run.id);
        if (source(found.latest?.message) === 'agent' && this.fits(db, 'relay')) {
          found.independent = this.independent(db, thread.thread);
          if (found.independent && found.latest.message.senderThreadId) found.delivery = this.localDelivery(db, found.latest, run);
        }
      } catch (error) {
        if (passing(error, this.path)) throw error;
        // Message ordering is optional. Its absence denies relay and steer authority.
      }
    }
    return found;
  }
  checkout(db, thread, child) {
    const w = this.workspace(db, thread.thread);
    if (!w?.path) return null;
    const origin = this.workspace(db, child.parent);
    if (origin?.path && canonicalPath(origin.path) === canonicalPath(w.path)) return null;
    if (
      w.lineage?.relationshipToParent !== 'subagent' ||
      w.lineage.parentThreadId !== child.parent ||
      w.fork?.type !== 'node' ||
      typeof w.fork.nodeId !== 'string' ||
      (origin && origin.project !== w.project)
    )
      return false;
    const original = this.tasks(db, thread.thread, w.fork.nodeId)[0];
    if (!original || original.followup || original.parent !== child.parent || original.instance !== thread.instance) return false;
    const node = db
      .prepare(
        `SELECT 1 FROM ${P}nodes WHERE node_id=? AND parent_node_id=? AND root_node_id=? AND thread_id=? AND run_id=? AND kind='subagent'`
      )
      .get(original.id, original.node, original.attempt, original.parent, original.run);
    return node && { cwd: canonicalPath(w.path), original };
  }
  // T3 can record a native session under several provider thread ids. All must name the same T3 thread, even
  // when one of the first matches already names the running run's provider thread.
  thread(db, natives, driver) {
    const rows = natives.flatMap(native =>
      db
        .prepare(
          `SELECT provider_thread_id AS id, thread_id AS thread, provider_instance_id AS instance FROM ${P}provider_threads
           WHERE driver = ? AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END) = ?`
        )
        .all(driver, native)
        .map(r => ({ ...r, native }))
    );
    const thread = rows[0]?.thread;
    return thread && rows.every(r => r.thread === thread) ? { thread, providers: rows } : null;
  }
  // A thread runs one run at a time. Only the provider row named by that run identifies its session and instance.
  running(db, { thread, providers }) {
    const runs = db
      .prepare(
        `SELECT run_id AS id, ordinal, provider_thread_id AS providerThread, payload_json FROM ${P}runs WHERE thread_id = ? AND status IN ('starting', 'running') ORDER BY ordinal DESC LIMIT 2`
      )
      .all(thread);
    if (runs.length !== 1) return null;
    const provider = providers.find(row => row.id === runs[0].providerThread);
    if (!provider) return null;
    const run = { ...runs[0], payload: json(runs[0].payload_json) },
      id = run.payload?.userMessageId;
    const message =
      typeof id === 'string'
        ? db
            .prepare(`SELECT message_id AS id, run_id AS run, role, payload_json FROM ${P}messages WHERE message_id = ? AND thread_id = ?`)
            .get(id, thread)
        : null;
    return message?.role === 'user' && message.run === run.id ? { thread: provider, run, message: json(message.payload_json) } : null;
  }
  // Steers need not replace run.userMessageId. Never search back through old
  // messages for text matching a new prompt. Without insertion order, skip relays.
  latestInput(db, thread, run) {
    const row = db
      .prepare(`SELECT rowid AS pos, message_id AS id, payload_json FROM ${P}messages
      WHERE thread_id = ? AND run_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1`)
      .get(thread, run);
    const p = json(row?.payload_json);
    return p && p.id === row.id && p.threadId === thread && p.runId === run ? { message: p, pos: row.pos } : null;
  }
  // An undelivered tool call must not authorize another run on the sender.
  // Look immediately before delivery, so the sender can finish or move on
  // while the receiving hook is waiting for its native session.
  localDelivery(db, { message: p, pos }, run) {
    if (!this.independent(db, p.senderThreadId)) return null;
    const prior = db.prepare(`SELECT run_id AS run, payload_json FROM ${P}messages
      WHERE thread_id = ? AND role = 'user' AND rowid < ? ORDER BY rowid DESC LIMIT 1`);
    const sender = prior.get(p.senderThreadId, pos);
    const origin = json(sender?.payload_json);
    if (source(origin) !== 'user' || !directMessage(origin) || origin.runId !== sender.run || origin.threadId !== p.senderThreadId)
      return null;
    const launch = run.ordinal === 1 && p.id === run.payload.userMessageId && !prior.get(p.threadId, pos);
    return { senderRunId: sender.run, launch };
  }
  // Explicit links can skip intervening unrelated requests. Follow only strictly earlier runs
  // in this thread. Older implicit deliveries fall back to the preceding run, in bounded pages.
  request(db, thread, ordinal) {
    const page = db.prepare(
      `SELECT r.run_id AS id, r.ordinal, r.payload_json AS run, m.payload_json AS message FROM ${P}runs r
       LEFT JOIN ${P}messages m ON m.message_id = json_extract(CASE WHEN json_valid(r.payload_json) THEN r.payload_json END, '$.userMessageId') AND m.run_id = r.run_id AND m.thread_id = r.thread_id AND m.role = 'user'
       WHERE r.thread_id = ? AND r.ordinal <= ? ORDER BY r.ordinal DESC LIMIT 64`
    );
    const earlier = db.prepare(`SELECT ordinal FROM ${P}runs WHERE thread_id = ? AND run_id = ? AND ordinal < ?`);
    let at = ordinal,
      expected,
      earliest;
    scan: for (;;) {
      const runs = page.all(thread, at);
      check(!expected || (runs[0]?.id === expected && json(runs[0].message)), 'predecessor', T3_ISSUES.predecessor);
      expected = null;
      for (const row of runs) {
        earliest = row.ordinal;
        const message = json(row.message),
          run = json(row.run);
        check(
          run &&
            message &&
            message.id === run.userMessageId &&
            message.threadId === thread &&
            message.runId === row.id &&
            typeof message.createdBy === 'string' &&
            typeof message.creationSource === 'string',
          'incomplete',
          T3_ISSUES.incomplete
        );
        const link = predecessor(message, run);
        if (link !== undefined) {
          check(typeof link === 'string' && link, 'predecessor', T3_ISSUES.predecessor);
          budget();
          const prior = earlier.get(thread, link, row.ordinal);
          check(prior, 'predecessor', T3_ISSUES.predecessor);
          expected = link;
          at = prior.ordinal;
          continue scan;
        }
        const kind = source(message);
        check(kind || row.ordinal === ordinal, 'incomplete', T3_ISSUES.incomplete);
        if (kind !== 'continue') return row.id;
      }
      if (runs.length < 64) {
        // T3 may renumber a queued run. Sparse ordinals are valid, but
        // a continuation with no recorded origin is missing history.
        check(earliest === undefined || earliest === 1, 'incomplete', T3_ISSUES.incomplete);
        return null;
      }
      budget();
      at = runs.at(-1).ordinal - 1;
    }
  }
  // A rejected predecessor cannot answer a question, but must not lock a new,
  // independently verified human request out of the thread.
  previous(db, thread, now) {
    const kind = source(now.message);
    if (kind !== 'agent' && kind !== 'user') return null;
    try {
      return this.request(db, thread, now.run.ordinal - 1);
    } catch (error) {
      if (kind === 'user' && error.code === 'incomplete') {
        // Redelivery can move the verified answer row from its previous run.
        // Only that identical message id may bridge the resulting gap.
        const prior = db
          .prepare(`SELECT run_id AS id,payload_json FROM ${P}runs WHERE thread_id=? AND ordinal=?`)
          .get(thread, now.run.ordinal - 1);
        return prior && json(prior.payload_json)?.userMessageId === now.message.id ? prior.id : null;
      }
      if (kind === 'user' && error.code === 'predecessor') return null;
      throw error;
    }
  }
  // A follow-up has its own task id. A user's follow-up still answers the original task.
  // Query named tasks directly; history for ownership checks has no fixed length.
  tasks(db, child, task = null) {
    const query = db.prepare(
      `SELECT s.subagent_id AS id, s.run_id AS run, s.thread_id AS parent, s.provider_instance_id AS instance, r.ordinal,
        a.provider_instance_id AS delegator, a.root_node_id AS attempt, s.parent_node_id AS node,
        json_extract(s.payload_json, '$.createdBy') = 'user' AS byUser,
        EXISTS (SELECT 1 FROM ${P}runs c WHERE c.thread_id = s.child_thread_id AND json_extract(c.payload_json, '$.delegatedTaskId') = s.subagent_id) AS followup
       FROM ${P}subagents s LEFT JOIN ${P}runs r ON r.run_id = s.run_id AND r.thread_id = s.thread_id
       LEFT JOIN ${P}nodes n ON n.node_id = s.parent_node_id AND n.thread_id = s.thread_id AND n.run_id = s.run_id
       LEFT JOIN ${P}run_attempts a ON a.root_node_id = n.root_node_id AND a.run_id = s.run_id AND a.thread_id = s.thread_id
       WHERE s.child_thread_id = ? ${task === null ? '' : 'AND s.subagent_id = ?'} AND s.subagent_id > ?
       ORDER BY s.subagent_id LIMIT 64`
    );
    const out = [],
      params = task === null ? [child] : [child, task];
    for (;;) {
      const rows = query.all(...params, out.at(-1)?.id ?? '');
      for (const r of rows) out.push({ ...r, byUser: r.byUser === 1, followup: r.followup === 1 });
      if (rows.length < 64) return out;
      budget();
    }
  }
  workspace(db, thread, project = true) {
    const row = db
      .prepare(`SELECT ${project ? 'project_id AS project,' : ''} payload_json FROM ${P}threads WHERE thread_id = ?`)
      .get(thread);
    if (!row) return null;
    const payload = json(row.payload_json);
    check(payload, 'predecessor', T3_ISSUES.lineage);
    return {
      project: row.project,
      path: payload.worktreePath,
      lineage: payload.lineage,
      fork: payload.forkedFrom,
      delegatedFrom: payload.delegatedFrom
    };
  }
  // Top-level linked threads may have linkOrigin. A remote helper also has
  // delegatedFrom, even when there is no local subagent row or parent lineage.
  independent(db, thread, w = this.workspace(db, thread, false)) {
    return (
      w?.lineage?.parentThreadId === null &&
      w.lineage.relationshipToParent === null &&
      w.delegatedFrom == null &&
      !db.prepare(`SELECT 1 FROM ${P}subagents WHERE child_thread_id=? LIMIT 1`).get(thread)
    );
  }
  topLevel(db, thread) {
    this.require(db, 'settle');
    const workspace = this.workspace(db, thread, false);
    const fork = workspace?.fork;
    return this.independent(db, thread, workspace) && (fork == null || (object(fork) && !Array.isArray(fork) && fork.type !== 'node'));
  }
  settleRuns(db, thread) {
    return db.prepare(`SELECT run_id AS id, ordinal, status FROM ${P}runs WHERE thread_id=? ORDER BY ordinal DESC`).all(thread);
  }
  liveWork(db, thread, runs = this.settleRuns(db, thread)) {
    const terminalRuns = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);
    const terminalHelpers = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
    if (runs.some(run => !terminalRuns.has(run.status))) return true;
    // Only the latest failure or interruption can still trigger automatic recovery.
    const latest = runs.find(run => !String(run.id).startsWith('idle-compact:')) ?? runs[0];
    if (latest?.status === 'failed' || latest?.status === 'interrupted') return true;
    const delivery = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='completion_delivery_state'").get(P + 'subagents');
    const helpers = db
      .prepare(
        `SELECT child_thread_id AS child, origin, status${delivery ? ', completion_delivery_state AS delivery' : ''} FROM ${P}subagents WHERE thread_id=?`
      )
      .all(thread);
    const childRuns = db.prepare(`SELECT status FROM ${P}runs WHERE thread_id=?`);
    for (const helper of helpers) {
      if (!terminalHelpers.has(helper.status)) return true;
      if (helper.origin === 'provider_native') continue;
      if (delivery && !['acknowledged', 'delivered', 'disposed'].includes(helper.delivery)) return true;
      if (helper.child === null) continue;
      if (typeof helper.child !== 'string' || !helper.child) return true;
      const child = childRuns.all(helper.child);
      if (!child.length || child.some(run => !terminalRuns.has(run.status))) return true;
    }
    return false;
  }
  // null means independent. An unresolved child must never be handled as a new root.
  delegated(db, child, task = null) {
    if (task !== null) {
      const named = typeof task === 'string' && this.tasks(db, child, task)[0];
      if (!named) return { unresolved: true };
      if (!named.byUser) return named;
    }
    const present = db.prepare(`SELECT 1 FROM ${P}subagents WHERE child_thread_id=? LIMIT 1`).get(child);
    const rows = present ? this.tasks(db, child) : [];
    if (!rows.length) {
      const workspace = this.workspace(db, child, false);
      if (
        workspace?.lineage?.relationshipToParent !== 'subagent' &&
        workspace?.fork?.type !== 'node' &&
        (!workspace?.lineage?.parentThreadId || workspace.lineage.relationshipToParent === 'fork')
      )
        return null;
    }
    const original = rows.filter(r => !r.followup);
    return original.length === 1 ? original[0] : { unresolved: true };
  }
  sender(db, t3, session, driver) {
    this.require(db, 'relay');
    if (this.delegated(db, t3.thread) || this.workspace(db, t3.thread, false)?.delegatedFrom) return { helper: true };

    const thread = this.thread(db, [t3.native ?? session], driver);
    const now = thread?.thread === t3.thread && this.running(db, thread);
    if (!now || now.run.id !== t3.run || now.thread.instance !== t3.instance || !this.independent(db, t3.thread)) return {};
    const p = now.message,
      run = now.run.payload,
      latest = this.latestInput(db, t3.thread, t3.run)?.message;
    if (
      source(p) !== 'user' ||
      !directMessage(p) ||
      p.id !== run.userMessageId ||
      p.threadId !== t3.thread ||
      p.runId !== t3.run ||
      source(latest) !== 'user' ||
      !directMessage(latest) ||
      !directMessage(run) ||
      run.delegatedTaskId != null ||
      run.usageLimitContinuationOfRunId != null ||
      run.restartContinuationOfRunId != null ||
      run.manualContinuationOfRunId != null ||
      typeof p.text !== 'string'
    )
      return {};
    return { after: db.prepare(`SELECT MAX(rowid) AS pos FROM ${P}messages`).get().pos, message: p.text };
  }
  activeRun(db, thread) {
    const rows = db.prepare(`SELECT run_id AS id FROM ${P}runs WHERE thread_id=? AND status IN ('running','starting') LIMIT 2`).all(thread);
    return rows.length === 1 ? rows[0].id : null;
  }
  cancellation(db, id) {
    const task = db
      .prepare(`SELECT s.thread_id AS parent,s.child_thread_id AS child,s.run_id AS run,r.ordinal
      FROM ${P}subagents s JOIN ${P}runs r ON r.run_id=s.run_id AND r.thread_id=s.thread_id
      WHERE s.subagent_id=?`)
      .get(id);
    return task && { ...task, request: this.request(db, task.parent, task.ordinal) };
  }
  launchPosition(db) {
    return db.prepare(`SELECT COALESCE(MAX(rowid),0) AS pos FROM ${P}subagents`).get().pos;
  }
  launches(db, parent) {
    return db
      .prepare(`SELECT rowid AS pos,subagent_id AS id, child_thread_id AS child,provider_instance_id AS instance
      FROM ${P}subagents WHERE thread_id=? AND run_id=? ORDER BY subagent_id`)
      .all(parent.thread, parent.run)
      .map(row => ({ ...row, first: this.first(db, row.child) }));
  }
  queuedTarget(db, thread, run) {
    return Boolean(db.prepare(`SELECT 1 FROM ${P}runs WHERE thread_id=? AND run_id=? AND status='queued'`).get(thread, run));
  }
  // Whether thread `thread` has a message queued to run after the current one, other than run `except`: T3 starts it once
  // that run ends, or once the one it waits behind is gone.
  queued(db, thread, except = null) {
    return Boolean(
      db.prepare(`SELECT 1 FROM ${P}runs WHERE thread_id = ? AND status = 'queued' AND run_id IS NOT ? LIMIT 1`).get(thread, except)
    );
  }
  attempt(db, run, thread, instance) {
    const current = db
      .prepare(`SELECT root_node_id AS root,provider_thread_id AS provider,provider_instance_id AS instance
      FROM ${P}run_attempts WHERE run_id=? AND thread_id=? ORDER BY attempt_ordinal DESC LIMIT 1`)
      .get(run.id, thread);
    return current?.instance === instance && current.provider === run.providerThread ? current.root : null;
  }
  // A delegated task's first run identifies its provider and task even after the run ends.
  firstRun(db, thread) {
    const r = db
      .prepare(
        `SELECT r.provider_thread_id AS providerThread, m.payload_json AS message FROM ${P}runs r LEFT JOIN ${P}messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.thread_id = r.thread_id AND m.run_id = r.run_id AND m.role = 'user' WHERE r.thread_id = ? AND r.ordinal = 1`
      )
      .get(thread);
    return { providerThread: r?.providerThread, message: json(r?.message) };
  }
  first(db, thread) {
    return this.firstRun(db, thread).message;
  }
  // Who started thread `thread`: the source() of its first message.
  origin(db, thread) {
    return source(this.first(db, thread));
  }
  // Every task must be from this parent, to one stable target. A restart may change the delegating instance.
  helper(thread, child) {
    return this.read(db => {
      const rows = this.tasks(db, child);
      if (
        !rows ||
        rows.filter(r => !r.followup).length !== 1 ||
        !rows[0].instance ||
        rows.some(r => r.parent !== thread || r.instance !== rows[0].instance)
      )
        return null;
      const ordinals = new Set(rows.map(r => r.ordinal));
      const requests = new Set([...ordinals].map(ordinal => this.request(db, thread, ordinal)));
      const workspace = this.workspace(db, child);
      return {
        instance: rows[0].instance,
        requests: [...requests],
        thread: child,
        node: rows.find(r => !r.followup).id,
        workspace,
        sharedPath: workspace?.path ? this.workspace(db, thread)?.path : null
      };
    });
  }
}

// Who wrote the message that started a run (T3's Orchestrator message writers): 'user' (typed in T3's app or on a phone,
// or a schedule the user made there), 'continue' (T3 continues the request: a delegated task's result or question, a
// background, restart or pull-request notice, a resume after a usage limit, the user's answer to the agent's question, its
// /compact of an idle Claude thread, IdleCompactionService), 'agent' (an agent's message through T3's tools: to another
// thread, a new thread's first message, an agent's schedule), or null.
export const object = v => Boolean(v) && typeof v === 'object';
// These server-authored messages need run metadata as well as provenance.
export function predecessor(p, run) {
  if (p?.createdBy === 'agent' && p.creationSource === 'server') {
    if (String(p.id).startsWith('limit-resume:')) return run?.usageLimitContinuationOfRunId ?? null;
    if (object(p.delegatedCompletion)) return p.delegatedCompletion.parentRunId;
    if (object(p.notification)) return run?.restartContinuationOfRunId;
  }
  if (p?.createdBy === 'user' && p.creationSource === 'web' && p.notification?.source?.kind === 'system')
    return run?.manualContinuationOfRunId ?? null;
  if (p?.createdBy === 'user' && p.creationSource === 'server' && String(p.id).startsWith('limit-resume:'))
    return run?.usageLimitContinuationOfRunId;
}
export function source(p) {
  if (!object(p)) return null;
  const { createdBy: by, creationSource: from } = p;
  if (
    by === 'user' &&
    (from === 'web' || from === 'mobile') &&
    p.senderThreadId === undefined &&
    p.linkedSender == null &&
    p.delegatedCompletion === undefined &&
    p.notification === undefined
  )
    return 'user';
  if (by === 'agent' && from === 'server' && object(p.delegatedCompletion)) return 'continue';
  if (by === 'agent' && (from === 'server' || from === 'provider') && object(p.notification)) return 'continue';
  if (by === 'user' && from === 'server' && /^(?:limit-resume|async-answer):/.test(String(p.id ?? ''))) return 'continue';
  if (by === 'agent' && from === 'server' && String(p.id ?? '').startsWith('idle-compact:')) return 'continue';
  if (by === 'agent' && from === 'mcp') return 'agent';
  return null;
}

// T3's records, when its database has what Hurry Up reads: { records }, or { issue }. A T3 build Hurry Up was not tested with
// is read the same way and named in a new request's announcement (c.t3Note). Once per server found.
const verified = new WeakMap();
export function checked(c) {
  const server = c.t3();
  if (!server?.stateDir) return { issue: T3_ISSUES.server };
  if (verified.get(server)?.stateDir !== server.stateDir) {
    const build = t3Build(server.serverArgs, { comm: server.serverComm, version: server.serverVersion }),
      records = new T3Records(server.stateDir);
    verified.set(server, {
      stateDir: server.stateDir,
      result: { records },
      note: T3.builds.includes(build) ? null : `${build ? `T3 Code ${build}` : 'this T3 Code build'} (tested: ${T3.builds.join(', ')})`
    });
  }
  const { result, note } = verified.get(server);
  c.t3Note = note;
  return result;
}
