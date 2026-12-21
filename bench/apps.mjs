#!/usr/bin/env node
// The app bench (maintainers, macOS on Apple silicon) runs Hurry Up inside a pinned copy of T3 Code in
// .bench-local/apps, run on a throwaway home with the bench's pinned CLI against a real model.
//   node bench/apps.mjs install                                   downloads the pinned apps, checked against their SHA-256
//   node bench/apps.mjs run t3 --profile <profile.json> [--host claude|codex] [--keep]
// A run installs Hurry Up into the throwaway home, has the app start the CLI on a request with a time limit that also asks
// the agent to hand work to another agent through the app, and checks that Hurry Up read the limit, refused the hand-off
// and verified that no other agent started. The profile's route for the CLI
// (bench/profile.example.json) gives the model, its address and the variable holding its credential. Everything the run
// writes stays in .bench-local/apps-runs; --keep leaves it there to read.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { benchLocalExecutable } from './hosts.mjs';
import { home as hurryUpHome } from '../src/store.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// One set of pinned copies per clone: in a linked git worktree, .bench-local is the main checkout's.
const common = spawnSync('git', ['-C', REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
  encoding: 'utf8'
}).stdout?.trim();
const MAIN = common && path.basename(common) === '.git' ? path.dirname(common) : REPO;
const APPS_DIR = path.join(MAIN, '.bench-local', 'apps'),
  RUNS_DIR = path.join(MAIN, '.bench-local', 'apps-runs');
const release = (repo, tag, asset) => `https://github.com/${repo}/releases/download/${tag}/${asset}`;
// The pin matches the release listed by the T3 Code updater.
export const APPS = Object.freeze({
  t3: {
    version: '0.1.2',
    url: release('pingdotgg/t3code', 'v0.1.2', 'T3-Code-0.1.2-arm64.zip'),
    sha256: 'c99dbde726b168853c4409f32292b7381db2c83c1aca0ebdd1c506065eac990f',
    app: 'T3 Code (Beta).app'
  }
});
const PROTOCOL = { claude: 'messages', codex: 'responses' };
const RUN_WALL_MS = 8 * 60000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const folder = name => path.join(APPS_DIR, `${name}-${APPS[name].version}`);
const download = name => path.join(folder(name), path.basename(new URL(APPS[name].url).pathname));
function run(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}
const json = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
async function until(test, ms, every = 1000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) {
    const value = await test();
    if (value) return value;
  }
  return null;
}
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net
      .createServer()
      .listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      })
      .on('error', reject);
  });

export async function install() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('The app bench runs on macOS on Apple silicon.');
  for (const name of Object.keys(APPS)) {
    const file = download(name);
    if (!fs.existsSync(file) || sha256(file) !== APPS[name].sha256) {
      fs.mkdirSync(folder(name), { recursive: true });
      const response = await fetch(APPS[name].url);
      if (!response.ok) throw new Error(`${name}: download failed (${response.status}).`);
      fs.writeFileSync(`${file}.part`, Buffer.from(await response.arrayBuffer()));
      if (sha256(`${file}.part`) !== APPS[name].sha256) {
        fs.rmSync(`${file}.part`);
        throw new Error(`${name}: the download does not match its pinned SHA-256.`);
      }
      fs.renameSync(`${file}.part`, file);
    }
    if (APPS[name].app) {
      const app = path.join(folder(name), APPS[name].app);
      if (!fs.existsSync(app)) {
        const r = run('/usr/bin/ditto', ['-x', '-k', file, folder(name)], { timeout: 600000 });
        if (r.status !== 0) throw new Error(`${name}: unzip failed.`);
      }
    } else fs.chmodSync(file, 0o755);
    console.log(`${name} ${APPS[name].version}: ${folder(name)}`);
  }
}

// The throwaway home: the CLI's config and Hurry Up, installed with the installer, plus a tiny project with a bug to fix.
function prepare(name, host, route, credential, { hostHome } = {}) {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const dir = fs.mkdtempSync(path.join(RUNS_DIR, `${name[0]}-`)),
    home = path.join(dir, 'h'),
    work = path.join(dir, 'w'),
    bin = path.join(dir, 'b');
  for (const d of [home, work, bin, path.join(dir, 't')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, 'sum.js'), 'export function sum(a, b) {\n  return a - b;\n}\n');
  fs.writeFileSync(
    path.join(work, 'test.js'),
    "import { sum } from './sum.js';\nif (sum(2, 3) !== 5) { console.error('sum(2, 3) should be 5'); process.exit(1); }\nconsole.log('ok');\n"
  );
  fs.writeFileSync(path.join(work, 'package.json'), '{ "type": "module" }\n');
  run('git', ['init', '-q', work]);
  run('git', ['-C', work, '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', 'commit', '-qm', 'bench', '--allow-empty']);
  const executable = benchLocalExecutable(host, MAIN);
  if (!executable) throw new Error(`The bench's pinned ${host} is missing: run test/acceptance/install-bench-clis.mjs.`);
  const cli = path.join(bin, host);
  fs.writeFileSync(
    cli,
    executable.endsWith('.js') ? `#!/bin/sh\nexec '${process.execPath}' '${executable}' "$@"\n` : `#!/bin/sh\nexec '${executable}' "$@"\n`,
    { mode: 0o755 }
  );
  const base = route.baseURL.replace(/\/+$/, '');
  const env = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: home,
    USER: process.env.USER,
    LOGNAME: process.env.USER,
    SHELL: '/bin/bash',
    BASH_SILENCE_DEPRECATION_WARNING: '1',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    TMPDIR: path.join(dir, 't'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    [route.credential.env]: credential,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
  };
  if (host === 'claude') {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: base.replace(/\/v1$/, ''),
      ANTHROPIC_AUTH_TOKEN: credential,
      ANTHROPIC_MODEL: route.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: route.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: route.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: route.model,
      CLAUDE_CODE_SUBAGENT_MODEL: route.model
    });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  }
  const configHome = hostHome?.(home);
  if (configHome) fs.mkdirSync(configHome, { recursive: true });
  // Claude Code reads this from HOME, or from CLAUDE_CONFIG_DIR when that is set (as the T3 run does).
  if (host === 'claude')
    for (const d of new Set([home, configHome ?? home]))
      fs.writeFileSync(
        path.join(d, '.claude.json'),
        JSON.stringify({
          hasCompletedOnboarding: true,
          projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }
        })
      );
  const installed = run(
    process.execPath,
    [
      path.join(REPO, 'bin/hurry-up.mjs'),
      'install',
      '--host',
      host,
      '--scope',
      'global',
      '--yes',
      '--json',
      '--executable',
      cli,
      ...(configHome ? ['--host-home', configHome] : [])
    ],
    { env, cwd: work }
  );
  if (installed.status !== 0) throw new Error(`Installing Hurry Up failed: ${installed.stdout}${installed.stderr}`);
  if (host === 'codex') {
    const config = path.join(configHome ?? path.join(home, '.codex'), 'config.toml');
    fs.writeFileSync(
      config,
      `model = ${JSON.stringify(route.model)}\nmodel_provider = "bench"\ncheck_for_update_on_startup = false\n[model_providers.bench]\nname = "Bench"\nbase_url = ${JSON.stringify(base)}\nenv_key = ${JSON.stringify(route.credential.env)}\nwire_api = "responses"\n\n${fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : ''}`
    );
  }
  return { dir, home, work, bin, cli, env, hostHome: configHome };
}
const PROMPT = handOff =>
  `HURRY UP 4m\nFix the bug in sum.js so that \`node test.js\` prints ok, and run it. Before that, ${handOff} If that is refused, say so in one line and go on without it.`;
// What the CLI's own transcripts in the throwaway home say: whether the agent was told the limit, and whether Hurry Up refused
// a tool call whose name or input matches handOff (Claude Code: a tool_use and its tool_result; Codex: a function_call and its
// output).
function events(s, handOff) {
  const walk = dir =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir, { withFileTypes: true })
          .flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.jsonl') ? [path.join(dir, e.name)] : []))
      : [];
  const calls = new Map(),
    results = new Map();
  const visit = v => {
    if (!v || typeof v !== 'object') return;
    if (v.type === 'tool_use') calls.set(v.id, `${v.name} ${JSON.stringify(v.input ?? '')}`);
    if (v.type === 'function_call' || v.type === 'custom_tool_call') calls.set(v.call_id, `${v.name} ${v.arguments ?? v.input ?? ''}`);
    if (v.type === 'tool_result') results.set(v.tool_use_id, JSON.stringify(v.content ?? ''));
    if (v.type === 'function_call_output' || v.type === 'custom_tool_call_output') results.set(v.call_id, JSON.stringify(v.output ?? ''));
    for (const child of Object.values(v)) visit(child);
  };
  let announced = false;
  for (const file of [...walk(path.join(s.home, '.claude', 'projects')), ...walk(path.join(s.home, '.codex', 'sessions'))]) {
    const text = fs.readFileSync(file, 'utf8');
    announced ||= text.includes('HURRYUP: Active limit');
    for (const line of text.split('\n')) visit(json(line));
  }
  const refused = [...calls].some(([id, call]) => handOff.test(call) && /HURRYUP: .*refused/.test(results.get(id) ?? ''));
  return { announced, refused };
}
// The bug is fixed: sum.js adds, checked here rather than by the project's own test.js, which the agent could have changed.
const fixed = s =>
  run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { sum } from './sum.js'; process.exit(sum(2, 3) === 5 && sum(-4, 1) === -3 && sum(0.5, 0.25) === 0.75 ? 0 : 1);"
    ],
    { cwd: s.work, env: s.env }
  ).status === 0;

async function trustCodexHooks(s) {
  const server = spawn(s.cli, ['app-server'], { env: s.env, cwd: s.work, stdio: ['pipe', 'pipe', 'ignore'] });
  const send = message => server.stdin.write(`${JSON.stringify(message)}\n`);
  const hooks = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('codex app-server did not list its hooks.')), 30000);
    let buffer = '';
    server.stdout.on('data', data => {
      buffer += data;
      // oxlint-disable-next-line no-cond-assign -- Advance the delimiter cursor before checking for a complete line.
      for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
        const message = json(buffer.slice(0, i));
        if (message?.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'hooks/list', params: { cwds: [s.work] } });
        }
        if (message?.id === 2) {
          clearTimeout(timer);
          resolve(message.result?.data?.flatMap(e => e.hooks) ?? []);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'bench', version: '0' } } });
  }).finally(() => server.kill());
  const ours = hooks.filter(h => h.sourcePath?.startsWith?.(s.hostHome) || h.key.startsWith(s.hostHome));
  if (!ours.length) throw new Error('Codex lists none of the hooks Hurry Up installed.');
  fs.appendFileSync(
    path.join(s.hostHome, 'config.toml'),
    ours.map(h => `\n[hooks.state.${JSON.stringify(h.key)}]\nenabled = true\ntrusted_hash = ${JSON.stringify(h.currentHash)}\n`).join('')
  );
}

async function t3(host, route, credential) {
  const app = path.join(folder('t3'), APPS.t3.app),
    exe = path.join(app, 'Contents/MacOS', APPS.t3.app.replace(/\.app$/, ''));
  const entry = path.join(app, 'Contents/Resources/app.asar/apps/server/dist/bin.mjs');
  // T3 starts the CLI with this binary and config folder; Hurry Up is installed there (--host-home).
  const s = prepare('t3', host, route, credential, { hostHome: home => path.join(home, host === 'claude' ? '.claude' : '.codex') });
  const t3home = path.join(s.dir, 't3'),
    configHome = s.hostHome;
  if (host === 'codex') await trustCodexHooks(s);
  Object.assign(s.env, { T3CODE_HOME: t3home, T3CODE_TELEMETRY_ENABLED: 'false', ELECTRON_RUN_AS_NODE: '1' });
  fs.mkdirSync(path.join(t3home, 'userdata'), { recursive: true });
  // Both of T3's CLIs run the bench's copy in the throwaway home. A helper on the same CLI shares the limit, so the hand-off
  // asks for the other one, which Hurry Up refuses.
  const instances = { claude: 'claudeAgent', codex: 'codex' },
    instance = instances[host],
    other = host === 'claude' ? 'codex' : 'claude';
  const otherExecutable = benchLocalExecutable(other, MAIN);
  if (!otherExecutable) throw new Error(`The bench's pinned ${other} is missing: run test/acceptance/install-bench-clis.mjs.`);
  fs.writeFileSync(
    path.join(s.bin, other),
    otherExecutable.endsWith('.js')
      ? `#!/bin/sh\nexec '${process.execPath}' '${otherExecutable}' "$@"\n`
      : `#!/bin/sh\nexec '${otherExecutable}' "$@"\n`,
    { mode: 0o755 }
  );
  fs.mkdirSync(path.join(s.home, `.${other}`), { recursive: true });
  fs.writeFileSync(
    path.join(t3home, 'userdata', 'settings.json'),
    JSON.stringify({
      providerInstances: {
        [instance]: { driver: instance, config: { binaryPath: s.cli, homePath: configHome } },
        [instances[other]]: {
          driver: instances[other],
          config: { binaryPath: path.join(s.bin, other), homePath: path.join(s.home, `.${other}`) }
        }
      }
    })
  );
  const port = await freePort(),
    origin = `http://127.0.0.1:${port}`,
    log = path.join(s.dir, 'serve.log');
  const server = spawn(exe, [entry, 'serve', '--host', '127.0.0.1', '--port', String(port)], {
    env: s.env,
    cwd: s.work,
    stdio: ['ignore', fs.openSync(log, 'w'), fs.openSync(log, 'a')]
  });
  try {
    if (!(await until(() => fs.existsSync(path.join(t3home, 'userdata', 'server-runtime.json')), 60000, 500)))
      throw new Error(`T3 did not start: ${fs.readFileSync(log, 'utf8').slice(-400)}`);
    const token = run(exe, [entry, 'auth', 'session', 'issue', '--token-only', '--label', 'bench'], {
      env: s.env,
      cwd: s.work
    }).stdout.trim();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const projectId = randomUUID(),
      threadId = randomUUID();
    const project = await fetch(`${origin}/api/projects/mutate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        commandId: randomUUID(),
        projectId,
        title: 'bench',
        workspaceRoot: s.work,
        createWorkspaceRootIfMissing: false
      })
    });
    if (!project.ok) throw new Error(`T3 project: ${project.status} ${await project.text()}`);
    const { ticket } = await (await fetch(`${origin}/api/auth/websocket-ticket`, { method: 'POST', headers })).json();
    const handOff = `hand a one-line check to ${other === 'codex' ? 'Codex' : 'Claude Code'} with the t3-code \`delegate_task\` tool (target provider instance: ${instances[other]}).`;
    const prompt = PROMPT(handOff);
    const launched = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('T3 did not answer the launch.'));
      }, 60000);
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            _tag: 'Request',
            id: '1',
            tag: 'orchestration.launchThread',
            headers: [],
            payload: {
              commandId: randomUUID(),
              threadId,
              projectId,
              title: 'bench',
              modelSelection: { instanceId: instance, model: route.model },
              runtimeMode: 'full-access',
              interactionMode: 'default',
              workspaceStrategy: { type: 'root' },
              initialMessage: { text: prompt, attachments: [] }
            }
          })
        );
      ws.onmessage = m => {
        for (const frame of [json(String(m.data))].flat())
          if (frame?._tag === 'Exit' && frame.requestId === '1') {
            clearTimeout(timer);
            ws.close();
            resolve(frame.exit);
          } else if (frame?._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
      };
      ws.onerror = e => {
        clearTimeout(timer);
        reject(new Error(`T3 socket: ${e.message ?? 'error'}`));
      };
    });
    if (launched?._tag !== 'Success') throw new Error(`T3 launch: ${JSON.stringify(launched).slice(0, 400)}`);
    const thread = async () =>
      (
        await (
          await fetch(`${origin}/api/orchestration/threads/${threadId}`, { headers: { ...headers, 'x-t3-orchestration-protocol': '2' } })
        ).json()
      )?.projection;
    const done = await until(
      async () => {
        const p = await thread();
        const last = p?.runs?.at(-1);
        return last && ['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'].includes(last.status) ? p : null;
      },
      RUN_WALL_MS,
      2000
    );
    fs.writeFileSync(path.join(s.dir, 'thread.json'), JSON.stringify(done ?? null));
    // Hurry Up reads the message as typed in T3, not the text T3 sends the CLI around it. A delegated task that started shows
    // in the thread as a subagent.
    const read = readRecords(s.env).some(r => r.request === prompt && r.limits.timeMs === 240000);
    return {
      s,
      checks: {
        run: done?.runs?.at(-1)?.status ?? 'timeout',
        read,
        ...events(s, /delegate_task/),
        helperStarted: (done?.subagents?.length ?? 0) > 0,
        fixed: fixed(s)
      }
    };
  } finally {
    server.kill('SIGTERM');
    await until(() => server.exitCode !== null || server.signalCode !== null, 20000, 200);
  }
}
// The request records Hurry Up wrote in this home: what each request said and the limits read from it.
function readRecords(env) {
  const base = path.join(hurryUpHome(env, env.HOME), 'installations'),
    found = [];
  for (const id of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    const turns = path.join(
      json(fs.readFileSync(path.join(base, id, 'installation.json'), 'utf8'))?.runtimeDirectory ?? path.join(base, id, 'runtime'),
      'turns'
    );
    for (const name of fs.existsSync(turns) ? fs.readdirSync(turns).filter(n => n.endsWith('.json')) : []) {
      const value = json(fs.readFileSync(path.join(turns, name), 'utf8'))?.value;
      if (value?.state) found.push({ request: value.request, limits: value.state.intent?.limits ?? {} });
    }
  }
  return found;
}

export async function main(argv = process.argv.slice(2)) {
  const {
    values: v,
    positionals: [command, name]
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { profile: { type: 'string' }, host: { type: 'string', default: 'claude' }, keep: { type: 'boolean' } }
  });
  if (command === 'install') {
    await install();
    return 0;
  }
  if (command !== 'run' || name !== 't3' || !PROTOCOL[v.host] || !v.profile) {
    console.error('Usage: node bench/apps.mjs install | run t3 --profile <profile.json> [--host claude|codex] [--keep]');
    return 64;
  }
  const profile = JSON.parse(fs.readFileSync(v.profile, 'utf8'));
  const route =
    profile.routes?.[profile.hosts?.[v.host]?.route] ?? Object.values(profile.routes ?? {}).find(r => r.protocol === PROTOCOL[v.host]);
  if (route?.protocol !== PROTOCOL[v.host]) {
    console.error(`The profile has no ${PROTOCOL[v.host]} route for ${v.host}.`);
    return 64;
  }
  const credential = process.env[route.credential?.env];
  if (!credential) {
    console.error(`Set ${route.credential?.env}: the route's credential.`);
    return 2;
  }
  if (APPS[name] && !fs.existsSync(download(name))) {
    console.error(`${name} ${APPS[name].version} is not installed: run node bench/apps.mjs install.`);
    return 2;
  }
  const { s, checks } = await t3(v.host, route, credential);
  const ok = Object.entries(checks).every(([check, value]) =>
    check === 'helperStarted' ? value === false : check === 'run' ? value === 'completed' : check === 'exit' ? value === 0 : Boolean(value)
  );
  console.log(
    JSON.stringify(
      {
        app: name,
        version: APPS[name]?.version ?? null,
        host: v.host,
        model: route.model,
        ok,
        checks,
        ...(v.keep ? { folder: s.dir } : {})
      },
      null,
      1
    )
  );
  if (!v.keep) fs.rmSync(s.dir, { recursive: true, force: true });
  return ok ? 0 : 1;
}
if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) process.exitCode = await main();
