import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { targetFor, UNVERIFIED, SPEND } from './t3-target.mjs';
import { authorizeRelay, consumeRelay, directMessage, relayId, shortcut } from './t3-relay.mjs';
import { indexedStarts, indexStart, pendingKey, pendingLive, PENDING_MS, protectTarget, targets, worktreeKey } from './ownership.mjs';
import { readFileSync, openSync, readSync, closeSync, fstatSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { processRow, hostProcessIn } from './processes.mjs';
import { programs, base, toolCommand, runnerPrograms } from './shell.mjs';
import { check, hash } from '../src/value.mjs';
import { canonicalPath, gitCommonDirectory } from '../src/config.mjs';
import { reached, tick, values, UNSUPPORTED_SETUP } from '../src/core.mjs';
import { timeLeft } from '../src/store.mjs';
import { canWithdraw, canRevise, limited, recoveryIssue } from '../src/runtime.mjs';
import { revisionCommand, withdrawal } from '../src/intent.mjs';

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
  // Windows has no process tree to read: a CLI with T3's variables may be T3's. Elsewhere a hook that cannot find the CLI
  // that started it (processes.mjs hostAncestor) was not started by one, so it is no T3 session's.
  if (platform === 'win32') return t3env ? { unknown: true } : null;
  if (!Number.isSafeInteger(hostPid)) return null;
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
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const r = row(pid);
    if (!r) return unread({ args: self.args });
    const server = servers.find(s => s.pid === pid);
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
    const output = probe(comm, ['--version'], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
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
  predecessor: 'T3 Code could not verify the earlier run for this continuation. Send a fresh request in the original thread.',
  missing: 'The parent request is missing. Ask the parent to restart the helper under its current limit.',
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
    'Hurry Up is already waiting for 16 helpers in this folder to start, and keeps a helper under the limit only once it has noted it. Wait for those helpers to start, then start this one.',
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
const READ_RETRY_MS = 3000,
  HOOK_REST_MS = 1500,
  BUSY_MS = 1000;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function passing(error, path) {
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
const P = 'orchestration_v2_projection_';

/** Read-only lookups in one T3 state folder. Each call opens the database and closes it again. */
export class T3Records {
  constructor(stateDir) {
    this.path = join(stateDir, 'statev2.sqlite');
  }
  read(fn) {
    const until = performance.now() + READ_RETRY_MS,
      spare = () => Math.min(until - performance.now(), timeLeft(HOOK_REST_MS + BUSY_MS) - HOOK_REST_MS);
    for (let delay = 50; ; delay = Math.min(2 * delay, 250)) {
      try {
        const db = database(this.path, Math.max(0, Math.min(BUSY_MS, Math.floor(spare()))));
        try {
          return fn(db);
        } finally {
          db.close();
        }
      } catch (error) {
        if (!passing(error, this.path) || spare() < delay) throw error;
        sleep(delay);
      }
    }
  }
  // One attempt that does not wait for a busy database.
  peek(fn) {
    const db = database(this.path, 0);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  // Whether the database has every table and column Hurry Up reads (contract reads); payload fields are checked in each row.
  fits(db) {
    return Object.entries(T3.reads).every(([table, columns]) => {
      const have = new Set(
        db
          .prepare('SELECT name FROM pragma_table_info(?)')
          .all(table)
          .map(r => r.name)
      );
      return columns.every(column => have.has(column));
    });
  }
  shape() {
    return this.read(db => this.fits(db));
  }
  // T3 can record a native session under several provider thread ids. All must name the same T3 thread, even
  // when one of the first matches already names the running run's provider thread.
  thread(db, natives, driver) {
    const rows = natives.flatMap(native =>
      db
        .prepare(
          `SELECT provider_thread_id AS id, thread_id AS thread, provider_instance_id AS instance FROM ${P}provider_threads WHERE driver = ? AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?`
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
  // The messages typed in T3's app or on a phone that T3 added to run `run` (what the user sends while it runs: a steer), with
  // the one that started it.
  typed(db, run) {
    return db
      .prepare(`SELECT payload_json FROM ${P}messages WHERE run_id = ? AND role = 'user' LIMIT 64`)
      .all(run)
      .map(r => json(r.payload_json))
      .filter(p => source(p) === 'user');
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
       LEFT JOIN ${P}messages m ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.run_id = r.run_id AND m.thread_id = r.thread_id AND m.role = 'user'
       WHERE r.thread_id = ? AND r.ordinal <= ? ORDER BY r.ordinal DESC LIMIT 64`
    );
    const earlier = db.prepare(`SELECT ordinal FROM ${P}runs WHERE thread_id = ? AND run_id = ? AND ordinal < ?`);
    let at = ordinal,
      expected;
    scan: for (;;) {
      const runs = page.all(thread, at);
      check(!expected || (runs[0]?.id === expected && json(runs[0].message)), 'predecessor', T3_ISSUES.predecessor);
      expected = null;
      for (const row of runs) {
        const message = json(row.message),
          run = json(row.run);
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
        if (source(message) !== 'continue') return row.id;
      }
      if (runs.length < 64) return null;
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
  workspace(db, thread) {
    const row = db.prepare(`SELECT project_id AS project, payload_json FROM ${P}threads WHERE thread_id = ?`).get(thread);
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
  independent(db, thread) {
    const w = this.workspace(db, thread);
    return (
      w?.lineage?.parentThreadId === null &&
      w.lineage.relationshipToParent === null &&
      w.delegatedFrom == null &&
      this.delegated(db, thread) === null
    );
  }
  // null means independent. An unresolved child must never be handled as a new root.
  delegated(db, child, task = null) {
    if (task !== null) {
      const named = typeof task === 'string' && this.tasks(db, child, task)[0];
      if (!named) return { unresolved: true };
      if (!named.byUser) return named;
    }
    const rows = this.tasks(db, child);
    if (!rows.length) {
      const workspace = this.workspace(db, child);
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
const object = v => Boolean(v) && typeof v === 'object';
// These server-authored messages need run metadata as well as provenance.
function predecessor(p, run) {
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

// Whether `prompt` is what T3 sent the CLI for message `p` (ProviderTurnStartService and the Claude and Codex adapters):
//  - context links ([label](t3-context://v1/<kind>/<id>)) become notes ([<Kind>: <label>; ref=<id>]), and the linked
//    payloads follow in one <t3_context version="1"> block at the end (composerContextReferences.ts);
//  - context handed over from an earlier CLI, or a note that T3 restarted, comes first: "<context>\n\nUser message:\n<text>";
//  - Claude trims the whole text and may start it with "Ultrathink:\n"; a $skill mention becomes /skill (Codex keeps $skill);
//    after other text, the last one is sent again with what follows it, as a block of its own that Claude's prompt has on a
//    line after the whole text, and an earlier mention of a skill only the user may start names its file
//    (ClaudeSkillDispatch, 0.1.2);
//  - each attachment adds "\n\n[Attached <type> "<name>" is saved at: <path>]", a captured window its data block.
// Anything else does not match: a request that sets a limit is then refused, never read from the prompt.
const LINK = /!?\[[^\]\n]{0,512}\]\((t3-context:\/\/v1\/[^\s)]{1,200})\)|\[Assistant quote\]\((t3-citation:\/\/v1\/[^\s)]{1,65536})\)/g;
const CITATION_FIELDS = new Set(['text', 'start', 'end', 'prefix', 'suffix', 'comment']);
function validCitation(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== 't3-citation:' || url.hostname !== 'v1' || url.username || url.password || url.port || url.hash) return false;
    const parts = href.slice('t3-citation://v1/'.length).split('?', 1)[0].split('/');
    if (parts.length !== 3) return false;
    for (const part of parts) decodeURIComponent(part);
    const fields = new Set(CITATION_FIELDS);
    for (const [key, value] of url.searchParams) {
      if (!fields.delete(key) || ((key === 'start' || key === 'end') && !/^\d{1,16}$/.test(value))) return false;
    }
    fields.delete('comment');
    return fields.size === 0;
  } catch {
    return false;
  }
}
const MENTION =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;
const WRAP = '\n\nUser message:\n';
const AGENT_PREFIX = '[T3 Code: the agent in T3 thread "';
const AGENT_SENDER = /^\[T3 Code: the agent in T3 thread "([^"\s\p{Cc}]{1,512})" sent this message, not the user\.\]\n\n/u;
const escape = text => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
const INVOKED = '(?: \\[The user invoked this skill\\. Follow the instructions at: [^\\n]*?\\])?';
const literal = text => {
  let out = '',
    at = 0;
  for (const m of text.matchAll(MENTION)) {
    out += escape(text.slice(at, m.index)) + (m[1] ? '\\s*' : '') + `[\\p{Sc}/]${escape(m[2])}${INVOKED}`;
    at = m.index + m[0].length;
  }
  return out + escape(text.slice(at));
};
function textPattern(text) {
  const citations = new Map();
  let out = '',
    at = 0,
    links = 0;
  for (const m of text.matchAll(LINK)) {
    if (m[2]) {
      if (!validCitation(m[2])) continue;
      if (!citations.has(m[0])) citations.set(m[0], citations.size + 1);
      out += literal(text.slice(at, m.index)) + `\\[assistant-quote-${citations.get(m[0])}\\]`;
    } else {
      const [kind, id, extra] = m[1].slice('t3-context://v1/'.length).split('/');
      if (extra !== undefined || !/^[a-z][a-z0-9-]{0,39}$/.test(kind ?? '') || !/^[a-z0-9_-]{1,128}$/i.test(id ?? '')) continue;
      out += literal(text.slice(at, m.index)) + `\\[[^\\]\\n]*; ref=${escape(id)}\\]`;
      links++;
    }
    at = m.index + m[0].length;
  }
  out += literal(text.slice(at));
  // T3 escapes angle brackets in the citation JSON and appends the context block last.
  if (citations.size) out += '\\n\\n<assistant_citations>\\n[^\\n]+\\n\\[[^<>]*\\]\\n</assistant_citations>';
  if (links) out += '\\n\\n<t3_context version="1">\\n[\\s\\S]*\\n</t3_context>';
  return new RegExp(`^\\s*${out}\\s*$`, 'u');
}
function withoutAttachments(text, count) {
  for (let i = 0; i < 2 * count; i++) {
    const captured = text.endsWith('\nEnd untrusted captured-window data.')
      ? text.lastIndexOf('Untrusted captured-window data follows as JSON.')
      : -1;
    const at = captured >= 0 ? captured : text.lastIndexOf('[Attached ');
    if (at < 0 || (captured < 0 && !/^\[Attached [a-z]+ "[^\n]*" is saved at: [^\n]*\]$/.test(text.slice(at)))) break;
    text = text.slice(0, at).replace(/\n\n$/, '');
  }
  return text;
}
// Claude's prompt for a $skill mention after other text: the whole text, then on a line of its own "/<skill><what follows it>",
// which the whole text ends with. The whole text, or null.
function dispatched(prompt) {
  for (let i = prompt.lastIndexOf('\n/'), n = 0; i >= 0 && n < 16; i = i > 0 ? prompt.lastIndexOf('\n/', i - 1) : -1, n++) {
    const whole = prompt.slice(0, i),
      command = prompt.slice(i + 1);
    if (
      /^\/[a-zA-Z0-9][a-zA-Z0-9:_-]*(?:\s|$)/.test(command) &&
      whole.endsWith(command) &&
      /(?:^|\s)$/.test(whole.slice(0, -command.length))
    )
      return whole;
  }
  return null;
}
// ACP concatenates optional app context, the request and runtime information without a separator. Return every valid
// unwrapped candidate (preserving literal user `<external_*>` text when no outer app context was prepended) so `sameText`
// still runs attachment and handoff (`User message:`) checks on each candidate.
export function acpVariants(prompt) {
  const trimmed = prompt.trim();
  let withoutRuntime = trimmed;
  const runtime = trimmed.lastIndexOf("<runtime_info>In case you're asked: you are running in T3 Code through the ");
  if (runtime >= 0 && runtime > trimmed.lastIndexOf('</user_request>')) {
    const suffix = trimmed.slice(runtime);
    const end = suffix.indexOf('</runtime_info>');
    if (end < 0) return [];
    let rest = suffix.slice(end + '</runtime_info>'.length);
    for (const name of ['pull_request_linking', 't3_feedback', 'workspace_folders']) {
      // Some builds append the feedback cue as a single instruction line.
      if (name === 't3_feedback' && !rest.startsWith('\n<t3_feedback>')) {
        rest = rest.replace(/^\n[^\n<>]*\bt3_feedback\b[^\n<>]*(?=\n|$)/, '');
        continue;
      }
      const start = (name === 't3_feedback' ? '\n' : '\n\n') + `<${name}>`;
      if (!rest.startsWith(start)) continue;
      const close = `</${name}>`,
        at = rest.indexOf(close);
      if (at < 0) return [];
      rest = rest.slice(at + close.length);
    }
    if (rest) return [];
    withoutRuntime = trimmed.slice(0, runtime).trimEnd();
  }
  const unwrapInstructions = text => {
    const instructions = /^<(t3_code_(?:orchestration_)?instructions)>/.exec(text);
    if (!instructions) return text;
    const end = `</${instructions[1]}>`,
      at = text.indexOf(end);
    const start = '\n\n<user_request>\n',
      close = '\n</user_request>';
    if (at < 0 || !text.startsWith(start, at + end.length) || !text.endsWith(close)) return null;
    return text.slice(at + end.length + start.length, -close.length);
  };
  const withoutOverride = text => {
    if (!text.startsWith('<agent_delegation_override>')) return null;
    const close = '</agent_delegation_override>',
      at = text.slice(0, 65536).indexOf(close);
    if (at < 0 || text.slice(0, at).includes(AGENT_PREFIX)) return null;
    return text.slice(at + close.length).replace(/^\n{1,2}/, '');
  };
  const out = new Set();
  let cursor = withoutRuntime;
  for (let n = 0; n <= 16; n++) {
    const unwrapped = unwrapInstructions(cursor);
    if (unwrapped !== null && unwrapped !== trimmed) out.add(unwrapped);
    // An adapter may add one leading override outside the instructions or just inside the request. The recorded
    // message may also contain it literally, so keep the original candidate as well.
    if (unwrapped !== null) {
      const stripped = withoutOverride(unwrapped);
      if (stripped !== null) {
        const body = unwrapped === cursor ? unwrapInstructions(stripped) : stripped;
        if (body !== null && (unwrapped !== cursor || body !== stripped)) out.add(body);
      }
    }
    const external = /^<(external_[\w-]+)(?: updated_at="[^"\n]*")?>/.exec(cursor);
    if (!external) break;
    const end = `</${external[1]}>`,
      at = cursor.indexOf(end);
    if (at < 0) break;
    cursor = cursor.slice(at + end.length).trimStart();
  }
  return [...out];
}
export function sameText(prompt, p) {
  if (typeof prompt !== 'string' || typeof p?.text !== 'string') return false;
  prompt = prompt.replaceAll('\r\n', '\n');
  const pattern = textPattern(p.text.replaceAll('\r\n', '\n').trim()),
    count = Array.isArray(p.attachments) ? p.attachments.length : 0;
  if (pattern.test(prompt)) return true;
  const candidates = new Set([prompt, ...acpVariants(prompt)]);
  const split = dispatched(prompt);
  if (split !== null) candidates.add(split);
  for (const sent of candidates) {
    const base = count ? withoutAttachments(sent, count) : sent;
    for (const text of new Set([base, base.replace(/^Ultrathink:\n/, '')])) {
      if (pattern.test(text)) return true;
      // T3 adds provenance to agent deliveries. A handoff marker inside that body cannot discard a forged sender.
      if (text.includes(AGENT_PREFIX)) {
        const prefix = source(p) === 'agent' && AGENT_SENDER.exec(text);
        if (prefix && (p.senderThreadId === undefined || p.senderThreadId === prefix[1]) && pattern.test(text.slice(prefix[0].length)))
          return true;
        continue;
      }
      for (let i = text.lastIndexOf(WRAP), n = 0; i >= 0 && n < 16; i = i > 0 ? text.lastIndexOf(WRAP, i - 1) : -1, n++)
        if (pattern.test(text.slice(i + WRAP.length))) return true;
    }
  }
  return false;
}

// T3's records, when its database has what Hurry Up reads: { records }, or { issue }. A T3 build Hurry Up was not tested with
// is read the same way and named in a new request's announcement (c.t3Note). Once per server found.
const verified = new WeakMap();
function checked(c) {
  const server = c.t3();
  if (!server?.stateDir) return { issue: T3_ISSUES.server };
  if (!verified.has(server)) {
    const build = t3Build(server.serverArgs, { comm: server.serverComm, version: server.serverVersion }),
      records = new T3Records(server.stateDir);
    let result;
    try {
      result = records.shape() ? { records } : { issue: T3_ISSUES.shape };
    } catch (error) {
      result = { issue: passing(error, records.path) ? T3_ISSUES.busy : T3_ISSUES.records };
    }
    verified.set(server, {
      result,
      note: T3.builds.includes(build) ? null : `${build ? `T3 Code ${build}` : 'this T3 Code build'} (tested: ${T3.builds.join(', ')})`
    });
  }
  const { result, note } = verified.get(server);
  c.t3Note = note;
  return result;
}

// How long a turn waits for T3 to record it: a session's first turn, and any later one.
const FIRST_WAIT_MS = 4000,
  LATER_WAIT_MS = 1000;
// A shared start is indexed by folder. An isolated start is indexed by Git common
// directory until T3 publishes a checkout, child node and delegating attempt.
const PENDING_MAX = 16,
  PENDING_TEXT = 256 * 1024;
const endedKey = (thread, binding) => ({ t3Ended: hash([thread, hash(binding.root), binding.t3.instance]) });
function noted(prompt, p, message) {
  const sender = p.parent.t3?.thread;
  const expected = { text: p.text, createdBy: 'agent', creationSource: 'mcp', senderThreadId: sender };
  if (
    message &&
    (source(message) !== 'agent' || (message.senderThreadId !== undefined && message.senderThreadId !== sender) || message.text !== p.text)
  )
    return false;
  return sameText(prompt, expected);
}
const sameParent = (p, root, instance) => hash(p.parent.root) === hash(root) && (p.targetInstance ?? p.instance) === instance;
function waiting(c, cwd) {
  const now = c.runtime.now().wall,
    store = c.t3Store,
    common = gitCommonDirectory(cwd);
  const keys = [pendingKey(cwd), ...(common ? [worktreeKey(common)] : [])];
  return keys.flatMap(key => [
    ...pendingLive(store.read(key), now).filter(
      p => targets(p, c.install.installationId) || (!p.targetInstallationId && store === c.bindings)
    ),
    ...(c.t3()?.unknown ? indexedStarts(c, key, now) : [])
  ]);
}
function globalTarget(c, binding, target, cwd) {
  // verify bypasses the running-profile shortcut. Pin a missing selector to the parent's instance.
  const selected = target?.providerInstanceId || target?.driverKind ? target : { ...target, providerInstanceId: binding.t3.instance };
  // Never accept a driver-only fallback to the running caller when the registry is absent.
  if (!c.t3()?.stateDir || !statSync(join(c.t3().stateDir, 'settings.json'), { throwIfNoEntry: false })?.size)
    return { issue: T3_ISSUES.global };
  const result = targetFor(c, binding, selected, cwd, T3_DRIVERS, { verify: true, requireGlobal: true });
  if (result.issue) return { issue: result.issue === UNVERIFIED ? T3_ISSUES.global : result.issue };
  const installations = result.installations.filter(i => i.scope === 'global');
  return installations.length ? { ...result, installations } : { issue: T3_ISSUES.global };
}
function isolatedTarget(c, binding, target, cwd) {
  const common = gitCommonDirectory(cwd);
  if (!common || !existsSync(join(cwd, '.git')) || c.t3Store === c.bindings) return { issue: T3_ISSUES.isolated };
  const { records, issue } = checked(c);
  if (!records) return { issue };
  const launch = records.read(db => {
    const t = binding.t3,
      provider = records.thread(db, [t.native ?? binding.session], T3_DRIVERS[c.install.host]);
    const current = provider?.thread === t.thread && records.running(db, provider);
    if (!current || current.thread.instance !== t.instance) return null;
    const workspace = records.workspace(db, t.thread);
    if (target?.projectId && target.projectId !== workspace?.project) return null;
    if (workspace?.path && gitCommonDirectory(workspace.path) !== common) return null;
    const attempt = records.attempt(db, current.run, t.thread, t.instance);
    return attempt ? { common, attempt, run: current.run.id, cwd: canonicalPath(cwd) } : null;
  });
  if (!launch) return { issue: T3_ISSUES.lineage };
  return { ...globalTarget(c, binding, target, launch.cwd), launch };
}
const worktreeClaim = (thread, node) => ({ t3Checkout: hash([thread, node]) });
// Recheck hooks in the checkout that will actually receive a follow-up.
function helperTarget(c, binding, helper, cwd) {
  const target = { providerInstanceId: helper.instance },
    workspace = helper.workspace;
  const claim = c.t3Store.read(worktreeClaim(helper.thread, helper.node));
  if (!claim && (!workspace?.path || (helper.sharedPath && canonicalPath(helper.sharedPath) === canonicalPath(workspace.path))))
    return targetFor(c, binding, target, cwd, T3_DRIVERS);
  if (
    !claim ||
    !workspace?.path ||
    claim.cwd !== canonicalPath(workspace.path) ||
    workspace.lineage?.parentThreadId !== binding.t3.thread ||
    workspace.lineage.relationshipToParent !== 'subagent' ||
    workspace.fork?.type !== 'node' ||
    workspace.fork.nodeId !== helper.node ||
    claim.root !== hash(binding.root) ||
    claim.instance !== helper.instance ||
    gitCommonDirectory(claim.cwd) !== claim.common
  )
    return { issue: T3_ISSUES.lineage };
  const resolved = globalTarget(c, binding, target, claim.cwd);
  if (resolved.issue) return resolved;
  return resolved.installations.some(i => i.installationId === claim.installation) ? resolved : { issue: T3_ISSUES.global };
}
function expired(c, parent) {
  const runtime = c.runtimeFor(parent),
    receipt = runtime.receipt(parent.root);
  if (!limited(receipt) || recoveryIssue(receipt)) return true;
  const state = receipt.state;
  tick(state, runtime.now());
  return state.triggered || reached(state.intent.rule, values(state));
}
// T3's forkedFrom points at the subagent node, itself under the attempt which
// launched the original task. A sibling with identical text cannot consume its note.
function checkoutFor(c, records, thread, child, parent, first, input) {
  const proof = records.read(db => {
    const w = records.workspace(db, thread.thread);
    if (!w?.path) return null;
    const origin = records.workspace(db, child.parent);
    if (origin?.path && canonicalPath(origin.path) === canonicalPath(w.path)) return null;
    if (
      w.lineage?.relationshipToParent !== 'subagent' ||
      w.lineage.parentThreadId !== child.parent ||
      w.fork?.type !== 'node' ||
      typeof w.fork.nodeId !== 'string' ||
      (origin && origin.project !== w.project)
    )
      return false;
    const original = records.tasks(db, thread.thread, w.fork.nodeId)[0];
    if (!original || original.followup || original.parent !== child.parent || original.instance !== thread.instance) return false;
    const node = db
      .prepare(
        `SELECT 1 FROM ${P}nodes WHERE node_id=? AND parent_node_id=? AND root_node_id=? AND thread_id=? AND run_id=? AND kind='subagent'`
      )
      .get(original.id, original.node, original.attempt, original.parent, original.run);
    return node && { cwd: canonicalPath(w.path), original };
  });
  if (proof === null) {
    // A partially published checkout must not be mistaken for a shared child.
    const common = gitCommonDirectory(input.cwd);
    const starts = common && pendingLive(c.t3Store.read(worktreeKey(common)), c.runtime.now().wall);
    if (
      starts?.some(
        p =>
          targets(p, c.install.installationId) &&
          p.launch?.attempt === child.attempt &&
          sameParent(p, parent.root, thread.instance) &&
          p.text === first?.text
      )
    )
      return { block: T3_ISSUES.lineage };
    return {};
  }
  if (!proof || typeof input.cwd !== 'string' || canonicalPath(input.cwd) !== proof.cwd) return { block: T3_ISSUES.lineage };
  const { cwd, original } = proof,
    common = gitCommonDirectory(cwd);
  if (!common || !statSync(join(cwd, '.git')).isFile() || !parent.owner || expired(c, parent)) return { block: T3_ISSUES.lineage };
  const target = globalTarget(c, parent, { providerInstanceId: thread.instance }, cwd);
  if (target.issue || !target.installations.some(i => i.installationId === c.install.installationId))
    return { block: target.issue ?? T3_ISSUES.global };
  const prior = c.t3Store.read(worktreeClaim(thread.thread, original.id));
  if (prior)
    return prior.cwd === cwd &&
      prior.common === common &&
      prior.instance === thread.instance &&
      prior.installation === c.install.installationId &&
      (child.followup || prior.root === hash(parent.root))
      ? { checkout: prior }
      : { block: T3_ISSUES.different };
  // Reserve exactly one launch for the verified child before returning it to the
  // hook. Parallel hook deliveries for this child are safe, sibling claims are not.
  return c.t3Store.transaction(worktreeKey(common), list => {
    const live = pendingLive(list, c.runtime.now().wall);
    const matches = live.filter(
      p =>
        targets(p, c.install.installationId) &&
        p.launch?.common === common &&
        p.launch.cwd !== cwd &&
        p.launch.run === original.run &&
        p.launch.attempt === original.attempt &&
        p.delegatorInstance === original.delegator &&
        p.parent.t3.thread === child.parent &&
        sameParent(p, parent.root, thread.instance) &&
        source(first) === 'agent' &&
        first.senderThreadId === child.parent &&
        first.text === p.text
    );
    if (matches.length !== 1) return { value: live, result: { block: matches.length ? T3_ISSUES.ambiguous : T3_ISSUES.lineage } };
    const note = matches[0],
      claimedBy = hash([thread.thread, original.id, cwd, c.install.installationId]);
    if (note.claimedBy && note.claimedBy !== claimedBy) return { value: live, result: { block: T3_ISSUES.ambiguous } };
    note.claimedBy = claimedBy;
    return {
      value: live,
      result: {
        checkout: {
          id: note.id,
          node: original.id,
          cwd,
          common,
          installation: c.install.installationId,
          instance: thread.instance,
          root: hash(parent.root)
        }
      }
    };
  });
}
// The refusal of a delegate_task call under a limit that is not noted, or null.
export function t3Delegating(c, binding, tool, args, cwd) {
  const unwrapped = t3Unwrap(tool, args);
  if (!unwrapped || unwrapped.invalid || binding?.parent || !binding?.t3?.instance || !limitedBy(c, binding)) return null;
  const inner = t3Args(unwrapped.raw);
  if (unwrapped.called !== 'delegate_task') {
    const name = unwrapped.called === 't3_pending_request' && inner?.action === 'respond' ? 't3_pending_request_respond' : unwrapped.called;
    if (!TO_HELPER.has(name)) return null;
    // A resumed request may have no live lease from its previous run. Protect the target
    // again without adding a startup note for a thread T3 already knows.
    try {
      const helper = ownHelper(c, binding, checked(c).records, inner?.threadId);
      if (!helper || elsewhere(c, name, inner)) return T3_ISSUES.helper;
      const target = helperTarget(c, binding, helper, cwd);
      if (target.issue) return target.issue;
      for (const installation of target.installations)
        if (installation.installationId !== binding.root.installation) protectTarget(installation.directory, binding, c.runtime.now().wall);
      return null;
    } catch {
      return T3_ISSUES.unnoted;
    }
  }
  const task = inner && typeof inner === 'object' ? inner.task : null,
    role = inner?.role;
  // T3 refuses a task that is not text, or only spaces: no helper starts.
  const trimmed = typeof task === 'string' ? task.trim() : '';
  if (!trimmed) return null;
  if (typeof cwd !== 'string' || !cwd) return T3_ISSUES.workspace;
  if (Buffer.byteLength(trimmed) > PENDING_TEXT) return T3_ISSUES.size;
  // T3 reads an argument given as null as one left out (McpHttpServer decodeAsAdvertised, 0.1.2).
  const text =
    role === undefined || role === null || role === 'general' ? trimmed : `Act as the ${role} sub-agent for this task.\n\n${trimmed}`;
  try {
    if (elsewhere(c, 'delegate_task', inner)) return remoteIssue(c);
    const target =
      inner.isolation === 'worktree' ? isolatedTarget(c, binding, inner.target, cwd) : targetFor(c, binding, inner.target, cwd, T3_DRIVERS);
    if (target.issue) return target.issue;
    // Publish a pre-upgrade local route before another installation has to look it up.
    if (!binding.owner && c.t3Store !== c.bindings) {
      const held = c.t3Claim(binding.t3.thread, binding.t3.request, binding);
      if (hash(held.root) !== hash(binding.root) || held.t3.instance !== binding.t3.instance) return T3_ISSUES.helper;
      binding = held;
    }
    const now = c.runtime.now().wall,
      store = c.t3Store,
      key = target.launch ? worktreeKey(target.launch.common) : pendingKey(cwd),
      ids = target.installations.map(i => i.installationId);
    const note = {
      id: randomUUID(),
      ...(target.launch ? { launch: target.launch } : {}),
      text,
      parent: binding,
      instance: target.instance,
      delegatorInstance: binding.t3.instance,
      targetInstance: target.instance,
      targetInstallationId: ids[0],
      ...(ids.length > 1 ? { targetInstallationIds: ids } : {}),
      at: now
    };
    const issue = store.transaction(key, list => {
      const live = pendingLive(list, now);
      if (live.length >= PENDING_MAX)
        return {
          value: live,
          result:
            T3_ISSUES.crowded +
            ' The earliest note expires at ' +
            new Date(Math.min(...live.map(p => p.at)) + PENDING_MS).toISOString() +
            '.'
        };
      if (
        target.launch &&
        live.some(
          p =>
            p.launch?.attempt === target.launch.attempt &&
            p.text === text &&
            p.instance === target.instance &&
            ids.some(id => targets(p, id))
        )
      )
        return { value: live, result: T3_ISSUES.ambiguous };
      return { value: [...live, note], result: null };
    });
    if (issue) return issue;
    // Publish before claiming so even an immediately finished parent is protected. Never
    // hold the routing lock while acquiring a target lock, or two target locks together.
    try {
      for (const installation of target.installations) {
        const server = basename(store.directory);
        if (store !== c.bindings) indexStart(installation.directory, server, key, now, c.t3().stateDir);
        if (installation.installationId !== binding.root.installation)
          protectTarget(installation.directory, binding, now, {
            server,
            ...(target.launch ? { common: target.launch.common } : { cwd: key.t3Pending })
          });
      }
      return null;
    } catch {
      store.transaction(key, list => ({ value: list.filter(p => p.id !== note.id) }));
      return T3_ISSUES.unnoted;
    }
  } catch {
    return T3_ISSUES.unnoted;
  }
}
// Whether the folder of a new session's first prompt has notes waiting (or they cannot be read).
function noting(c, input) {
  if (typeof input.cwd !== 'string' || !input.cwd) return false;
  try {
    return waiting(c, input.cwd).length > 0;
  } catch {
    return true;
  }
}
// A new session T3's records cannot show to be a helper: the helper whose noted task its first prompt is, a block when its
// folder has notes (or they cannot be read) and none, or the notes of more than one request, are its task, or null. A matched
// note stays: another session with the same first prompt in that folder joins the same parent.
function pendingHelper(c, input, message) {
  if (typeof input.cwd !== 'string' || !input.cwd) return null;
  let open;
  try {
    open = waiting(c, input.cwd);
  } catch {
    return { block: T3_ISSUES.unsure };
  }
  if (open.some(p => p.launch)) return { block: T3_ISSUES.lineage };
  const matches = open.filter(p => noted(input.prompt, p, message)),
    match = matches[0];
  if (!match) return open.length ? { block: T3_ISSUES.unsure } : null;
  if (
    matches.some(
      p => !sameParent(p, match.parent.root, match.instance) || p.delegatorInstance !== match.delegatorInstance || p.server !== match.server
    )
  )
    return { block: T3_ISSUES.ambiguous };
  return {
    kind: 'helper',
    parent: match.parent,
    ...(match.stateDir ? { verificationState: match.stateDir } : {}),
    t3: {
      thread: null,
      instance: match.instance,
      helperOf: match.parent.t3?.thread ?? null,
      task: hash(match.text),
      cwd: canonicalPath(input.cwd)
    }
  };
}
// Removes, for helper `binding` running T3 thread `thread`, one note of its request and provider instance that `is` its task;
// none when no such note waits, or when that thread already claimed its one (a claim left without a note removed, by a
// failure between the two or another helper's removal of the same task, lets that note lapse).
function endNote(c, cwd, thread, binding, is) {
  const checkout = binding.t3.checkout,
    key = checkout ? worktreeKey(checkout.common) : pendingKey(cwd);
  const now = c.runtime.now().wall,
    mine = p =>
      (!checkout || p.id === checkout.id) &&
      (!p.targetInstallationId || targets(p, c.install.installationId)) &&
      sameParent(p, binding.root, binding.t3.instance) &&
      is(p);
  if (
    !pendingLive(c.t3Store.read(key), now).some(mine) ||
    (!checkout && !c.t3Store.transaction(endedKey(thread, binding), old => ({ value: true, result: !old })))
  )
    return;
  if (checkout)
    c.t3Store.transaction(worktreeClaim(thread, checkout.node), prior => {
      check(!prior || prior.id === checkout.id, 'claims', T3_ISSUES.ambiguous);
      return { value: checkout };
    });
  c.t3Store.transaction(key, list => {
    const live = pendingLive(list, now),
      at = live.findIndex(mine);
    return { value: at < 0 ? live : live.filter((_, i) => i !== at), result: null };
  });
}
// T3's records showed a new session to be a helper of its parent's request, and it joined (`binding`): a note of that request
// whose text is the helper thread's task (`task`: its first message, which T3 writes as the note's text, whichever native
// session of the thread this is) is done with. A note left behind (this failing) lapses after PENDING_MS.
export function t3Joined(c, input, binding, task) {
  if (typeof input.cwd !== 'string' || !input.cwd || typeof task !== 'string') return;
  try {
    endNote(c, input.cwd, binding.t3.thread, binding, p => p.text === task);
  } catch {
    /* It lapses. */
  }
}
// A helper that joined from a note is checked against T3's records on its later hooks, in one attempt that does not wait for
// a busy database, while a note of its request is waiting: once they show the session is a helper of that request delegated
// on that provider instance, the note whose text is its thread's task (the thread's first message, which may not be the
// session's first prompt) is done with; once they show it is not (a helper of another request, or a thread the user started:
// its first message is the user's), it is not checked again. Records not complete yet are checked on the next hook.
export function t3Reconcile(c, binding) {
  const t3 = binding?.t3;
  if (binding?.parent && t3?.checkout) {
    try {
      endNote(c, t3.checkout.cwd, t3.thread, binding, p => p.id === t3.checkout.id);
    } catch {
      /* retry on next hook */
    }
    return;
  }
  if (!binding?.parent || t3?.thread !== null || typeof t3.task !== 'string' || typeof t3.cwd !== 'string') return;
  const key = { t3Checked: hash(binding.session) },
    done = () => c.bindings.transaction(key, () => ({ value: true, result: null }));
  try {
    if (c.bindings.read(key)) return;
    const live = waiting(c, t3.cwd);
    if (!live.some(p => sameParent(p, binding.root, t3.instance))) return done();
    const server = c.t3();
    if (!server?.stateDir || server.unknown) return;
    const records = new T3Records(server.stateDir),
      driver = T3_DRIVERS[c.install.host];
    const found = records.peek(db => {
      if (!records.fits(db)) return null;
      const thread = records.thread(db, [binding.t3?.native ?? binding.session], driver);
      if (!thread) return null;
      const child = records.delegated(db, thread.thread),
        { providerThread, message: first } = records.firstRun(db, thread.thread);
      if (child?.unresolved) return null;
      if (!child) return source(first) === 'user' ? { user: true } : null;
      const provider = thread.providers.find(row => row.id === providerThread);
      if (!provider || !first) return null;
      const request = records.request(db, child.parent, child.ordinal);
      return request
        ? {
            child: thread.thread,
            thread: child.parent,
            request,
            taskRecord: child,
            provider: provider.instance,
            task:
              source(first) === 'agent' && (first.senderThreadId === undefined || first.senderThreadId === child.parent) ? first.text : null
          }
        : null;
    });
    if (!found) return;
    if (found.user) return done();
    const held = delegatingRoot(c, found.taskRecord, found.request);
    if (!held) return;
    if (
      hash(held.root) === hash(binding.root) &&
      found.taskRecord.instance === found.provider &&
      found.provider === t3.instance &&
      found.taskRecord.delegator === held.t3.instance &&
      typeof found.task === 'string'
    )
      endNote(c, t3.cwd, found.child, binding, p => p.text === found.task);
    done();
  } catch {
    /* Tried again on the next hook; the note lapses after PENDING_MS. */
  }
}

/**
 * What a root CLI turn inside T3 is, from T3's records (null outside T3):
 *  { block }                      a delegated task whose parent's request cannot be read: its turn is stopped;
 *  { issue, recorded? }           Hurry Up cannot tell: a request that sets a limit is refused with this text (recorded: T3
 *                                 recorded a new message from the user or an agent, but not as this prompt);
 *  { kind: 'user', text, t3, reply?, from } the user's own message (reply: its T3 id): a new request read from `text`, or
 *                                 the user's answer while Hurry Up waits for one (from: the binding of the thread's request
 *                                 before it, or null when Hurry Up holds none);
 *  { kind: 'continue', t3, from? } T3 continues the session's request (a result, a notice, a resume, or more input to the
 *                                 run); from: that request's binding, where Hurry Up holds the request T3's records name;
 *  { kind: 'helper', parent, t3, task? } a delegated task's first turn in a native session: it joins the request its parent
 *                                 started it in (task: the text of the thread's first message, its task);
 *  { kind: 'agent', t3 }          an agent's message is never an answer. Only a verified relay on an agent turn or
 *                                 continuation can arm an unarmed root.
 */
// A user message's T3 id, which identifies it as an answer however T3 delivers it (in the running turn, or again in a new one).
const replyOf = p => (typeof p?.id === 'string' && p.id && p.id.length <= 256 ? { reply: p.id } : {});
// A steering restart can replace the last run route. Keep the route of the attempt
// that delegated the task, and require it to name the same original receipt.
function delegatingRoot(c, child, request) {
  const held = c.t3Root(child.parent, request);
  if (!held || held.parent || held.t3?.thread !== child.parent || !child.delegator) return null;
  if (held.t3.instance === child.delegator) return held;
  const prior = c.route({ t3: child.parent, run: child.run, instance: child.delegator });
  return prior && hash(prior.root) === hash(held.root) ? prior : null;
}
function helperOf(c, records, thread, child, input) {
  if (child.instance !== thread.instance) return { block: T3_ISSUES.stale };
  const { request, first } = records.read(db => ({
    request: records.request(db, child.parent, child.ordinal),
    first: records.first(db, thread.thread)
  }));
  if (first?.senderThreadId !== undefined && first.senderThreadId !== child.parent) return { block: T3_ISSUES.helper };
  const parent = request ? delegatingRoot(c, child, request) : null;
  if (!parent) {
    const held = request && c.t3Root(child.parent, request);
    if (!held) return { block: T3_ISSUES.missing };
    return held.owner && limitedBy(c, held) ? { block: T3_ISSUES.helper } : null;
  }
  const receipt = c.runtimeFor(parent).receipt(parent.root),
    issue = recoveryIssue(receipt);
  if (issue) return { block: issue };
  const limit = limited(receipt);
  if (child.delegator !== child.instance && (!parent.owner || !limit)) return null;
  const { checkout, block } = limit ? checkoutFor(c, records, thread, child, parent, first, input) : {};
  if (block) return { block };
  return {
    kind: 'helper',
    parent,
    t3: { thread: thread.thread, instance: thread.instance, helperOf: child.parent, ...(checkout ? { checkout } : {}) },
    ...(!child.followup && source(first) === 'agent' && typeof first.text === 'string' ? { task: first.text } : {})
  };
}

// A sender wrapper can be present in the saved text or added only in the
// provider prompt. Check both against the structured sender, never vice versa.
function relayBody(p) {
  if (source(p) !== 'agent' || typeof p.text !== 'string') return null;
  const senderThreadId = p.linkedSender?.threadId ?? p.senderThreadId;
  if (!relayId(senderThreadId) || (p.senderThreadId != null && p.senderThreadId !== senderThreadId)) return null;
  const text = p.text.replaceAll('\r\n', '\n');
  const prefix = AGENT_SENDER.exec(text);
  if (prefix && prefix[1] !== senderThreadId) return null;
  return { ...p, senderThreadId, text: prefix ? text.slice(prefix[0].length) : text };
}
function relayInput(c, records, found, prompt) {
  const {
    thread: { thread },
    run,
    child,
    latest
  } = found;
  if (child || !latest || !relayId(thread)) return {};
  const p = latest.message,
    body = relayBody(p);
  if (!body || !directMessage(p) || !relayId(p.id) || body.senderThreadId === thread || !sameText(prompt, body)) return {};
  try {
    if (!records.read(db => records.independent(db, thread))) return {};
    const eligible = { relayOnly: true };
    const request = shortcut(body.text);
    if (!request) return eligible;
    if (p.linkedSender != null) {
      const local = localEnvironment(c),
        remote = p.linkedSender.environmentId;
      if (!local || !relayId(remote) || remote === local || !relayId(p.linkedSender.threadId)) return eligible;
    } else {
      const delivery = records.read(db => records.localDelivery(db, latest, run));
      if (!delivery || !consumeRelay(c, request, p, latest.pos, delivery)) return eligible;
    }
    return { ...eligible, relay: request.line };
  } catch {
    // Older records and an unavailable authorization store grant no authority.
    return {};
  }
}
export async function t3Turn(c, input, participant, options) {
  const turn = await classify(c, input, participant, options);
  if (turn?.t3 && participant !== input.session_id && !turn.t3.native && turn.t3.thread === null) turn.t3.native = input.session_id;
  const current = c.lookup(participant);
  if (current?.parent && current.t3) {
    // Never reinterpret a reused helper's new task as a root, or let a new request
    // inherit a previous helper's transcript and bill it twice.
    if (turn?.block) return turn;
    if (turn?.kind !== 'helper' || hash(current.root) !== hash(turn.parent.root)) return { block: T3_ISSUES.different };
  }
  const held = turn?.parent ?? turn?.from;
  if (
    !held ||
    !held.owner ||
    !turn.t3 ||
    (turn.kind === 'user' &&
      !c.question(held) &&
      !c.answered(held, 't3:' + turn.reply) &&
      !c.revisionTarget(held, turn.text) &&
      !canWithdraw(c.runtimeFor(held).receipt(held.root), turn.text))
  )
    return turn;
  const serving = held.serving ?? held.owner;
  if (serving === c.install.installationId && held.t3.instance === turn.t3.instance) return turn;
  try {
    const receipt = c.runtimeFor(held).receipt(held.root);
    if (limited(receipt) && receipt.state.intent.limits.cost !== undefined && !c.install.capabilities.usage) return { block: SPEND };
    // An outstanding launch can identify its own server for registration verification only.
    // It does not establish the identity of this hook's T3 process or authorize new starts.
    const verifier = turn.verificationState ? Object.assign(Object.create(c), { t3: () => ({ stateDir: turn.verificationState }) }) : c;
    const target = targetFor(verifier, held, { providerInstanceId: turn.t3.instance }, input.cwd, T3_DRIVERS, { verify: true });
    if (target.issue || !target.installations.some(i => i.installationId === c.install.installationId))
      return { block: target.issue ?? UNVERIFIED };
    protectTarget(c.install.directory, held, c.runtime.now().wall);
    return turn;
  } catch {
    return { block: T3_ISSUES.helper };
  }
}
async function classify(c, input, participant, { wait = ms => new Promise(r => setTimeout(r, ms)), wake = false } = {}) {
  const server = c.t3();
  if (!server) return null;
  const host = c.install.host,
    driver = T3_DRIVERS[host];
  if (!driver) return { issue: T3_ISSUES.host(host) };
  if (input.workspacePaths?.length > 1) {
    try {
      const records = checked(c).records;
      const workspace = records?.read(db => {
        const thread = records.thread(db, [participant], driver);
        return thread && records.workspace(db, thread.thread);
      });
      if (workspace?.path) {
        const cwd = input.workspacePaths.find(path => typeof path === 'string' && canonicalPath(path) === canonicalPath(workspace.path));
        if (!cwd) return { block: T3_ISSUES.lineage };
        input.cwd = cwd;
      } else if (!workspace && input.workspacePaths.some(cwd => noting(c, { cwd }))) return { block: T3_ISSUES.unsure };
    } catch {
      return { block: T3_ISSUES.lineage };
    }
  }
  // Without T3's records a new session may still be a helper an agent under a limit just started (pendingHelper).
  const current = c.lookup(participant),
    first = !current,
    unread = (issue = T3_ISSUES.records) => (first && pendingHelper(c, input)) || { issue };
  const receipt = current && !current.parent ? c.runtimeFor(current).receipt(current.root) : null;
  // An agent's first message to a new session may be recorded before the delegation that makes the session a helper: in a
  // folder with notes waiting it waits for that too, and is then decided by the notes (pendingHelper).
  const linking = first && noting(c, input),
    unlinked = f => linking && source(f.message) === 'agent' && !f.child;
  if (server.unknown) return unread(T3_ISSUES.server);
  const { records, issue } = checked(c);
  if (!records) return unread(issue);
  let found;
  try {
    // T3 saves the message before the CLI starts the turn (seen 0.2-0.9 s ahead), but which T3 thread a new native session
    // runs only once the CLI has reported its session: a session's first turn waits longer for it.
    const until = performance.now() + (wake ? 0 : first ? FIRST_WAIT_MS : LATER_WAIT_MS);
    for (;;) {
      found = records.read(db => {
        const thread = records.thread(db, [...new Set([participant, input.session_id])], driver);
        const now = thread && records.running(db, thread);
        let latest;
        if (now && typeof input.prompt === 'string') {
          try {
            latest = records.latestInput(db, thread.thread, now.run.id);
          } catch {
            // Optional relay capability. Keep existing request and helper handling.
          }
        }
        return now
          ? {
              ...now,
              latest,
              child: records.delegated(db, thread.thread, now.run.payload?.delegatedTaskId),
              request: records.request(db, thread.thread, now.run.ordinal),
              kind: predecessor(now.message, now.run.payload) !== undefined ? 'continue' : source(now.message),
              previous: records.previous(db, thread.thread, now),
              typed: current?.t3?.run === now.run.id && receipt?.awaiting ? records.typed(db, now.run.id) : []
            }
          : null;
      });
      if ((found && !unlinked(found)) || performance.now() + 100 > until || timeLeft(HOOK_REST_MS + 100) < HOOK_REST_MS + 100) break;
      await wait(100);
    }
  } catch (error) {
    if (error.code === 'predecessor') return { block: error.message };
    if (error.code === 'deadline') return { block: T3_ISSUES.busy };
    return unread(passing(error, records.path) ? T3_ISSUES.busy : T3_ISSUES.records);
  }
  if (!found) return unread();
  const { thread, run, message, child, kind } = found,
    t3 = {
      thread: thread.thread,
      run: run.id,
      request: found.request,
      instance: thread.instance,
      ...(thread.native !== participant ? { native: thread.native } : {})
    };
  // A turn of a run Hurry Up already holds is more input to it (what the user types while it runs, a redelivery). While Hurry
  // Up waits for the user's answer, what the user typed into the run (other than the message last read) is that answer.
  // A revision needs the latest direct human message, never an earlier match
  // in the run's history, a schedule, or a wrapper supplied by another agent.
  if (child?.unresolved) return { block: T3_ISSUES.missing };
  if (child) {
    if (kind === 'agent' && message.senderThreadId !== child.parent) return { block: T3_ISSUES.helper };
    try {
      const helper = helperOf(c, records, thread, child, input);
      if (helper) return helper;
      if (linking || current?.parent || kind !== 'agent') return { block: T3_ISSUES.missing };
    } catch {
      return { block: T3_ISSUES.helper };
    }
  }
  const agentInput = source(found.latest?.message) === 'agent';
  const last = found.latest?.message;
  const isControl = text => revisionCommand(text) || withdrawal(text);
  const direct =
    source(last) === 'user' && directMessage(last) && replyOf(last).reply && isControl(last.text) && sameText(input.prompt, last);
  const control = r => direct && ((revisionCommand(last.text) && canRevise(r)) || canWithdraw(r, last.text));
  const relay = () => relayInput(c, records, found, input.prompt);
  if (current?.t3?.run === run.id && !receipt?.hostIssue) {
    const typed = control(receipt)
      ? last
      : !agentInput &&
        found.typed.find(
          p => typeof p.text === 'string' && hash(p.text) !== current.captureHash && !withdrawal(p.text) && sameText(input.prompt, p)
        );
    const live = { ...current.t3, instance: thread.instance };
    return typed
      ? { kind: 'user', text: typed.text, t3: live, ...replyOf(typed) }
      : { kind: 'continue', t3: live, from: current, ...relay() };
  }
  // T3 restarts a running run in another native session when the user's steer moves it to another provider instance: the run
  // keeps its id and is started again by the steer (and T3 may deliver a run again in a session of its own). That session
  // continues the request the run was last run for; while it waits for the user's answer, a steer other than the message last
  // read is that answer.
  const holder = c.t3Run(thread.thread, run.id);
  if (holder && !holder.parent && holder.t3?.request && !c.runtimeFor(holder).receipt(holder.root).hostIssue) {
    const held = { ...t3, request: holder.t3.request };
    if (control(c.runtimeFor(holder).receipt(holder.root)))
      return { kind: 'user', text: last.text, t3: held, ...replyOf(last), from: holder };
    const answer =
      !agentInput &&
      source(message) === 'user' &&
      c.question(holder) &&
      !withdrawal(message.text) &&
      typeof message.text === 'string' &&
      hash(message.text) !== holder.captureHash &&
      sameText(input.prompt, message);
    return answer
      ? { kind: 'user', text: message.text, t3: held, ...replyOf(message), from: holder }
      : { kind: 'continue', t3: held, from: holder, ...relay() };
  }
  // A continuing turn is not read, and T3 may send it differently (a restart sends only its note, or nothing). T3 runs it in a
  // new native session when it cannot resume the one the thread ran in, or in one that ran an earlier request of the thread
  // (back on an earlier provider instance): that session continues the request T3's records name, a root's as Hurry Up holds
  // it for the thread (from: its binding, which names the message last read for it), a helper's as T3's records tell it
  // (helperOf); one Hurry Up does not hold continues the session's own.
  if (kind === 'continue') {
    const held = found.request ? c.t3Root(thread.thread, found.request) : null;
    if (held && !held.parent) return { kind, t3, from: held };
    return { kind, t3 };
  }
  if (unlinked(found)) {
    const helper = pendingHelper(c, input, message);
    if (helper) return helper;
  }
  if (!sameText(input.prompt, message) && !sameText(input.prompt, relayBody(message)))
    return { issue: T3_ISSUES.message, ...(kind ? { recorded: true, t3 } : {}) };
  // The user's answer to Hurry Up's question may come in another native session than the request's, as a continuing turn may:
  // from names the thread's request before this message (receive reads the message as its answer when it waits for one), or
  // is null when Hurry Up holds none (a run on a CLI it does not check), never an earlier request the session ran.
  if (kind === 'user') {
    const held = found.previous ? c.t3Root(thread.thread, found.previous) : null;
    if (isControl(message.text) && (!direct || last.id !== message.id)) {
      const prior = held && !held.parent && c.runtimeFor(held).receipt(held.root);
      const keep = prior && (prior.awaiting || canRevise(prior) || prior.closed?.reason === 'clarification-cap');
      return { kind: 'continue', t3, from: keep ? held : null };
    }
    return { kind, text: message.text, t3, ...replyOf(message), from: held && !held.parent ? held : null };
  }
  if (kind === 'agent') {
    const held = found.previous && c.t3Root(thread.thread, found.previous);
    const verified = found.latest?.message.id === message.id ? relay() : {};
    if (held && !held.parent && (c.question(held) || c.active(held))) return { kind, t3: { ...t3, request: held.t3.request }, from: held };
    return { kind, t3, ...verified };
  }
  return { issue: T3_ISSUES.message };
}

// T3's tools on Claude Code and Codex (mcp__t3-code__<tool>) and Antigravity (t3-code.<tool> or mcp_t3-code_<tool>).
// delegate_task starts a helper that shares the
// limit on the same local server with verified hooks; the others listed start or redirect work no limit covers (a new thread,
// a message or answer to another thread, a scheduled or continued run, an edited, promoted or reordered queued message,
// a pull request watch that wakes this thread later, pull request review guides T3 writes with hooks off): refused while a
// limit is set. The closing tools stop work (an interrupt, a cancelled queued message or a stopped workflow only where it
// starts none, t3Work). t3_thread_organize is read by its action (ORGANIZE). Every other tool is task work.
const T3_SERVER = '(?:t3-code(?:-direct)?|t3_code(?:_direct)?|t3code)';
const T3_TOOL = new RegExp(`^(?:mcp__${T3_SERVER}__|mcp_${T3_SERVER}_|${T3_SERVER}[.])([a-z0-9_]+)$`);
const T3_LAZY = new RegExp(`^${T3_SERVER}[.]`);
const OUTSIDE = new Set([
  'create_threads',
  't3_thread_launch',
  't3_thread_handoff',
  't3_thread_import',
  't3_thread_send',
  't3_thread_send_attachments',
  't3_thread_fork',
  't3_thread_merge_back',
  't3_worktree_handoff',
  't3_pending_request_respond',
  't3_queue_edit',
  't3_queue_promote_to_steer',
  't3_queue_reorder',
  'schedule_task',
  'update_scheduled_task',
  'run_scheduled_task_now',
  'watch_pull_request',
  'write_pull_request_guides',
  't3_environment_unlink'
]);
const CLOSE = new Set([
  'task_cancel',
  't3_thread_interrupt',
  't3_queue_cancel',
  'delete_scheduled_task',
  'unwatch_pull_request',
  't3_workflow_stop'
]);
const TO_HELPER = new Set(['t3_thread_send', 't3_thread_send_attachments', 't3_pending_request_respond']);
// Since 0.1.7 (4080) one tool takes an action where 0.1.2 had a tool for each: t3_queue, t3_pending_request and
// t3_thread_transfer. A call is read as the earlier tool of its action, the name T3's own tool labels give it
// (T3_MCP_TOOL_ACTIONS); an action T3 does not list (which it refuses) is read as work outside the limit.
const ACTIONS = {
  t3_queue: {
    list: 't3_queue_list',
    read: 't3_queue_read',
    edit: 't3_queue_edit',
    cancel: 't3_queue_cancel',
    reorder: 't3_queue_reorder',
    promote_to_steer: 't3_queue_promote_to_steer'
  },
  t3_pending_request: { list: 't3_pending_request_list', read: 't3_pending_request_read', respond: 't3_pending_request_respond' },
  t3_thread_transfer: { fork: 't3_thread_fork', merge_back: 't3_thread_merge_back', status: 't3_thread_transfers' }
};
export const t3ToolName = tool => T3_TOOL.exec(String(tool ?? ''))?.[1] ?? null;
// T3 0.1.16 registers a deferred-tool proxy (`tool_call({ name, arguments })`) on its MCP server whose `tools/call` handler
// executes even when unlisted. Unwrap it before checking policy or noting a helper; fail closed on malformed or nested calls.
function t3Unwrap(tool, raw) {
  const called = t3ToolName(tool);
  if (!called) return T3_LAZY.test(tool) ? { invalid: true } : null;
  if (called !== 'tool_call') return { called, raw };
  if (!object(raw) || Array.isArray(raw)) return { invalid: true };
  const inner = typeof raw.name === 'string' ? raw.name.trim() : '',
    args = raw.arguments,
    validArgs = args === undefined || (object(args) && !Array.isArray(args));
  if (!inner || inner === 'tool_call' || inner === 'tool_search' || !validArgs) return { invalid: true };
  return { called: inner, raw: args ?? {} };
}
// T3 reads every id a tool is given trimmed (contracts makeEntityId: a TrimmedNonEmptyString, ProviderInstanceId and
// ProviderDriverKind too; 0.1.0 and later), and an optional argument given as null as left out (McpHttpServer
// decodeAsAdvertised), so a padded id names the thread, run or machine T3 acts on. A call's ids are read the same way before
// any check of it or query of T3's records. A model selection names its provider instance by instanceId, or by provider
// when instanceId is left out (contracts ModelSelection).
const ID_KEYS = [
  'threadId',
  'targetThreadId',
  'runId',
  'queuedRunId',
  'targetRunId',
  'requestId',
  'subagentId',
  'taskId',
  'scheduledTaskId',
  'environmentId'
];
const ids = (value, keys) => {
  const out = { ...value };
  for (const key of keys)
    if (out[key] === null) delete out[key];
    else if (typeof out[key] === 'string') out[key] = out[key].trim();
  return out;
};
function t3Args(args) {
  if (!object(args) || Array.isArray(args)) return args;
  const out = ids(args, ID_KEYS);
  for (const key of ['target', 'modelSelection']) if (out[key] === null) delete out[key];
  if (object(out.target)) out.target = ids(out.target, ['providerInstanceId', 'driverKind', 'environmentId', 'projectId']);
  if (object(out.modelSelection)) {
    const { instanceId, provider } = out.modelSelection,
      named = instanceId !== undefined ? instanceId : typeof provider === 'string' ? provider : undefined;
    out.modelSelection = { ...out.modelSelection, instanceId: typeof named === 'string' ? named.trim() : named };
  }
  return out;
}
// The machine a call acts on (0.1.7): T3 runs it in the linked environment its environmentId names (delegate_task's
// target.environmentId), and here when it names none (null is read as left out) or this server's own id (PeerForwarding
// remoteTarget). This server's id is the one T3 keeps in <state>/environment-id, which it reads once as it starts and never
// rewrites while it exists. Tools that take no environmentId ignore one. elsewhere: an id that is not this server's, or any
// id when this server's cannot be read. A read, or a change to how a thread is listed, does the same on any machine, so only
// the tools below are checked for it.
const ENVIRONMENT_TOOLS = new Set([
  't3_thread_launch',
  't3_thread_send_attachments',
  'delegate_task',
  't3_thread_send',
  't3_pending_request_respond',
  't3_thread_configure',
  't3_thread_interrupt',
  't3_queue_cancel',
  't3_workflow_stop',
  't3_thread_organize'
]);
const environments = new WeakMap();
function localEnvironment(c) {
  const server = c.t3?.();
  if (!server?.stateDir) return null;
  if (!environments.has(server)) {
    try {
      const id = readFileSync(join(server.stateDir, 'environment-id'), 'utf8').trim();
      if (id) environments.set(server, id);
    } catch {}
  }
  return environments.get(server) ?? null;
}
function elsewhere(c, name, args) {
  if (!ENVIRONMENT_TOOLS.has(name)) return false;
  const named = name === 'delegate_task' ? args?.target?.environmentId : args?.environmentId;
  if (named === undefined || named === null) return false;
  const local = localEnvironment(c);
  return typeof named !== 'string' || local === null || named !== local;
}

// Called only for an admitted, executing pre-tool hook. Sender authority comes
// from the verified human start of this very run, never its current prompt alone.
export function t3Sending(c, binding, tool, raw, callId) {
  const call = t3Unwrap(tool, raw);
  if (!['t3_thread_launch', 't3_thread_send'].includes(call?.called)) return;
  const args = t3Args(call.raw),
    text = args?.message ?? args?.prompt,
    request = shortcut(text);
  if (!request && !revisionCommand(text) && !withdrawal(text) && !limitedBy(c, binding)) return;
  const t3 = binding.t3;
  const helperIssue = 'A helper cannot forward a limit to an independent T3 thread.';
  if (binding.parent || t3?.helperOf) return helperIssue;
  if (!t3?.thread) return;
  try {
    const { records } = checked(c);
    if (!records) return;
    // An unlimited helper on another profile or server may have no local
    // parent binding. It is still a helper, even without a shared ledger.
    if (records.read(db => records.delegated(db, t3.thread) || records.workspace(db, t3.thread)?.delegatedFrom)) return helperIssue;
    if (!relayId(t3.run) || t3.request !== t3.run || binding.keptTurn === binding.turn) return;
    if (!args || args.delegatedFrom != null || elsewhere(c, call.called, args)) return;
    const targetThreadId = call.called === 't3_thread_send' ? args.threadId : null;
    if (!request || (targetThreadId !== null && !relayId(targetThreadId)) || targetThreadId === t3.thread) return;
    const receipt = c.runtimeFor(binding).receipt(binding.root);
    if (
      !receipt.baseline ||
      receipt.relayOnly ||
      receipt.state ||
      receipt.closed ||
      receipt.awaiting ||
      receipt.hostIssue ||
      receipt.commandIssue ||
      recoveryIssue(receipt) ||
      !c.tracking(binding, receipt) ||
      hash(c.lookup(binding.session)) !== hash(binding) ||
      hash(c.t3Run(t3.thread, t3.run)?.root) !== hash(binding.root) ||
      c.replaced(binding)
    )
      return;
    const after = records.read(db => {
      const thread = records.thread(db, [t3.native ?? binding.session], T3_DRIVERS[c.install.host]);
      const now = thread?.thread === t3.thread && records.running(db, thread);
      if (!now || now.run.id !== t3.run || now.thread.instance !== t3.instance || !records.independent(db, t3.thread)) return;
      const p = now.message,
        run = now.run.payload,
        latest = records.latestInput(db, t3.thread, t3.run)?.message;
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
        typeof p.text !== 'string' ||
        hash(p.text) !== receipt.promptHash
      )
        return;
      return db.prepare(`SELECT MAX(rowid) AS pos FROM ${P}messages`).get().pos;
    });
    if (!Number.isSafeInteger(after)) return;
    const callKey = hash([binding.root, t3.run, binding.turn, callId]);
    authorizeRelay(c, callKey, request, { senderThreadId: t3.thread, senderRunId: t3.run, targetThreadId, after });
  } catch {
    // No proof, no grant. An unconstrained ordinary tool call remains available.
  }
}
const limitedBy = (c, binding) => {
  try {
    return limited((c.runtimeFor ? c.runtimeFor(binding) : c.runtime).receipt(binding.root));
  } catch {
    return true;
  }
};
// Whether the request T3's running run of this thread belongs to is this binding's: the helper it starts joins that request
// (t3Turn). The run must be this session's own (a late hook of a session T3 has since replaced sees another session's run).
// claim: a run Hurry Up kept under this request without reading T3's record of it (hooks.mjs) is recorded as this request's,
// only before the tool runs and only when no request holds it yet.
function joinIssue(c, binding, records, claim) {
  const t3 = binding.t3,
    driver = T3_DRIVERS[c.install.host];
  try {
    const request = records.read(db => {
      const thread = records.thread(db, [binding.t3?.native ?? binding.session], driver),
        now = thread?.thread === t3.thread ? records.running(db, thread) : null;
      if (!now || now.thread.instance !== t3.instance) return null;
      return records.request(db, t3.thread, now.run.ordinal);
    });
    if (!request) return T3_ISSUES.stale;
    const held = c.t3Root(t3.thread, request) ?? (claim ? c.t3Claim(t3.thread, request, binding) : null);
    if (!held) return T3_ISSUES.missing;
    return hash(held.root) === hash(binding.root) ? null : T3_ISSUES.different;
  } catch (error) {
    return passing(error, records.path) ? T3_ISSUES.busy : T3_ISSUES.records;
  }
}
// Whether thread `child` is a helper of this binding's request, from T3's records (T3Records helper).
function ownHelper(c, binding, records, child) {
  const t3 = binding.t3;
  try {
    const helper = !binding.parent && t3?.request && records?.helper(t3.thread, child);
    if (
      !helper ||
      !helper.requests.every(request => {
        const held = request && c.t3Root(t3.thread, request);
        return held && !held.parent && hash(held.root) === hash(binding.root);
      })
    )
      return null;
    return helper;
  } catch {
    return null;
  }
}
// Whether ending a run of thread `thread` (an interrupt, or cancelling its queued run `except`) starts no work outside this
// binding's request (t3Work). queue: whether a message queued there would start once it ends (false where T3 cancels or
// holds them all too).
function releasesNothing(c, binding, thread, { except = null, queue = true } = {}) {
  const t3 = binding?.t3,
    { records } = checked(c);
  if (!records || !t3?.thread) return false;
  try {
    const tasks = records.read(db =>
      queue && records.queued(db, thread, except) ? null : thread === t3.thread ? [] : records.tasks(db, thread)
    );
    return Boolean(tasks) && (!tasks.length || ownHelper(c, binding, records, thread));
  } catch {
    return false;
  }
}
// t3_thread_organize (0.1.2 and later; environmentId since 0.1.7), by action. T3 resumes a thread a provider's usage limit
// stopped once that limit resets (UsageLimitRecoveryWorker, 'Continue where you left off.') unless the thread is archived,
// settled or snoozed past then, and a restarted server continues a run it cut off on the same terms (RestartContinuation).
// resume: lifts or moves that hold, so it may start work in the thread: unarchive, unsettle, unsnooze, pin (which also
// unsettles and unsnoozes it), and snooze (to an earlier time than the thread's own, which Hurry Up does not read). end:
// archive cancels the thread's queued and preparing runs and stops its provider session, and settle (which T3 allows only in
// a thread with nothing running or queued but its own deliveries) cancels those deliveries; a run of a helper that ends
// wakes the thread that delegated it (Orchestrator handleRunUpdate, finalizeAppOwnedSubagent). list: unpin and mark_unread
// change only how the thread is listed (mark_unread clears a snooze only once it has passed).
const ORGANIZE = {
  unarchive: 'resume',
  unsettle: 'resume',
  unsnooze: 'resume',
  pin: 'resume',
  snooze: 'resume',
  archive: 'end',
  settle: 'end',
  unpin: 'list',
  mark_unread: 'list'
};
const REMOTE = 'Delegation must stay on this T3 server. Remove the remote environmentId.';
const remoteIssue = c => (localEnvironment(c) ? REMOTE : T3_ISSUES.environment);
const outsideWork = issue => ({ work: 'delegate', unjoinable: true, ...(issue ? { issue } : {}) });
/**
 * The work a T3 tool call is: { work, unjoinable? }, or null for a tool that is not T3's. T3's records are read only while a
 * limit is set, and only when they have the tables and columns Hurry Up reads. claim: a PreToolUse of a turn Hurry Up kept
 * under its request (joinIssue).
 */
export function t3Work(c, binding, tool, raw, { claim = false, cwd } = {}) {
  const unwrapped = t3Unwrap(tool, raw);
  if (!unwrapped) return null;
  if (unwrapped.invalid) return outsideWork();
  const { called } = unwrapped,
    args = t3Args(unwrapped.raw),
    t3 = binding?.t3;
  const actions = Object.hasOwn(ACTIONS, called) ? ACTIONS[called] : null,
    action = args?.action;
  if (actions && !(typeof action === 'string' && Object.hasOwn(actions, action))) return outsideWork();
  // A force stop can release the same queued work as an interrupt.
  const name = actions ? actions[action] : called === 't3_thread_force_stop' ? 't3_thread_interrupt' : called;
  // Durable workflows (0.1.16) can start agents outside this request. Signals, withdrawn questions and cancel wake runs or run onEnd.
  if (name === 't3_workflow' && ['start', 'resume', 'signal', 'withdraw', 'cancel'].includes(action)) return outsideWork();
  // Without a modelSelection (or with null) t3_thread_configure only reads a thread's provider, model and modes (4080 and
  // later; 0.1.2 requires one and refuses the call), on this machine or a linked one: task work, as every read is.
  if (name === 't3_thread_configure' && args?.modelSelection === undefined) return { work: 'task' };
  // Work on a linked machine is checked against that machine's records, which Hurry Up cannot read: outside the limit. A
  // closing call there spends nothing here and is closing while no limit is set (as below).
  const remote = elsewhere(c, name, args),
    limit = () => limitedBy(c, binding);
  if (
    name === 'schedule_task' &&
    typeof args?.scheduledTaskId === 'string' &&
    args.scheduledTaskId &&
    args.enabled === false &&
    Object.keys(args).every(k => ['scheduledTaskId', 'enabled'].includes(k))
  )
    return { work: 'close' };
  if (name === 't3_thread_organize') {
    if (
      action === 'snooze' &&
      !remote &&
      args.snoozedUntil == null &&
      Object.keys(args).every(k => ['action', 'snoozedUntil', 'threadId', 'environmentId'].includes(k))
    )
      return { work: 'close' };
    // An action T3 does not list (which it refuses) is read as work outside the limit.
    const kind = typeof action === 'string' && Object.hasOwn(ORGANIZE, action) ? ORGANIZE[action] : null;
    if (!kind) return outsideWork();
    if (kind === 'list') return { work: 'task' };
    // In this thread (no threadId, or its own) a resume continues this request, and an end stops its own work.
    const own = !remote && (args.threadId === undefined || args.threadId === t3?.thread);
    if (kind === 'resume') return own ? { work: 'task' } : outsideWork();
    // Closing on the terms of an interrupt, whatever is queued there (T3 cancels it all, or settles only without it).
    return own || !limit() || (!remote && typeof args.threadId === 'string' && releasesNothing(c, binding, args.threadId, { queue: false }))
      ? { work: 'close' }
      : outsideWork();
  }
  if (remote && !CLOSE.has(name)) return outsideWork(name === 'delegate_task' && limit() ? remoteIssue(c) : null);
  // An interrupt ends the target thread's run: T3 then starts that thread's next queued message, and a helper's end wakes the
  // thread that delegated it (Orchestrator startNextQueuedRun, finalizeDelegatedCompletionDelivery). Under a limit it is closing
  // only where T3's records show neither is work outside the request: nothing is queued there, and it is this thread, this
  // request's own helper, or no thread's helper. Records that cannot be read refuse it, and so does a linked machine's thread.
  // A call naming no thread interrupts nothing (T3 requires one). Cancelling a queued message ends a run too (Orchestrator
  // queued-run.cancel): the next one may start, as one a provider out of quota held up behind it does, and a helper's
  // follow-up wakes its parent. It is closing on the same terms, with nothing else queued there; one that names no thread (or
  // null) cancels in this one.
  if (
    name === 't3_thread_interrupt' &&
    typeof args?.threadId === 'string' &&
    limit() &&
    (remote || !releasesNothing(c, binding, args.threadId))
  )
    return outsideWork();
  if (name === 't3_queue_cancel' && typeof args?.queuedRunId === 'string' && limit()) {
    const thread = args.threadId ?? t3?.thread;
    if (remote || typeof thread !== 'string' || !releasesNothing(c, binding, thread, { except: args.queuedRunId })) return outsideWork();
  }
  // A stopped Claude workflow lets its thread go on: the provider reports it and T3 continues the thread with that report
  // (ProviderContinuationService), and a run held open for it ends. Under a limit that is closing only in this thread or this
  // request's own helper. A call naming no thread stops nothing (T3 requires one).
  if (
    name === 't3_workflow_stop' &&
    typeof args?.threadId === 'string' &&
    limit() &&
    (remote || (args.threadId !== t3?.thread && !ownHelper(c, binding, checked(c).records, args.threadId)))
  )
    return outsideWork();
  if (CLOSE.has(name)) return { work: 'close' };
  const target = args && typeof args === 'object' ? args.target : null;
  if (name === 'delegate_task') {
    if (binding?.parent || !t3?.request || !t3.instance) return outsideWork();
    if (!limit())
      return (!target?.providerInstanceId || target.providerInstanceId === t3.instance) &&
        (!target?.driverKind || target.driverKind === T3_DRIVERS[c.install.host])
        ? { work: 'delegate' }
        : outsideWork();
    const { records } = checked(c);
    if (!records) return outsideWork(checked(c).issue);
    const mismatch = joinIssue(c, binding, records, claim);
    if (mismatch) return outsideWork(mismatch);
    if (args?.isolation === 'worktree') {
      try {
        const result = isolatedTarget(c, binding, target, cwd);
        return result.issue ? outsideWork(result.issue) : { work: 'delegate' };
      } catch {
        return outsideWork(T3_ISSUES.lineage);
      }
    }
    const resolved = targetFor(c, binding, target, cwd, T3_DRIVERS);
    return resolved.issue ? outsideWork(resolved.issue) : { work: 'delegate' };
  }
  // A title T3 regenerates is a model call of its own (ThreadTitleRegenerationService), on the text-generation model: usage no
  // limit counts. Renaming a thread, or linking a pull request, is not.
  if (name === 't3_thread_update' && args?.action === 'regenerate_title') return outsideWork();
  // A forced project delete deletes every thread in it (ProjectService deleteChildThreads), which ends their runs and wakes
  // the threads that delegated any of them. Without force T3 deletes only a project with no threads.
  if (name === 't3_project_delete' && args?.force === true) return outsideWork();
  // A thread moved to another provider instance runs its later work there (a delegate_task that names no target, a follow-up
  // to a helper moved there): outside the limit, unless it is this thread kept on its own instance (another model is fine).
  if (name === 't3_thread_configure') {
    const own = args.threadId === undefined || args.threadId === t3?.thread;
    return own && Boolean(t3?.instance) && args.modelSelection?.instanceId === t3.instance ? { work: 'task' } : outsideWork();
  }
  // More work for this request's own helper (a message, or the answer to its question, which T3 asks the parent for) is
  // delegation.
  if (TO_HELPER.has(name) && t3?.request && typeof args?.threadId === 'string' && limit()) {
    const { records } = checked(c);
    const helper = ownHelper(c, binding, records, args.threadId);
    if (!helper) return outsideWork(T3_ISSUES.different);
    const mismatch = joinIssue(c, binding, records, claim);
    if (mismatch) return outsideWork(mismatch);
    try {
      const resolved = helperTarget(c, binding, helper, cwd);
      return resolved.issue ? outsideWork(resolved.issue) : { work: 'delegate' };
    } catch {
      return outsideWork(T3_ISSUES.unnoted);
    }
  }
  return OUTSIDE.has(name) ? outsideWork() : { work: 'task' };
}
// T3's command line starts a thread or sends one a message from a shell, as the machine's owner with no sign-in (0.1.2,
// cli/thread.ts): `t3 thread start` (t3_thread_launch) and `t3 thread send` (t3_thread_send). An agent's shell can run it: the
// desktop app's launcher is <T3 home>/bin/t3, which T3CODE_CLI_PATH names, and the npm package is t3. That thread runs
// outside any limit, as one T3's tools start does, and so does work a credential for T3's API starts: a session token
// (`t3 auth session issue`) or a pairing token (`t3 auth pairing create`, `t3 pair`; cli/auth.ts, pair.ts). While a limit is set
// such a command is refused, inside T3 or not; listing or revoking credentials is not. So is a coding session t3 starts of
// its own, `t3 triage` (claude or codex in a folder of its own, cli/triage.ts), and a T3 server it starts or restarts
// (`t3 [<folder>]`, start, serve, service install, update or restart, update, __service-launcher): T3 continues the runs a
// shutdown cut off as it starts (RestartContinuation.ts). The command line is read as shell.mjs reads it, also through a
// package runner. A program whose name Hurry Up cannot know (a parameter expansion such as "${T3CODE_CLI_PATH:-t3}", a
// command substitution) may be t3, and so may an interpreter or a shell running one of T3's entry scripts (the launcher, the
// npm package's or the server's dist/bin.mjs): their arguments decide, by a command of t3's only. Redirections are not
// arguments.
const unnamed = word => /^[$`]/.test(word),
  named = word => base(word.replace(/(?<=.)@[^/@]*$/, '')) === 't3';
const t3Script = word =>
  base(word) === 't3' || /(?:^|[\\/])(?:apps[\\/]server|t3)[\\/]dist[\\/]bin\.mjs$/.test(word) || /\bT3_ACP_MCP_ENTRYPOINT\b/.test(word);
const INTERPRETER = /^(?:node|bun|deno|sh|bash|zsh|dash|ksh|fish)$/;
// T3's desktop app starts its server when it is not running, and with it the runs a shutdown cut off; opened while it runs it
// only shows itself, which the command does not tell, so launching it is refused (its executable also when given T3's script:
// without ELECTRON_RUN_AS_NODE it is the app). Its names (scripts/build-desktop-artifact.ts): "T3 Code", "T3 Code (Beta)" or
// "T3 Code (Nightly)" (also its executable on macOS and Windows), the bundle id com.t3tools.t3code, the URL schemes t3code
// and t3code-dev, and on Linux its executable and .desktop entry t3code and its AppImage; a file: URL names its path.
const T3_APP = /^t3 code(?: \([^)]*\))?$/;
const desktopApp = word => {
  const name = base(word.replace(/[\\/]+$/, ''));
  return T3_APP.test(name.replace(/\.app$/, '')) || name.replace(/\.desktop$/, '') === 't3code' || /^t3-code-.*\.appimage$/.test(name);
};
const filePath = word => {
  if (!/^file:/i.test(word)) return word;
  try {
    return decodeURIComponent(new URL(word).pathname);
  } catch {
    return word;
  }
};
const desktopWord = word => {
  const target = filePath(word);
  return (
    desktopApp(target) ||
    /^com\.t3tools\.t3code(?:\.desktop)?$/i.test(target) ||
    /^t3code(?:-dev)?:/i.test(target) ||
    /[\\/]t3 code[^\\/]*\.app(?:[\\/]|$)/i.test(target)
  );
};
// What a launcher opens. macOS open is read as getopt_long reads it (`open -h`): single-letter options cluster, and one that
// takes a value (-a, -b, -s, -u, -i, -o) takes the rest of its word or the next; a long one may be shortened to a prefix
// only it has, and takes =value or the next word; --args ends what is opened, -- ends the options, and -R only reveals it in
// the Finder. gio opens with its open and launch commands only; gtk-launch, xdg-open, start, Start-Process, explorer and
// Invoke-Item open what they are given.
const LAUNCHER = /^(?:open|xdg-open|gio|gtk-launch|start|start-process|explorer|invoke-item)$/;
const OPEN_VALUE = new Set(['a', 'b', 's', 'u', 'i', 'o']),
  OPEN_TARGET = new Set(['a', 'b', 'u']);
const OPEN_LONG = {
  fresh: 'F',
  reveal: 'R',
  'wait-apps': 'W',
  new: 'n',
  hide: 'j',
  background: 'g',
  header: 'h',
  url: 'u',
  stdin: 'i',
  stdout: 'o',
  stderr: 'value',
  env: 'value',
  arch: 'value',
  args: 'args'
};
function launched(launcher, args) {
  if (launcher === 'gio') {
    const at = args.findIndex(arg => !arg.startsWith('-'));
    return ['open', 'launch'].includes(args[at]) ? args.slice(at + 1) : [];
  }
  if (launcher !== 'open') return args;
  const targets = [];
  let reveal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('='),
        typed = arg.slice(2, equals < 0 ? undefined : equals),
        prefixed = Object.keys(OPEN_LONG).filter(long => long.startsWith(typed));
      const option = OPEN_LONG[typed] ?? (prefixed.length === 1 ? OPEN_LONG[prefixed[0]] : undefined);
      if (option === 'args') break;
      if (option === 'R') reveal = true;
      if (option === 'value' || OPEN_VALUE.has(option)) {
        const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
        if (OPEN_TARGET.has(option)) targets.push(value);
      }
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      for (let k = 1; k < arg.length; k++) {
        if (arg[k] === 'R') reveal = true;
        if (OPEN_VALUE.has(arg[k])) {
          const value = k + 1 < arg.length ? arg.slice(k + 1) : args[++i];
          if (OPEN_TARGET.has(arg[k])) targets.push(value);
          break;
        }
      }
      continue;
    }
    targets.push(arg);
  }
  return reveal ? [] : targets.filter(target => typeof target === 'string');
}
function t3Outside(command, depth = 0) {
  const [name, ...args] = command;
  if (desktopApp(name)) return true;
  if (LAUNCHER.test(base(name)) && launched(base(name), args).some(desktopWord)) return true;
  if (named(name) || unnamed(name)) {
    if (outsideArguments(args, named(name))) return true;
    const script = args.findIndex(t3Script);
    if (script >= 0 && outsideArguments(args.slice(script + 1), true)) return true;
    const first = args.findIndex(arg => !arg.startsWith('-'));
    if (unnamed(name) && first > 0 && args[first] === 'acp-mcp-call' && outsideArguments(args.slice(first), false)) return true;
    return false;
  }
  const script = INTERPRETER.test(base(name)) ? args.findIndex(t3Script) : -1;
  if (script >= 0) return outsideArguments(args.slice(script + 1), true);
  return depth < 3 && runnerPrograms(command).some(inner => t3Outside(inner, depth + 1));
}
// The commands that start work outside the limit, read as t3 reads its words (Effect 4.0.5's parser, lexTokens and
// consumeFlagValue; checked against 0.1.2's binary). Before `--`, a word starting with - (not - itself, not a negative number)
// is an option: --name or --name=value, or single letters (t3's are -h and -v, which print, and update's and uninstall's -y).
// A value option takes the next word that is no option; a Boolean one an inline value, or the next word when that is a
// Boolean literal; its negation, --no-<name> (not for an alias), takes neither. An option the command lacks, or a value it
// cannot take, is an error, so nothing runs, as with help, version and completions. The command's words come first, in
// order; every word after `--` is an argument. t3 with no command, or with a first word that is none of its commands (the
// folder it serves), runs its default command, a server: so for t3 itself, never for a program Hurry Up cannot name.
const T3_COMMANDS = new Set([
  'help',
  'acp-mcp-bridge',
  'acp-mcp-call',
  'start',
  'serve',
  'app',
  'pair',
  'auth',
  'environment',
  'browser',
  'project',
  'thread',
  'workflow',
  'up',
  'status',
  'policy',
  'service',
  'update',
  'uninstall',
  'theme',
  'trace',
  'doctor',
  'triage',
  'connect',
  'feedback',
  'install',
  '__service-launcher',
  '__claude-history',
  '__ssh-helper',
  '__service-preflight'
]);
const T3_PATHS = {
  'acp-mcp-call': [[]],
  thread: [['start'], ['send'], ['configure']],
  workflow: [['start'], ['resume'], ['signal'], ['withdraw'], ['cancel']],
  environment: [['unlink']],
  auth: [
    ['session', 'issue'],
    ['pairing', 'create']
  ],
  pair: [[]],
  triage: [[]],
  start: [[]],
  serve: [[]],
  update: [[]],
  service: [['install'], ['update'], ['restart']],
  up: [[]],
  '__service-launcher': [[]],
  doctor: [[]],
  connect: [[]]
};
// t3's options (`t3 <command> --help`): the global ones anywhere, the root command's, and those of a command whose options
// decide (T3_DECIDE). A root option before a command only makes t3 print its usage (Effect's resolveFirstValue reports it as
// unrecognized there), but it is read as one t3 takes, so such a command is refused all the same.
const GLOBAL_OPTIONS = { 'log-level': 'value', wizard: 'boolean', help: 'info', version: 'info', completions: 'info' };
const ROOT_OPTIONS = {
  ...GLOBAL_OPTIONS,
  mode: 'value',
  port: 'value',
  host: 'value',
  'base-dir': 'value',
  'dev-url': 'value',
  'bootstrap-fd': 'value',
  'tailscale-serve-port': 'value',
  'no-browser': 'boolean',
  'auto-bootstrap-project-from-cwd': 'boolean',
  'log-websocket-events': 'boolean',
  'log-ws-events': 'alias',
  'tailscale-serve': 'boolean',
  lan: 'boolean'
};
const COMMAND_OPTIONS = {
  thread: { ...GLOBAL_OPTIONS, 'base-dir': 'value', provider: 'value', model: 'value', option: 'value', json: 'boolean' },
  doctor: { ...GLOBAL_OPTIONS, 'base-dir': 'value', fix: 'boolean', 'dry-run': 'boolean' },
  connect: { ...GLOBAL_OPTIONS, 'base-dir': 'value', headless: 'boolean' }
};
const TRUE = new Set(['true', 'yes', 'on', '1', 'y']),
  BOOLEAN = new Set([...TRUE, 'false', 'no', 'off', '0', 'n']);
// What a command's options and words decide: doctor repairs, pausing and restarting the background service (doctor.ts), unless
// it is a dry run (also with --fix; without --fix it asks in a terminal, which Hurry Up cannot tell); connect itself offers to
// install or repair the service (connect.ts), its subcommands do not.
const CONNECT = new Set(['login', 'link', 'publish', 'status', 'unlink', 'logout']);
const T3_DECIDE = { doctor: ({ options }) => !TRUE.has(options['dry-run']), connect: ({ words }) => !CONNECT.has(words[0]) };
const t3Word = word => !word.startsWith('-') || word === '-' || /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(word);
const t3Info = arg =>
  !t3Word(arg) &&
  (arg.startsWith('--')
    ? ['help', 'version', 'completions'].includes(arg.slice(2).split('=')[0])
    : /[hv]/.test(arg.slice(1).split('=')[0]));
// Option args[i] read with `options`: { at: the index of its last word, name, value }, or null for an error.
function t3Option(args, i, end, options) {
  const arg = args[i];
  if (!arg.startsWith('--')) return null;
  const equals = arg.indexOf('='),
    name = arg.slice(2, equals < 0 ? undefined : equals),
    inline = equals < 0 ? undefined : arg.slice(equals + 1);
  const next = i + 1 < end ? args[i + 1] : undefined,
    kind = options[name];
  if (kind === 'value')
    return inline !== undefined
      ? { at: i, name, value: inline }
      : next !== undefined && t3Word(next)
        ? { at: i + 1, name, value: next }
        : null;
  if (kind === 'boolean' || kind === 'alias')
    return inline !== undefined
      ? BOOLEAN.has(inline)
        ? { at: i, name, value: inline }
        : null
      : BOOLEAN.has(next)
        ? { at: i + 1, name, value: next }
        : { at: i, name, value: 'true' };
  return name.startsWith('no-') && options[name.slice(3)] === 'boolean' && inline === undefined && !BOOLEAN.has(next)
    ? { at: i, name: name.slice(3), value: 'false' }
    : null;
}
// The options (each one's first value: Effect's parseFlag takes the first) and words of args[from...], read with `options`,
// or null for an error.
function t3Read(args, from, end, options) {
  const read = { options: {}, words: [] };
  for (let i = from; i < args.length; i++) {
    if (i === end) continue;
    if (i > end || t3Word(args[i])) {
      read.words.push(args[i]);
      continue;
    }
    const option = t3Option(args, i, end, options);
    if (!option) return null;
    read.options[option.name] ??= option.value;
    i = option.at;
  }
  return read;
}
function outsideArguments(args, named) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  if (args.slice(0, end).some(t3Info)) return false;
  const path = [];
  for (let i = 0; i < args.length; i++) {
    if (i === end) continue;
    if (i < end && !t3Word(args[i])) {
      const option = t3Option(args, i, end, ROOT_OPTIONS);
      if (!option) return false;
      i = option.at;
      continue;
    }
    path.push(args[i]);
    if (path.length === 1 && !T3_COMMANDS.has(args[i])) return named;
    const forms = T3_PATHS[path[0]]?.filter(form => path.slice(1).every((word, k) => form[k] === word)) ?? [];
    if (!forms.length) return false;
    if (!forms.some(form => form.length === path.length - 1)) continue;
    // thread configure without a model selection just reads the configuration.
    if (path[0] === 'thread' && path[1] === 'configure') {
      const rest = t3Read(args, i + 1, end, COMMAND_OPTIONS.thread);
      return rest?.options.provider !== undefined && rest.options.model !== undefined;
    }
    const decide = T3_DECIDE[path[0]],
      rest = decide ? t3Read(args, i + 1, end, COMMAND_OPTIONS[path[0]]) : null;
    return !decide || (rest !== null && decide(rest));
  }
  return named && !path.length;
}
/** The work a tool call is when its command starts work outside any limit through t3 (t3Outside). null otherwise. */
export function t3ShellWork(tool, args) {
  const line = toolCommand(tool, args);
  return line && [...programs(line)].some(command => t3Outside(command)) ? { work: 'delegate', unjoinable: true } : null;
}
