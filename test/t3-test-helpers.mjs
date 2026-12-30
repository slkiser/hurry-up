import test from 'node:test';
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp, RUNTIME_SUBDIRS } from './private-temp.mjs';
import { isolateConfig } from './product-harness.mjs';

// A T3 Code state folder built from the checked build's own table definitions and migration list (fixtures/t3code-schema.json).
const SCHEMA = JSON.parse(readFileSync(new URL('./fixtures/t3code-schema.json', import.meta.url), 'utf8'));
const CURRENT_SCHEMA = JSON.parse(readFileSync(new URL('./fixtures/t3code-schema-0.1.16.json', import.meta.url), 'utf8'));
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const databases = new Map();
const templates = new WeakMap();
let templateDir;
let templateSeq = 0;
function schemaTemplate(schema) {
  let file = templates.get(schema);
  if (file) return file;
  if (!templateDir) {
    templateDir = mkdtempSync(join(tmpdir(), 'hurryup-t3-tmpl-'));
    process.once('exit', () => {
      try {
        rmSync(templateDir, { recursive: true, force: true });
      } catch {
        /* Best effort. */
      }
    });
  }
  file = join(templateDir, `schema-${++templateSeq}.sqlite`);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA synchronous = OFF');
    db.exec('BEGIN');
    for (const sql of schema.ddl) db.exec(sql);
    for (const [id, name] of schema.migrations)
      db.prepare('INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)').run(id, name);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  templates.set(schema, file);
  return file;
}
function temp(t) {
  const dir = privateTemp('hurryup-t3 ', RUNTIME_SUBDIRS);
  isolateConfig(t, dir);
  // Test cleanup hooks run in registration order. Windows cannot unlink a database while its fixture still has it open.
  t.after(() => {
    const db = databases.get(dir);
    databases.delete(dir);
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return dir;
}
function t3(dir, { schema = SCHEMA, migrations = schema.migrations, renamed = [] } = {}) {
  const stateDir = join(dir, 't3', 'userdata');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'statev2.sqlite');
  let db;
  if (migrations === schema.migrations && renamed.length === 0) {
    copyFileSync(schemaTemplate(schema), dbPath);
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA synchronous = OFF');
  } else {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA synchronous = OFF');
    db.exec('BEGIN');
    for (const sql of schema.ddl) db.exec(sql);
    for (const [id, name] of migrations) db.prepare('INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)').run(id, name);
    for (const [table, column, to] of renamed) db.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO ${to}`);
    db.exec('COMMIT');
  }
  databases.set(dir, db);
  const at = '2026-10-10T10:00:00.000Z',
    P = 'orchestration_v2_projection_';
  // An attempt of run `run` and its root node: T3 starts each attempt of a run (a steering restart is another) under a root
  // node of its own, on the provider instance of the provider thread it runs in.
  const attempt = (run, thread, ordinal, providerThread, reason) => {
    const root = ordinal === 1 ? `root-${run}` : `root-${run}-${ordinal}`;
    db.prepare(
      `INSERT INTO ${P}nodes (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, provider_thread_id, payload_json) VALUES (?, ?, ?, NULL, ?, 'root_turn', 'running', ?, '{}')`
    ).run(root, thread, run, root, providerThread);
    db.prepare(
      `INSERT INTO ${P}run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json, provider_instance_id) VALUES (?, ?, ?, ?, ?, 'p', ?, 'running', ?, (SELECT provider_instance_id FROM ${P}provider_threads WHERE provider_thread_id = ?))`
    ).run(`attempt-${run}-${ordinal}`, thread, run, ordinal, root, providerThread, JSON.stringify({ reason }), providerThread);
  };
  const latest = run =>
    db.prepare(`SELECT root_node_id AS root FROM ${P}run_attempts WHERE run_id = ? ORDER BY attempt_ordinal DESC LIMIT 1`).get(run)?.root ??
    'n';
  return {
    stateDir,
    db,
    thread: (thread, payload, project = 'project') =>
      db
        .prepare(
          `INSERT INTO ${P}threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (?, ?, '', 'p', 'default', 'default', ?, ?, ?)`
        )
        .run(thread, project, at, at, JSON.stringify(payload)),
    providerThread: ({ id, thread, native, driver = 'claudeAgent', instance = driver }) =>
      db
        .prepare(
          `INSERT INTO ${P}provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`
        )
        .run(
          id,
          thread,
          driver,
          at,
          JSON.stringify({ id, nativeThreadRef: { driver, nativeId: native, strength: 'strong' } }),
          driver,
          instance
        ),
    // delegatedTaskId: the follow-up task a run of a helper's thread answers.
    run: ({ id, thread, ordinal, providerThread, status = 'running', message, delegatedTaskId, metadata }) => {
      db.prepare(
        `INSERT INTO ${P}runs (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json) VALUES (?, ?, ?, 'p', ?, ?, ?, ?)`
      ).run(
        id,
        thread,
        ordinal,
        providerThread,
        status,
        at,
        JSON.stringify({
          ...metadata,
          id,
          threadId: thread,
          ordinal,
          userMessageId: message,
          status,
          ...(delegatedTaskId ? { delegatedTaskId } : {})
        })
      );
      attempt(id, thread, 1, providerThread, 'initial');
    },
    // T3's steering restart (Orchestrator.ts): the user's steer moves running run `run` to another provider thread, in a new
    // attempt the steer starts.
    restart: ({ run, providerThread, message }) => {
      const { thread, n } = db
        .prepare(`SELECT thread_id AS thread, MAX(attempt_ordinal) AS n FROM ${P}run_attempts WHERE run_id = ?`)
        .get(run);
      attempt(run, thread, n + 1, providerThread, 'steering_restart');
      db.prepare(
        `UPDATE ${P}runs SET provider_thread_id = ?, payload_json = json_set(payload_json, '$.userMessageId', ?) WHERE run_id = ?`
      ).run(providerThread, message, run);
    },
    message: ({ id, thread, run, text, createdBy = 'user', creationSource = 'web', ...extra }) =>
      db
        .prepare(
          `INSERT INTO ${P}messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES (?, ?, ?, 'user', 0, ?, ?, ?)`
        )
        .run(
          id,
          thread,
          run,
          at,
          at,
          JSON.stringify({ createdBy, creationSource, ...extra, id, threadId: thread, runId: run, role: 'user', text, attachments: [] })
        ),
    finish: run => db.prepare(`UPDATE ${P}runs SET status = 'completed' WHERE run_id = ?`).run(run),
    // A delegate_task record, under the root node of the run's attempt that called it (by default its latest); a follow-up
    // task is another record of the same child, under the parent's run of the time, made by whoever sent the message.
    subagent: ({ id, parent, run, child, instance = 'claudeAgent', origin = 'app_owned', node = latest(run), createdBy = 'agent' }) =>
      db
        .prepare(
          `INSERT INTO ${P}subagents (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json, driver, provider_instance_id) VALUES (?, ?, ?, ?, 'p', ?, ?, 'running', ?, ?, 'claudeAgent', ?)`
        )
        .run(id, parent, run, node, child, origin, at, JSON.stringify({ id, createdBy }), instance)
  };
}
// One T3 thread with a running run started by `text`.
function turn(
  store,
  {
    thread = 'thread-a',
    native = 'session-a',
    run = 'run-1',
    ordinal = 1,
    text,
    driver,
    instance,
    id = `m-${run}`,
    delegatedTaskId,
    metadata,
    ...message
  }
) {
  if (!store.db.prepare('SELECT 1 FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ?').get(`pt-${thread}`))
    store.providerThread({ id: `pt-${thread}`, thread, native, driver, instance });
  store.run({ id: run, thread, ordinal, providerThread: `pt-${thread}`, message: id, delegatedTaskId, metadata });
  store.message({ id, thread, run, text, ...message });
}
// T3's desktop app: an Electron archive whose package.json names the build, and the server command line that runs from it.
const BUILD = JSON.parse(readFileSync(new URL('../integrations/contracts/t3code.json', import.meta.url), 'utf8')).builds.at(-1);
function archive(asar, pkg = { name: 't3code', version: BUILD }) {
  const data = Buffer.from(JSON.stringify(pkg)),
    index = Buffer.from(JSON.stringify({ files: { 'package.json': { size: data.length, offset: '0' } } }));
  const padded = Math.ceil(index.length / 4) * 4,
    head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + padded, 4);
  head.writeUInt32LE(4 + padded, 8);
  head.writeUInt32LE(index.length, 12);
  mkdirSync(dirname(asar), { recursive: true });
  writeFileSync(asar, Buffer.concat([head, index, Buffer.alloc(padded - index.length), data]));
  return asar;
}
// The simulated macOS command line needs slash-rooted paths. Windows resolves those on the current drive,
// which can differ from the temporary drive on CI runners.
if (process.platform === 'win32') {
  const cwd = process.cwd();
  test.before(() => process.chdir(tmpdir()));
  test.after(() => process.chdir(cwd));
}
const archivePath = path => path.replace(/^[a-z]:/i, '').replaceAll('\\', '/');
const server = asar =>
  `/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta) ${archivePath(asar)}/apps/server/dist/bin.mjs --bootstrap-fd 3`;
const app = (dir, pkg) => server(archive(join(dir, 'T3 Code (Beta).app', 'Contents', 'Resources', 'app.asar'), pkg));
const configFor = (dir, host) => ({
  version: 1,
  installationId: 'v',
  host,
  hostVersion: contract(host).versions.at(-1),
  payloadHash: 'b',
  directory: dir,
  runtimeDirectory: join(dir, 'runtime'),
  activation: 'both',
  config: {},
  capabilities: contract(host).capabilities
});
const clockOptions = {
  now: () => ({ wall: 1000, mono: 1000, boot: 'boot' }),
  fetcher: async () => {
    throw new Error('no network');
  }
};
function controller(dir, store, host = 'claude', args = 'claude --output-format stream-json', serverArgs = app(dir)) {
  const c = new Controller(configFor(dir, host), clockOptions);
  c.t3Found = { pid: 4242, stateDir: store.stateDir, args, serverArgs };
  return c;
}
const prompt = (c, session, id, text) => hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: id, prompt: text });
let calls = 0;
const nextCall = () => ++calls;
const tool = (c, session, id, name, input = {}) =>
  hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: session,
    prompt_id: id,
    cwd: '/t3-project',
    tool_name: name,
    tool_use_id: `call-${nextCall()}`,
    tool_input: input
  });
const stop = (c, session, id) => hook(c, { hook_event_name: 'Stop', session_id: session, prompt_id: id });
const limited = (c, session) => {
  const b = c.lookup(session);
  return b ? c.runtime.receipt(b.root).state : null;
};

// Another process holds a T3 database for `ms` (in WAL mode T3 does this only briefly, while it recovers or restarts its log);
// { released } settles when it lets go.
async function hold(t, path, ms) {
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `const d = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(process.argv[1]); d.exec('BEGIN EXCLUSIVE'); console.log('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); d.exec('COMMIT');`,
      path
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const exited = new Promise(resolve => holder.once('exit', resolve));
  t.after(() => {
    holder.kill();
    return exited;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the database was not held')), 10000);
    holder.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    holder.once('error', reject);
    holder.once('exit', () => reject(new Error('the holder exited')));
  });
  return { released: exited };
}

// Write a complete fixture history before another connection tries to read it.
function transaction(store, write) {
  store.db.exec('BEGIN');
  try {
    write();
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

// The hook calls t3Turn with its default wait (a 100 ms timeout). Drive just that timer
// on the same monotonic clock as direct reads, without replacing any SQLite operation.
function pollingClock(t, onWait = () => {}) {
  let elapsed = 0;
  const wait = ms => {
    elapsed += ms;
    onWait(elapsed);
  };
  const start = Math.floor(performance.now());
  t.mock.method(performance, 'now', () => start + elapsed);
  const schedule = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (resolve, ms, ...args) => {
    if (ms !== 100) return schedule(resolve, ms, ...args);
    wait(ms);
    queueMicrotask(resolve);
  });
  return { wait, elapsed: () => elapsed };
}

export {
  temp,
  t3,
  turn,
  archive,
  archivePath,
  server,
  app,
  configFor,
  clockOptions,
  controller,
  prompt,
  tool,
  stop,
  limited,
  SCHEMA,
  CURRENT_SCHEMA,
  BUILD,
  nextCall,
  hold,
  transaction,
  pollingClock
};
