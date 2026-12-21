import { parseArgs } from 'node:util';
import { resolve, isAbsolute } from 'node:path';
import { targets } from './recipes.mjs';
import { HOSTS, contract, discover } from '../integrations/registry.mjs';
import { install, status, liveStatus, uninstall, recover, installedProfiles, prune, STRANDED_AFTER_MINUTES } from './lifecycle.mjs';
import { config } from '../src/core.mjs';
import { commandArgs, takeCommand } from '../integrations/session-command.mjs';
import { armIntent, modeOf, MODE_NAMES } from '../src/intent.mjs';
import { check, safeError, id, GuardError } from '../src/value.mjs';
import { read } from '../src/store.mjs';

const help = `Hurry Up 0.x development CLI
Usage: hurry-up install|status|verify|uninstall|recover --host <id|all> --scope global|project [options]
       hurry-up install --all [--scope global|project] --yes
       hurry-up update [--host <id>] [--scope global|project] [--profile <alias or path>] [--dry-run|--yes]
       hurry-up prune --dry-run | prune --yes
       hurry-up arm [--cap <duration> | --persist [duration] | --time <duration>] [--spend <USD>] [--mode stop-and-report|nudge|kill]
       hurry-up clock | status --current   (current verified host request only)
       hurry-up status --live [--json]   (one clock per active request across all hosts)
       hurry-up limits [--json]   (the requests with a limit running now, in every CLI)
arm, clock and status --current are session-only commands. Run them inside a verified host request.
Hosts: ${HOSTS.join(', ')}
install detects compatible CLIs and T3 Code Stable/Nightly profiles. Defaults: global, stop-and-report, CLI only.
  --host all includes enabled T3 profiles at global scope. A failed profile does not prevent other installations.
  --mcp also registers the read-only clock and status server on hook hosts. Reinstall without it to remove that server.
update keeps saved settings unless overridden. Use --no-mcp to remove a managed server during update.
prune removes only validated unused payloads. The current and rollback generations are kept.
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
  const lines = [
    `${r.host}: ${unsupported}${state}${channel} · ${r.t3 ? 'T3 Code · ' : ''}${r.root}${r.aliases?.length ? ' · ' + r.aliases.join(', ') : ''}`
  ];
  if (recovered) lines.push(recovered.trimEnd());
  lines.push(...r.actions.map(a => '  ' + a));
  if (r.outcome && (r.dryRun || command === 'update'))
    lines.push('  ' + r.outcome + (r.approvalImpact ? ' · Codex approval ' + r.approvalImpact : ''));
  if (['verify', 'status'].includes(command) && r.config) {
    lines.push(
      `  ${r.scope} · installed build ${r.installedBuildHash ?? 'unknown'} · current build ${r.productBuildHash}`,
      `  Installed payload ${r.payload}`,
      `  Current payload ${r.currentPayload}`
    );
    for (const conflict of r.conflicts) lines.push('  Conflict · ' + conflict.reason + (conflict.path ? ' · ' + conflict.path : ''));
  }
  if (command !== 'uninstall') for (const trust of r.approvals ?? []) lines.push(`  ${trust.state} · ${trust.command}`);
  return lines.join('\n') + '\n';
}
function registrationLabel(result) {
  if (result.disabled) return 'Hooks disabled';
  if (result.approvals?.some(t => t.state.startsWith('approval required'))) return 'Needs approval';
  const issue = result.approvals?.find(t => !t.state.startsWith('approved'));
  if (issue) return issue.state;
  if (result.loaded) return 'Verified active';
  return result.host === 'codex' ? 'Approved (awaiting first use)' : 'Installed';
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
    if (argv.includes('--help')) {
      process.stdout.write(help + '\n');
      return 0;
    }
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
          'profile',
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
        ...['yes', 'json', 'live', 'dry-run', 'help', 'purge', 'mcp', 'no-mcp', 'all'].map(k => [k, { type: 'boolean' }])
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
    if (command === 'prune') {
      check(
        positionals.length === 1 && Object.keys(v).every(k => ['yes', 'dry-run', 'json'].includes(k)),
        'arguments',
        'Use prune --dry-run or prune --yes, optionally with --json.'
      );
      const result = prune({ dryRun: v['dry-run'], yes: v.yes });
      process.stdout.write(
        json
          ? JSON.stringify({ version: 1, command, ok: true, ...result }) + '\n'
          : [`${result.dryRun ? 'Would remove' : 'Removed'} ${result.candidates.length} unused payload(s).`, ...result.candidates].join(
              '\n'
            ) + '\n'
      );
      return 0;
    }
    if (v.all) {
      check(command === 'install' && (!v.host || v.host === 'all'), 'arguments', 'Use install --all without a single --host.');
      v.host = 'all';
      v.scope ??= 'global';
    }
    check(
      !v.profile || ['status', 'verify', 'recover', 'update'].includes(command),
      'arguments',
      '--profile selects an installed profile.'
    );
    check(
      positionals.length === 1 && ['install', 'update', 'status', 'verify', 'uninstall', 'recover'].includes(command),
      'arguments',
      'Use install, update, status, verify, uninstall, recover, prune, or limits.'
    );
    const mutate = ['install', 'update', 'uninstall', 'recover'].includes(command);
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
    const interactive = ['install', 'uninstall'].includes(command) && !v.yes && !v['dry-run'] && process.stdin.isTTY && !json;
    check(
      !mutate || interactive || v['dry-run'] || (v.yes && (command === 'update' || (v.host && v.scope))),
      'arguments',
      command === 'update'
        ? 'Use update --dry-run to preview changes or update --yes to apply them.'
        : 'Noninteractive changes require --host, --scope, and --yes.'
    );
    check(!v.mcp || ['install', 'update'].includes(command), 'arguments', '--mcp applies only to install and update.');
    check(!v['no-mcp'] || (command === 'update' && !v.mcp), 'arguments', 'Use --no-mcp only with update and without --mcp.');
    const host = v.host ?? 'all',
      scope = v.scope ?? (v.project ? 'project' : 'global');
    check(host === 'all' || HOSTS.includes(host), 'arguments', 'Unknown CLI host.');
    check(['global', 'project'].includes(scope), 'arguments', 'Scope must be global or project.');
    check(
      host !== 'all' || ((!v['host-home'] || command === 'update') && !v.executable),
      'arguments',
      '--host-home and --executable require a single host.'
    );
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
      !v['price-as'] || (['install', 'update'].includes(command) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v['price-as'])),
      'arguments',
      '--price-as takes a models.dev provider id (such as anthropic or openai) and applies only to install and update.'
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
    const update = command === 'update';
    const selectedScope = v.scope ?? (v.project ? 'project' : undefined);
    const useReceipts = update || (command !== 'install' && command !== 'uninstall' && (host === 'all' || v.profile || v['host-home']));
    const installed = useReceipts
      ? installedProfiles({ host, scope: selectedScope, project: overrides.project, hostHome: overrides.hostHome, profile: v.profile })
      : [];
    const fromDiscovery = update || v.profile || (command === 'recover' && installed.length) ? [] : targets(host, scope, overrides);
    const candidates = [...installed];
    for (const found of fromDiscovery) {
      const match = installed.find(
        item => item.options.host === found.options.host && item.root === found.root && item.options.scope === scope
      );
      if (match && !found.error) {
        if (found.options.runtimeHomes) match.options.runtimeHomes = found.options.runtimeHomes;
        match.t3 ||= found.t3;
      } else candidates.push(found);
    }
    const chosen = interactive ? await choose(candidates, command, { scope, mode, mcp: v.mcp, activation }, discovery) : candidates;
    const blocked = [];
    const multi = host === 'all' || update || chosen.length > 1;
    for (const { options, t3, root, error, installed: stored } of chosen) {
      const selected = options.host;
      const o = stored
        ? { ...options }
        : {
            ...options,
            scope,
            project: resolve(v.project ?? process.cwd()),
            activation,
            mode,
            runtimeConfig: settings,
            mcp: v.mcp === true
          };
      if (update && stored) {
        if (v.activation) o.activation = activation;
        if (v.mode) o.mode = mode;
        if (v.executable && o.runtimeHomes) o.runtimeHomes = o.runtimeHomes.map(h => ({ ...h, executable: v.executable }));
        if (v.mcp || v['no-mcp']) o.mcp = Boolean(v.mcp);
        const runtime = { ...settings };
        if (!v.mode) delete runtime.mode;
        o.runtimeConfig = { ...o.runtimeConfig, ...runtime };
      }
      if (v.executable) o.executable = v.executable;
      if (pricingMap) o.pricingMap = pricingMap;
      if (v['price-as']) o.priceAs = v['price-as'];
      if (v['dry-run']) o.dryRun = true;
      if (v.purge) o.purge = true;
      let result;
      try {
        if (error) throw error;
        result = { status, verify: status, recover, install, update: install, uninstall }[command](o, { records, discovery });
        if (result.skipped) {
          (update ? blocked : skipped).push({ host: selected, root, code: result.skipped, message: result.warning });
          lines.push(`${selected}: ${update ? 'blocked' : 'skipped'}; ${result.warning}\n`);
          continue;
        }
        if (t3) result.t3 = true;
        if (evidence) {
          result.evidence = evidenceAPI.matchEvidence(evidence, result);
          result.nativeVerified = result.evidence.nativeVerified;
        }
        results.push(result);
        lines.push(describe(result, command));
      } catch (e) {
        if (!multi) throw e;
        if (!all || !['host-unavailable', 'capability'].includes(e.code)) {
          const isBlocked = update && ['conflict', 'active', 'locked', 'capability', 'host-unavailable', 'update'].includes(e.code);
          const issue = { host: selected, root, code: e.code ?? 'failure', message: safeError(e) };
          (isBlocked ? blocked : failed).push(issue);
          lines.push(`${selected}: ${isBlocked ? 'blocked' : 'failed'}; ${issue.message} · ${root}\n`);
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
      }
    }
    const broken =
      command === 'verify' &&
      (!results.length ||
        results.some(
          r =>
            (host !== 'all' || r.config || r.recoveryRequired) &&
            (!r.registered ||
              r.hostAvailable === false ||
              r.disabled ||
              r.recoveryRequired ||
              r.approvals?.some(a => !a.state.startsWith('approved')))
        ));
    if (update) {
      const counts = {
        updated: results.filter(r => r.outcome === 'updated').length,
        unchanged: results.filter(r => r.outcome === 'unchanged').length,
        blocked: blocked.length,
        failed: failed.length
      };
      lines.push(
        `${v['dry-run'] ? 'Preview · ' : ''}${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.blocked} blocked, ${counts.failed} failed.\n`
      );
      const ok = !failed.length && !blocked.length;
      process.stdout.write(
        json
          ? JSON.stringify({ version: 1, command, ok, results, counts, blocked, failed, dryRun: Boolean(v['dry-run']) }) + '\n'
          : lines.join('')
      );
      return ok ? 0 : 4;
    }
    // What --host all did for each CLI comes with its error too.
    const stop = (code, message) => {
      throw Object.assign(new GuardError(code, message), { partial: { results, skipped, failed }, partialText: lines.join('') });
    };
    if (failed.length) stop(failed[0].code, `${all ? 'Installation' : command} failed for ${failed.map(f => f.host).join(', ')}.`);
    if (broken) stop('integrity', 'One or more selected installations need repair or hook approval.');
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
