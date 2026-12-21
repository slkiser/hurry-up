import { parseArgs } from 'node:util';
import { resolve, isAbsolute } from 'node:path';
import { targets } from './recipes.mjs';
import { HOSTS, contract, discover } from '../integrations/registry.mjs';
import { install, status, liveStatus, uninstall, recover, STRANDED_AFTER_MINUTES } from './lifecycle.mjs';
import { config } from '../src/core.mjs';
import { commandArgs, takeCommand } from '../integrations/session-command.mjs';
import { armIntent, modeOf, MODE_NAMES } from '../src/intent.mjs';
import { check, safeError, id, GuardError } from '../src/value.mjs';
import { read } from '../src/store.mjs';

const help = `Hurry Up 0.x development CLI
Usage: hurry-up install|status|verify|uninstall|recover --host <id|all> --scope global|project [options]
       hurry-up arm [--cap <duration> | --persist [duration] | --time <duration>] [--spend <USD>] [--mode stop-and-report|nudge|kill]
       hurry-up clock | status --current   (current verified host request only)
       hurry-up status --live [--json]   (one clock per active request across all hosts)
       hurry-up limits [--json]   (the requests with a limit running now, in every CLI)
Hosts: ${HOSTS.join(', ')}
install detects compatible CLIs and T3 Code Stable/Nightly profiles. Defaults: global, stop-and-report, CLI only.
  --host all includes enabled T3 profiles at global scope. A failed profile does not prevent other installations.
  --mcp also registers the read-only clock and status server on hook hosts. Reinstall without it to remove that server.
Mutations require --yes outside an interactive terminal.
Options: --activation automatic|explicit|both --mode nudge|stop-and-report|kill
  (nudge keeps reminding and lets current work finish; stop-and-report refuses task work and lets the agent report;
   kill cancels the agent and its helpers. The earlier names finish, stop-now and immediate still work.)
  --project <path> --host-home <path> --executable <path>
  --cadence exponential|fixed|custom --interval <seconds> --thresholds <fractions>
  --wording <template with {limits} and {action}> --pricing-map <JSON file>
  --price-as <models.dev provider> (your gateway charges what this provider charges, e.g. anthropic or openai: a model
   with no price of its own is priced as that provider's model of the same name)
  --evidence <sanitized report.json> (status/verify only)
  --dry-run --json --purge (uninstall: also delete this installation's local request records and diagnostics)
recover closes request records whose sessions provably ended (the machine restarted, their host process exited, or no
  activity for --older-than minutes, default ${STRANDED_AFTER_MINUTES}, while no process of that CLI is running) and removes writer locks left by
  exited processes. Records that may still be running are never changed.
These commands never start inference. See docs/guide.md#limits before relying on an integration.`;
function describe(r, command) {
  const recovered = r.recovered
    ? `  ${r.dryRun ? 'Would close' : 'Closed'} ${r.recovered.records.length} request record(s) and ${r.dryRun ? 'would remove' : 'removed'} ${r.recovered.locks.length} stale lock(s); kept ${r.recovered.kept.length} that may still be running or cannot be read.\n`
    : '';
  const unsupported =
    r.hostSupported === false && r.registered
      ? `UNTESTED CLI VERSION ${r.hostVersion} (${r.checkedVersions.length ? `tested: ${r.checkedVersions.join(', ')}` : 'untested; docs-only contract'}), limits enforced anyway; `
      : '';
  // An install says what is left to do; status and verify say what is known about it.
  const state =
    command === 'install' && !r.dryRun && r.registered
      ? registrationLabel(r)
      : `${r.dryRun ? 'preview' : r.registered ? registrationLabel(r) : 'not registered'}; ${r.loaded ? 'loaded' : 'loading not observed'}; ${r.nativeVerified ? 'native evidence verified for the reported cells' : 'native verification pending'}`;
  const channel =
    ['verify', 'status'].includes(command) && r.config
      ? r.mcp
        ? r.mcpVerified
          ? ' · MCP verified'
          : ' · MCP registration changed'
        : ' · CLI only'
      : '';
  return `${r.host}: ${unsupported}${state}${channel} · ${r.t3 ? 'T3 Code · ' : ''}${r.root}\n${recovered}${r.actions.map(a => `  ${a}`).join('\n')}\n`;
}
function registrationLabel(result) {
  if (result.loaded) return 'Verified active';
  return result.host === 'codex' ? 'Needs approval' : 'Installed';
}

async function choose(candidates, command, { scope, mode, mcp, activation }, discovery) {
  const p = await import('@clack/prompts');
  const choices = candidates.filter(({ options: o }) => {
    if (command !== 'install') return true;
    const d = discovery(o.host, o.executable);
    return (
      d.available && d.contract.scopes.includes(scope) && d.contract.modes.includes(mode) && d.contract.activation.includes(activation)
    );
  });
  check(choices.length, 'host-unavailable', 'No compatible CLI detected. Check the selected scope, mode and executable.');
  const label = ({ options, root, t3 }) => `${options.host}${t3 ? ' (T3 Code)' : ''} · ${root}`;
  const summary =
    command === 'install'
      ? `${scope} · ${MODE_NAMES[mode]} · ${mcp ? 'CLI + read-only MCP on hook hosts' : 'CLI only'}`
      : `${scope} removal`;
  p.note(choices.map(label).join('\n'), `Hurry Up · ${summary}`);
  const action = command === 'install' ? 'Install' : 'Uninstall';
  const answer = await p.select({
    message: `${action} Hurry Up?`,
    options: [
      { value: 'apply', label: `${action} for all listed profiles` },
      ...(choices.length > 1 ? [{ value: 'pick', label: 'Choose profiles' }] : []),
      { value: 'cancel', label: 'Cancel' }
    ]
  });
  if (answer === 'apply') return choices;
  check(answer === 'pick', 'cancelled', 'Cancelled. No changes made.');
  const selected = await p.multiselect({
    message: `Select profiles and press Enter to ${command}`,
    options: choices.map((target, i) => ({ value: i, label: label(target) })),
    required: true
  });
  check(!p.isCancel(selected), 'cancelled', 'Cancelled. No changes made.');
  return selected.map(i => choices[i]);
}
export async function main(argv = process.argv.slice(2)) {
  let command = argv[0] ?? 'help',
    json = argv.includes('--json');
  try {
    if (command === 'arm' || command === 'clock' || (command === 'status' && argv.includes('--current'))) {
      const args = commandArgs(argv);
      argv = args.argv;
      if (command === 'arm') armIntent(argv.slice(1));
      else
        check(
          command === 'clock' ? argv.length === 1 : argv.length === 2 && argv[1] === '--current',
          'arguments',
          'Use clock or status --current.'
        );
      process.stdout.write(takeCommand(argv, args.grant) + '\n');
      return 0;
    }
    const { values: v, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: Object.fromEntries([
        ...[
          'host',
          'scope',
          'activation',
          'mode',
          'project',
          'host-home',
          'executable',
          'cadence',
          'interval',
          'thresholds',
          'wording',
          'pricing-map',
          'price-as',
          'evidence',
          'older-than'
        ].map(k => [k, { type: 'string' }]),
        ...['yes', 'json', 'live', 'dry-run', 'help', 'purge', 'mcp'].map(k => [k, { type: 'boolean' }])
      ])
    });
    if (v.help || command === 'help' || argv.length === 0) {
      process.stdout.write(help + '\n');
      return 0;
    }
    if (v.live) {
      check(
        command === 'status' && positionals.length === 1 && Object.keys(v).every(k => ['live', 'json'].includes(k)),
        'arguments',
        'Use status --live with optional --json.'
      );
      const active = liveStatus();
      const lines = active.map(({ host, text }) => `${host} · ${text.replace(/^HURRYUP: /, '').replaceAll('\n', ' · ')}`);
      process.stdout.write(
        (json
          ? JSON.stringify({ active: active.map(({ host, scope, snapshot }) => ({ host, scope, snapshot })) })
          : lines.join('\n') || 'No active Hurry Up sessions.') + '\n'
      );
      return 0;
    }
    if (command === 'limits') {
      check(positionals.length === 1 && argv.every(a => a === 'limits' || a === '--json'), 'arguments', 'limits takes only --json.');
      const { currentLimits, limitsText } = await import('../integrations/limits.mjs');
      const found = currentLimits();
      process.stdout.write(
        json
          ? JSON.stringify({ version: 1, command, ok: true, ...found }) + '\n'
          : limitsText(found, Date.now(), Math.max(1, Math.min(process.stdout.columns || 80, 120))).join('\n') + '\n'
      );
      return 0;
    }
    check(
      positionals.length === 1 && ['install', 'status', 'verify', 'uninstall', 'recover'].includes(command),
      'arguments',
      'Use install, status, verify, uninstall, recover, or limits.'
    );
    const mutate = ['install', 'uninstall', 'recover'].includes(command);
    check(
      !v['older-than'] || (/^\d{1,6}$/.test(v['older-than']) && Number(v['older-than']) >= 1),
      'arguments',
      '--older-than takes a whole number of minutes (at least 1).'
    );
    check(
      !v['older-than'] || ['status', 'verify', 'recover'].includes(command),
      'arguments',
      '--older-than applies only to status, verify and recover.'
    );
    check(!v.purge || command === 'uninstall', 'arguments', '--purge applies only to uninstall.');
    const records = v['older-than'] ? { olderThanMinutes: Number(v['older-than']) } : {};
    check(!v.evidence || !mutate, 'arguments', '--evidence is read-only and applies only to status or verify.');
    const evidenceAPI = v.evidence ? await import('./evidence.mjs') : null;
    const evidence = evidenceAPI?.loadEvidence(resolve(v.evidence));
    const interactive = mutate && command !== 'recover' && !v.yes && !v['dry-run'] && process.stdin.isTTY && !json;
    check(
      !mutate || interactive || v['dry-run'] || (v.yes && v.host && v.scope),
      'arguments',
      'Noninteractive changes require --host, --scope, and --yes.'
    );
    check(!v.mcp || command === 'install', 'arguments', '--mcp applies only to install.');
    const host = v.host ?? 'all',
      scope = v.scope ?? 'global';
    check(host === 'all' || HOSTS.includes(host), 'arguments', 'Unknown CLI host.');
    check(['global', 'project'].includes(scope), 'arguments', 'Scope must be global or project.');
    check(host !== 'all' || (!v['host-home'] && !v.executable), 'arguments', '--host-home and --executable require a single host.');
    for (const k of ['host-home', 'executable']) if (v[k]) check(isAbsolute(v[k]), 'arguments', `${k} must be an absolute path.`);
    const activation = v.activation ?? 'both',
      mode = modeOf(v.mode ?? 'stop-and-report');
    check(['automatic', 'explicit', 'both'].includes(activation), 'arguments', 'Unknown activation mode.');
    check(mode, 'arguments', 'Unknown mode. Use nudge, stop-and-report or kill.');
    const settings = { mode };
    if (v.cadence) settings.cadence = v.cadence;
    if (v.interval) settings.intervalMs = Number(v.interval) * 1000;
    if (v.thresholds) settings.thresholds = v.thresholds.split(',').map(Number);
    if (v.wording) settings.wording = v.wording;
    config(settings);
    let pricingMap;
    if (v['pricing-map']) {
      pricingMap = JSON.parse(read(resolve(v['pricing-map'])) ?? 'null');
      check(
        pricingMap && typeof pricingMap === 'object' && !Array.isArray(pricingMap) && Object.keys(pricingMap).length <= 256,
        'arguments',
        'The pricing map must contain at most 256 exact route/model entries.'
      );
      for (const [key, pair] of Object.entries(pricingMap)) {
        id(key);
        check(
          key.includes('/') && pair && Object.keys(pair).sort().join(',') === 'model,provider',
          'arguments',
          'Each pricing mapping needs an exact route/model key and provider/model pair.'
        );
        id(pair.provider);
        id(pair.model);
      }
    }
    check(
      !v['price-as'] || (command === 'install' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v['price-as'])),
      'arguments',
      '--price-as takes a models.dev provider id (such as anthropic or openai) and applies only to install.'
    );
    const results = [],
      skipped = [],
      failed = [],
      lines = [],
      all = host === 'all' && command === 'install';
    const overrides = {};
    if (v['host-home']) overrides.hostHome = v['host-home'];
    if (v.executable) overrides.executable = v.executable;
    const cache = new Map();
    const discovery = (name, executable) => {
      const key = JSON.stringify([name, executable]);
      if (!cache.has(key)) cache.set(key, discover(name, executable));
      return cache.get(key);
    };
    if (v.project) overrides.project = resolve(v.project);
    const candidates = targets(host, scope, overrides);
    const chosen = interactive ? await choose(candidates, command, { scope, mode, mcp: v.mcp, activation }, discovery) : candidates;
    for (const { options, t3, root, error } of chosen) {
      const selected = options.host;
      const o = {
        ...options,
        scope,
        project: resolve(v.project ?? process.cwd()),
        activation,
        mode,
        runtimeConfig: settings,
        mcp: v.mcp === true
      };
      if (pricingMap) o.pricingMap = pricingMap;
      if (v['price-as']) o.priceAs = v['price-as'];
      if (v['dry-run']) o.dryRun = true;
      if (v.purge) o.purge = true;
      let result;
      try {
        if (error) throw error;
        result =
          command === 'recover' || command === 'status' || command === 'verify'
            ? { status, verify: status, recover }[command](o, { records, discovery })
            : { install, uninstall }[command](o, { discovery });
        if (result.skipped) {
          skipped.push({ host: selected, root, code: result.skipped, message: result.warning });
          lines.push(`${selected}: skipped; ${result.warning}\n`);
          continue;
        }
        if (t3) result.t3 = true;
      } catch (e) {
        if (!all) throw e;
        if (!['host-unavailable', 'capability'].includes(e.code)) {
          failed.push({ host: selected, root, code: e.code ?? 'failure', message: safeError(e) });
          lines.push(`${selected}: failed; ${failed.at(-1).message}${t3 ? ' · ' + root : ''}\n`);
          continue;
        }
        const why =
          e.code === 'host-unavailable'
            ? 'CLI not found.'
            : !contract(selected).scopes.includes(scope)
              ? `${scope} install is not supported.`
              : !contract(selected).modes.includes(mode)
                ? `${MODE_NAMES[mode]} mode is not supported.`
                : safeError(e);
        skipped.push({ host: selected, root, code: e.code, message: why });
        lines.push(`${selected}: skipped; ${why}${t3 ? ' · ' + root : ''}\n`);
        continue;
      }
      if (evidence) {
        result.evidence = evidenceAPI.matchEvidence(evidence, result);
        result.nativeVerified = result.evidence.nativeVerified;
      }
      results.push(result);
      lines.push(describe(result, command));
    }
    // What --host all did for each CLI comes with its error too.
    const stop = (code, message) => {
      throw Object.assign(new GuardError(code, message), { partial: { results, skipped, failed }, partialText: lines.join('') });
    };
    if (failed.length) stop(failed[0].code, `Installation failed for ${failed.map(f => f.host).join(', ')}.`);
    if (all && !results.length && !skipped.some(s => s.code === 'plugin')) {
      if (skipped.some(s => s.code === 'capability')) stop('capability', `None of the CLIs found here can take these settings.`);
      stop(
        'host-unavailable',
        `None of the supported CLIs (${HOSTS.join(', ')}) was found. Install one, or select it with --host and its absolute path with --executable.`
      );
    }
    process.stdout.write(
      json
        ? JSON.stringify({ version: 1, command, ok: true, results, ...(all || skipped.length ? { skipped } : {}) }) + '\n'
        : lines.join('')
    );
    return 0;
  } catch (e) {
    const code = e.code?.startsWith('ERR_PARSE_ARGS') ? 'arguments' : (e.code ?? 'failure');
    const message = code === 'arguments' && e.code?.startsWith('ERR_') ? 'Invalid arguments. Run hurry-up --help.' : safeError(e);
    if (json) process.stdout.write(JSON.stringify({ version: 1, command, ok: false, error: { code, message }, ...e.partial }) + '\n');
    else {
      if (e.partialText) process.stdout.write(e.partialText);
      process.stderr.write(`${message}\n`);
    }
    return code === 'arguments'
      ? 64
      : code === 'host-unavailable'
        ? 2
        : code === 'capability'
          ? 3
          : ['conflict', 'integrity', 'path', 'active', 'update'].includes(code)
            ? 4
            : 1;
  }
}
