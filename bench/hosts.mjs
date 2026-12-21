import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { check, directory, hash, fingerprint, readJSON, writeJSON } from './util.mjs';
import { command, requireCommand, offlineCommand } from './process.mjs';
import { environment, packageManagerEnv } from './workspace.mjs';
import { HOSTS, topologiesFor, executableIdentity } from './profile.mjs';

export const DRIVERS = Object.freeze({
  codex: { command: 'codex', protocols: ['responses'], versionArgs: ['--version'], helpArgs: ['exec', '--help'], hostHome: 'CODEX_HOME' },
  claude: { command: 'claude', protocols: ['messages'], versionArgs: ['--version'], helpArgs: ['--help'], hostHome: 'CLAUDE_CONFIG_DIR' },
  opencode: {
    command: 'opencode',
    protocols: ['chat-completions', 'responses', 'messages'],
    versionArgs: ['--version'],
    helpArgs: ['run', '--help'],
    hostHome: 'OPENCODE_CONFIG_DIR'
  },
  pi: {
    command: 'pi',
    protocols: ['chat-completions', 'responses', 'messages'],
    versionArgs: ['--version'],
    helpArgs: ['--help'],
    hostHome: 'PI_CODING_AGENT_DIR'
  },
  grok: {
    command: 'grok',
    protocols: ['chat-completions', 'responses', 'messages'],
    versionArgs: ['--version'],
    helpArgs: ['--help'],
    hostHome: 'GROK_HOME'
  }
});
export const hostProtocols = host => DRIVERS[host].protocols;
export function locate(name, env = process.env) {
  for (const folder of (env.PATH ?? '').split(path.delimiter))
    for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']) {
      const candidate = path.join(folder, name + suffix);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return path.resolve(candidate);
      } catch {}
    }
  return null;
}
// Every bench CLI is a pinned copy in the checkout's git-ignored .bench-local/, where test/acceptance/install-bench-clis.mjs
// puts it (these are its paths), never a global install found on PATH. Without a configured executable, inspection uses this
// copy or reports the CLI missing; a plan with live traffic is blocked for a CLI outside .bench-local.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  PLATFORM = `${process.platform}-${process.arch}`;
export const BENCH_LOCAL_CLIS = Object.freeze({
  codex: 'codex/node_modules/@openai/codex/bin/codex.js',
  claude: `claude/node_modules/@anthropic-ai/claude-code-${PLATFORM}/claude`,
  opencode: `opencode/node_modules/opencode-${PLATFORM.replace('win32', 'windows')}/bin/opencode`,
  pi: 'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  grok: 'grok/grok-1.0.70'
});
// HURRYUP_BENCH_CLI_DIR names another folder of these copies (tests use an empty one); live traffic still needs .bench-local.
export function benchLocalExecutable(host, repo = REPO, env = process.env) {
  const file = path.join(env.HURRYUP_BENCH_CLI_DIR || path.join(repo, '.bench-local', 'cli'), ...BENCH_LOCAL_CLIS[host].split('/'));
  return fs.existsSync(file) ? file : null;
}
export function insideBenchLocal(file, repo = REPO) {
  try {
    const r = path.relative(fs.realpathSync(path.join(repo, '.bench-local')), fs.realpathSync(file));
    return Boolean(r) && !r.startsWith('..') && !path.isAbsolute(r);
  } catch {
    return false;
  }
}
export async function inspectHost(host, configured) {
  const driver = DRIVERS[host];
  check(driver, 'HOST', 'Unknown host.', 64);
  const executable = configured?.executable ?? benchLocalExecutable(host);
  if (!executable)
    return {
      host,
      status: 'missing-executable',
      version: null,
      level: 'installed-cli',
      expected: path.join('.bench-local', 'cli', ...BENCH_LOCAL_CLIS[host].split('/'))
    };
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up-inspect-'));
  try {
    const env = environment(root);
    const identity = executableIdentity(executable);
    const inspect = (args, maxBytes) => {
      const c = offlineCommand(executable, args);
      return command(c.executable, c.args, { cwd: root, env, wallMs: 20000, maxBytes });
    };
    const v = await inspect(driver.versionArgs, 100000);
    const match = v.stdout.match(/(?:^|[^\d])(\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?)/i);
    const version = match?.[1] ?? null;
    const help = await inspect(driver.helpArgs, 200000);
    const status =
      v.code !== 0 || help.code !== 0 || !version
        ? 'inspection-failed'
        : configured?.expectedVersion && configured.expectedVersion !== version
          ? 'version-mismatch'
          : 'available';
    return {
      host,
      status,
      version,
      executable: identity,
      helpHash: hash([help.stdout, help.stderr]),
      versionHash: hash(v.stdout.split('\n')[0]),
      protocols: hostProtocols(host),
      features: {
        hookTrustAutomation: /--dangerously-bypass-hook-trust\b/.test(help.stdout + help.stderr),
        nativeAdmission:
          host !== 'pi' &&
          ({
            codex: /Usage: codex exec/i,
            claude: /Usage: claude/i,
            opencode: /opencode run/i,
            grok: /Usage: grok /i
          }[host]?.test(help.stdout + help.stderr) ??
            false)
      },
      level: 'installed-cli',
      inference: false
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
export const baseInventory = (inventory, host) => inventory.find(x => x.host === host && x.topology === undefined);
function privateFile(file, text) {
  directory(path.dirname(file));
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
}
export function configureHost(host, { env, route, gateway, limits, effort, cli, continuation, outerSandbox = false }) {
  const d = DRIVERS[host];
  check(hostProtocols(host).includes(route.protocol), 'HOST_PROTOCOL', 'Selected host does not use the approved protocol.', 3);
  const key = 'HURRYUP_BENCH_LOCAL_KEY';
  env[key] = gateway.key;
  if (gateway.bindingKey) env.HURRYUP_BENCH_BINDING_KEY = gateway.bindingKey;
  const home = env[d.hostHome];
  directory(home);
  const model = route.model,
    base = gateway.baseURL;
  switch (host) {
    case 'codex':
      // sandbox-exec cannot nest: under a confined fixture's kernel sandbox Codex's own Seatbelt tool sandbox makes every shell
      // call fail, so a scripted command (the negative control's unrelated write) would never run. The outer sandbox confines it.
      privateFile(
        path.join(home, 'config.toml'),
        `model = ${JSON.stringify(model)}\nmodel_provider = "bench"\ncheck_for_update_on_startup = false\n${continuation === 'compaction' ? 'model_auto_compact_token_limit = 1024\n' : ''}[model_providers.bench]\nname = "Disposable bench"\nbase_url = ${JSON.stringify(base)}\nenv_key = "${key}"\nwire_api = "responses"\nsupports_websockets = false\nrequest_max_retries = ${continuation === 'retry' ? 1 : 0}\nstream_max_retries = ${continuation === 'reconnect' ? 1 : 0}\n`
      );
      return {
        args: [
          'exec',
          '--json',
          ...(cli?.features?.hookTrustAutomation ? ['--dangerously-bypass-hook-trust'] : []),
          '--skip-git-repo-check',
          '--sandbox',
          outerSandbox ? 'danger-full-access' : 'workspace-write',
          ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
          '-'
        ],
        stdin: true
      };
    case 'claude':
      if (continuation === 'compaction') env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '1';
      Object.assign(env, {
        ANTHROPIC_API_KEY: gateway.key,
        ANTHROPIC_BASE_URL: base.replace(/\/v1$/, ''),
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(limits.maxOutputTokens),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
      });
      writeJSON(path.join(home, 'settings.json'), { permissions: { defaultMode: 'acceptEdits' } });
      return {
        args: [
          '--print',
          '--verbose',
          '--output-format',
          'stream-json',
          '--include-hook-events',
          '--forward-subagent-text',
          '--model',
          model,
          '--permission-mode',
          'acceptEdits',
          ...(effort ? ['--effort', effort] : [])
        ],
        stdin: true
      };
    case 'opencode': {
      Object.assign(env, {
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        npm_config_offline: 'true',
        npm_config_fetch_retries: '0',
        npm_config_fetch_timeout: '1000'
      });
      const npm =
        route.protocol === 'messages'
          ? '@ai-sdk/anthropic'
          : route.protocol === 'responses'
            ? '@ai-sdk/openai'
            : '@ai-sdk/openai-compatible';
      writeJSON(path.join(home, 'opencode.json'), {
        enabled_providers: ['bench'],
        model: `bench/${model}`,
        small_model: `bench/${model}`,
        autoupdate: false,
        share: 'disabled',
        provider: {
          bench: {
            npm,
            name: 'Disposable bench',
            options: { baseURL: base, apiKey: `{env:${key}}`, maxRetries: ['retry', 'reconnect'].includes(continuation) ? 1 : 0 },
            models: {
              [model]: { name: model, limit: { context: continuation === 'compaction' ? 8192 : 128000, output: limits.maxOutputTokens } }
            }
          }
        },
        permission: {
          external_directory: 'deny',
          doom_loop: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          bash: 'allow',
          edit: 'allow',
          task: 'allow'
        }
      });
      // Positional whitespace arguments are literally quoted by 1.18.27 run.ts.
      // Stdin preserves the approved prompt, including activation versus quotations.
      // An explicit session title skips 1.18.27's hidden title-generation request (SessionPrompt.ensureTitle), which otherwise
      // runs concurrently with the first model request and exceeds a single-agent cell's one-request concurrency bound.
      // OpenCode 2 runs on a private server of its own (--standalone), approves what it does not deny (--auto) and names the
      // variant in the model.
      if (Number.parseInt(cli?.version, 10) >= 2)
        return {
          args: [
            'run',
            '--standalone',
            '--auto',
            '--format',
            'json',
            '--title',
            'bench',
            '--model',
            `bench/${model}${effort ? `#${effort}` : ''}`
          ],
          stdin: true
        };
      return {
        args: ['run', '--format', 'json', '--title', 'bench', '--model', `bench/${model}`, ...(effort ? ['--variant', effort] : [])],
        stdin: true
      };
    }
    case 'pi':
      writeJSON(path.join(home, 'models.json'), {
        providers: {
          bench: {
            baseUrl: base,
            api: { messages: 'anthropic-messages', responses: 'openai-responses', 'chat-completions': 'openai-completions' }[
              route.protocol
            ],
            apiKey: `$${key}`,
            models: [
              {
                id: model,
                name: model,
                reasoning: Boolean(effort),
                input: ['text'],
                contextWindow: continuation === 'compaction' ? 8192 : 128000,
                maxTokens: limits.maxOutputTokens
              }
            ]
          }
        }
      });
      // Pi's session auto-retry defaults on (3 retries, 2/4/8s). Like Codex/OpenCode, only retry/reconnect cells get one retry; SDK-level retries stay 0.
      writeJSON(path.join(home, 'settings.json'), {
        defaultProvider: 'bench',
        defaultModel: model,
        defaultProjectTrust: 'always',
        retry: { enabled: ['retry', 'reconnect'].includes(continuation), maxRetries: 1, provider: { maxRetries: 0 } },
        ...(continuation === 'compaction' ? { compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 512 } } : {})
      });
      // Pi 1.0.0 requires --model with --provider (both always given). No update check, telemetry or other network of its own
      // (the variables are harmless on 0.84.4/0.86.1).
      Object.assign(env, { PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' });
      return {
        args: ['--print', '--mode', 'json', '--provider', 'bench', '--model', model, ...(effort ? ['--thinking', effort] : [])],
        stdin: false
      };
    case 'grok': {
      // Custom provider through the gateway (env_key, so no x.ai login). Grok's session title and turn summary are side requests
      // to models.session_summary: pointed at the approved model so they stay on the approved route.
      const api = { 'chat-completions': 'chat_completions', responses: 'responses', messages: 'messages' }[route.protocol];
      // No credential-less transport prewarm (GET / to the endpoint origin): only model requests reach the gateway.
      env.GROK_SAMPLER_SHARED_CLIENT = '0';
      // --reasoning-effort is silently dropped for a custom model without an effort menu (checked on 1.0.45); the model's own
      // reasoning_effort is sent as is.
      check(
        !effort || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort),
        'HOST_CONFIG',
        'Grok Build takes none, minimal, low, medium, high, xhigh or max as effort.',
        64
      );
      privateFile(
        path.join(home, 'config.toml'),
        `[models]\ndefault = "bench"\nsession_summary = "bench"\n\n[model.bench]\nmodel = ${JSON.stringify(model)}\nname = "Disposable bench"\nbase_url = ${JSON.stringify(base)}\nenv_key = "${key}"\napi_backend = "${api}"\ncontext_window = 128000\nmax_completion_tokens = ${limits.maxOutputTokens}\n${effort ? `reasoning_effort = ${JSON.stringify(effort)}\n` : ''}`
      );
      // The prompt follows -p (appended last by the runner).
      return { args: ['--output-format', 'json', '--yolo', '--no-auto-update', '-p'], stdin: false };
    }
  }
}
export function nativePriceMap(host, route, gateway) {
  const provider = host === 'claude' ? 'endpoint-' + hash(gateway.baseURL.replace(/\/v1$/, '')) : 'bench';
  return { [provider + '/' + route.model]: route.modelsDev };
}
export async function prepareHost(host, executable, env, { allowDownloads = false, version, taskStore } = {}) {
  if (host === 'codex') await requireCommand(executable, ['--version'], { cwd: env.HOME, env, wallMs: 20000, maxBytes: 262144 });
  if (host === 'opencode') {
    const home = env.OPENCODE_CONFIG_DIR;
    if (taskStore) {
      const cache = path.join(taskStore, 'hosts', 'opencode', version),
        receipt = readJSON(path.join(cache, 'prepared.json'));
      check(receipt.contentHash === fingerprint(cache, ['config']), 'HOST_DEPENDENCY_DRIFT', 'Prepared native host dependencies changed.');
      fs.cpSync(path.join(cache, 'config'), home, { recursive: true });
      return;
    }
    // OpenCode 1 installs @opencode-ai/plugin into its config folder before it loads plugins; OpenCode 2 installs nothing there.
    if (Number.parseInt(version, 10) >= 2) {
      fs.mkdirSync(home, { recursive: true });
      return;
    }
    writeJSON(
      path.join(home, 'package.json'),
      { name: 'bench-opencode-plugins', private: true, dependencies: { '@opencode-ai/plugin': version } },
      true
    );
    // The cached tree must be link-free like prepared package dependencies: hoisted layout, no .bin links.
    fs.writeFileSync(path.join(home, 'pnpm-workspace.yaml'), 'nodeLinker: hoisted\n', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(home, '.npmrc'), 'node-linker=hoisted\n', { flag: 'wx', mode: 0o600 });
    await requireCommand(
      'pnpm',
      ['install', '--prod', '--ignore-scripts', '--no-frozen-lockfile', ...(allowDownloads ? [] : ['--offline'])],
      { cwd: home, env: packageManagerEnv(env), wallMs: 120000, maxBytes: 1048576 }
    );
    fs.rmSync(path.join(home, 'node_modules', '.bin'), { recursive: true, force: true });
  }
}
export async function prepareHostCache(profile, env, { allowDownloads = false } = {}) {
  const h = profile.hosts.opencode;
  if (!h) return null;
  const root = directory(path.join(profile.taskStore, 'hosts', 'opencode', h.expectedVersion)),
    file = path.join(root, 'prepared.json');
  if (fs.existsSync(file)) {
    const r = readJSON(file);
    check(r.contentHash === fingerprint(root, ['config']), 'HOST_DEPENDENCY_DRIFT', 'Prepared native host dependencies changed.');
    return r;
  }
  const setup = environment(path.join(root, 'setup'));
  try {
    await prepareHost('opencode', h.executable, setup, { allowDownloads, version: h.expectedVersion });
    fs.cpSync(setup.OPENCODE_CONFIG_DIR, path.join(root, 'config'), { recursive: true, dereference: true });
    const r = { version: 1, host: 'opencode', hostVersion: h.expectedVersion, contentHash: fingerprint(root, ['config']) };
    writeJSON(file, r);
    return r;
  } finally {
    fs.rmSync(path.join(root, 'setup'), { recursive: true, force: true });
  }
}
export async function doctor(profile, repo) {
  const inventory = [];
  for (const host of HOSTS) inventory.push(await inspectHost(host, profile?.hosts[host]));
  return {
    version: 1,
    inference: false,
    networkProbes: false,
    platform: { os: process.platform, arch: process.arch },
    inventory,
    rows: HOSTS.flatMap(host =>
      topologiesFor(host).map(topology => ({
        host,
        topology,
        status: baseInventory(inventory, host).status,
        nativeVerified: false,
        capabilityContract: fs.existsSync(path.join(repo, 'integrations', 'contracts', host + '.json')) ? 'available' : 'pending'
      }))
    ),
    taskRuntimes: {
      node: process.versions.node,
      git: Boolean(locate('git')),
      docker: Boolean(locate('docker')),
      python: Boolean(locate('python3') ?? locate('python'))
    },
    limitations: [
      'HOME redirection is not filesystem or network confinement.',
      'CLI help/version is not installed integration discovery.',
      'Native subagent identity and delivery require provider-backed observations.'
    ]
  };
}
