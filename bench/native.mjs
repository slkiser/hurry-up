#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, external, readJSON, writeJSON, directory, BenchError } from './util.mjs';
import { loadProfile, credentialPresence } from './profile.mjs';
import { doctor, inspectHost, prepareHostCache } from './hosts.mjs';
import { createPlan, savePlan } from './plan.mjs';
import { runPlan } from './run.mjs';
import { abandoned, cleanupWorkspace, environment } from './workspace.mjs';
import { readable } from './evidence.mjs';
import { prepareTask, recoverEvaluations, TASK_IDS } from './tasks.mjs';

import { recoverApproval } from './approval.mjs';
import { alive } from './process.mjs';
import { preparePackage } from './package.mjs';
import { preparePrices } from './pricing.mjs';
import { probeInstalled, probePassed } from './probe.mjs';
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLAGS = new Set(['inventory', 'allow-provider-traffic', 'resume', 'json', 'allow-downloads', 'fixture']);
export function argumentsFor(args) {
  const [command, ...rest] = args;
  const options = {};
  let action;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (command === 'tasks' && i === 0 && !word.startsWith('--')) {
      action = word;
      continue;
    }
    check(word.startsWith('--') && word.length > 2, 'ARGUMENT', 'Expected a named bench option.', 64);
    const key = word.slice(2);
    check(!Object.hasOwn(options, key), 'ARGUMENT', 'Duplicate bench option.', 64);
    if (FLAGS.has(key)) options[key] = true;
    else {
      check(rest[i + 1] && !rest[i + 1].startsWith('--'), 'ARGUMENT', 'Bench option requires a value.', 64);
      options[key] = rest[++i];
    }
  }
  const accepted = {
    probe: ['archive', 'output', 'hosts', 'topology', 'executable', 'scenario', 'allow-downloads', 'json'],
    doctor: ['profile', 'inventory', 'json'],
    plan: [
      'profile',
      'hosts',
      'topologies',
      'suite',
      'purpose',
      'tasks',
      'activations',
      'modes',
      'constraints',
      'scenarios',
      'cases',
      'repetitions',
      'seed',
      'tight-ms',
      'budget-ms',
      'cost-usd',
      'workload-file',
      'output',
      'fixture',
      'json'
    ],
    run: ['plan', 'approve', 'allow-provider-traffic', 'resume', 'json'],
    report: ['profile', 'run', 'json'],
    cleanup: ['profile', 'run', 'approve', 'json'],
    tasks: ['profile', 'tasks', 'allow-downloads', 'catalog', 'json']
  };
  check(accepted[command], 'COMMAND', 'Use doctor, plan, run, report, cleanup, or tasks prepare.', 64);
  for (const key of Object.keys(options)) check(accepted[command].includes(key), 'ARGUMENT', 'Unknown option for this command.', 64);
  return { command, options, action };
}
export async function main(args, { repo = REPO, stdout = s => console.log(s), stderr = s => console.error(s) } = {}) {
  const { command, options: o, action } = argumentsFor(args);
  const print = value =>
    stdout(o.json ? JSON.stringify(value, null, 2) : typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  if (command === 'probe') {
    check(o.archive && o.output, 'ARGUMENT', 'Probe requires an external --archive and --output directory.', 64);
    external(o.archive, repo);
    external(o.output, repo);
    const result = await probeInstalled({
      archive: path.resolve(o.archive),
      output: path.resolve(o.output),
      hosts: o.hosts && o.hosts !== 'all' ? o.hosts.split(',') : undefined,
      topology: o.topology,
      executable: o.executable,
      scenario: o.scenario,
      allowDownloads: o['allow-downloads'],
      onProgress: e => stderr(JSON.stringify(e))
    });
    print(result);
    return result.results.every(probePassed) ? 0 : 2;
  }
  if (command === 'run') {
    check(o.plan && o.approve, 'ARGUMENT', 'Run requires --plan and --approve.', 64);
    external(o.plan, repo);
    const plan = readJSON(o.plan);
    const { profile } = loadProfile(plan.profilePath, repo);
    const result = await runPlan(plan, {
      profile,
      repo,
      approve: o.approve,
      allowProviderTraffic: o['allow-provider-traffic'],
      resume: o.resume,
      onProgress: e => stderr(JSON.stringify(e))
    });
    print(o.json ? result : readable(result) + `\nRun: ${result.runId}`);
    return result.exitCode;
  }
  if (command === 'doctor' && o.inventory && !o.profile) {
    const result = await doctor(undefined, repo);
    print(result);
    return result.inventory.every(i => i.status === 'available') ? 0 : 2;
  }
  check(o.profile, 'PROFILE_REQUIRED', 'An external --profile is required.', 64);
  const { profile, file } = loadProfile(o.profile, repo);
  if (command === 'doctor') {
    const result = await doctor(profile, repo);
    result.credentials = credentialPresence(profile);
    result.abandoned = abandoned(profile.stateDirectory);
    result.profileReady = Object.values(result.credentials).every(Boolean);
    print(result);
    return result.profileReady && result.inventory.every(i => i.status === 'available') ? 0 : 2;
  }
  if (command === 'tasks') {
    check(['prepare', 'prices', 'recover'].includes(action), 'ARGUMENT', 'Use tasks prepare or tasks recover.', 64);
    const ids = o.tasks ? o.tasks.split(',') : ['lightweight'];
    check(
      ids.every(x => TASK_IDS.includes(x)),
      'TASK_ID',
      'Unknown task.',
      64
    );
    directory(profile.taskStore);
    const envRoot = directory(path.join(profile.taskStore, 'setup-environment'));
    const env = environment(envRoot);
    if (action === 'prices') {
      if (o.catalog) external(o.catalog, repo);
      print({
        inference: false,
        prices: await preparePrices(profile, {
          allowDownloads: o['allow-downloads'],
          ...(o.catalog ? { catalogPath: path.resolve(o.catalog) } : {})
        })
      });
      return 0;
    }
    if (action === 'recover') {
      print({ inference: false, results: await recoverEvaluations(profile.taskStore, env) });
      return 0;
    }
    await preparePackage(profile, env, { allowDownloads: o['allow-downloads'] });
    if (profile.hosts.opencode && (await inspectHost('opencode', profile.hosts.opencode)).features?.nativeAdmission)
      await prepareHostCache(profile, env, { allowDownloads: o['allow-downloads'] });
    const results = [];
    for (const id of ids) results.push(await prepareTask(id, profile.taskStore, env, { allowDownloads: o['allow-downloads'] }));
    print({ inference: false, results });
    return 0;
  }
  if (command === 'plan') {
    check(o.output, 'OUTPUT_REQUIRED', 'Plan requires an external --output path.', 64);
    external(o.output, repo);
    const inventory = (await doctor(profile, repo)).inventory;
    if (o.fixture)
      check(
        Object.values(profile.routes).every(r => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(r.baseURL).hostname)),
        'FIXTURE_ROUTE',
        'Fixture plans may use only loopback endpoints.'
      );
    const plan = createPlan({
      profile,
      profilePath: file,
      repo,
      inventory,
      suite: o.suite,
      purpose: o.purpose,
      hosts: o.hosts,
      topologies: o.topologies,
      tasks: o.tasks,
      activations: o.activations,
      modes: o.modes,
      constraints: o.constraints,
      scenarios: o.scenarios,
      cases: o.cases,
      repetitions: o.repetitions === undefined ? 1 : Number(o.repetitions),
      seed: o.seed,
      tightMs: o['tight-ms'] === undefined ? undefined : Number(o['tight-ms']),
      budgetMs: o['budget-ms'] === undefined ? undefined : Number(o['budget-ms']),
      costUSD: o['cost-usd'],
      workload: o['workload-file'] === undefined ? undefined : fs.readFileSync(external(o['workload-file'], repo), 'utf8'),
      fixture: Boolean(o.fixture)
    });
    savePlan(o.output, plan);
    print({
      digest: plan.digest,
      cases: plan.cases,
      budgets: plan.budgets,
      prices: plan.prices ?? null,
      rows: plan.rows,
      totals: plan.totals,
      warnings: plan.warnings,
      blockers: [...new Set(plan.sessions.flatMap(s => s.blockers))]
    });
    return plan.sessions.some(s => s.blockers.length) || !plan.archiveHash ? 2 : 0;
  }
  if (command === 'cleanup' && o.approve && !o.run) {
    check(/^[a-f0-9]{64}$/.test(o.approve), 'APPROVAL_DIGEST', 'Invalid approval digest.', 64);
    const file = path.join(profile.stateDirectory, 'approvals', o.approve + '.json');
    if (fs.existsSync(file)) o.run = readJSON(file).id;
    else {
      recoverApproval(profile.stateDirectory, o.approve);
      print({ recoveredClaim: true, runStarted: false });
      return 0;
    }
  }
  check(/^run-[a-f0-9]{20}$/.test(o.run ?? ''), 'RUN_ID', 'Invalid run identifier.', 64);
  if (command === 'report') {
    const report = readJSON(path.join(profile.evidenceDirectory, o.run, 'report.json'));
    print(o.json ? report : readable(report));
    return report.exitCode;
  }
  if (command === 'cleanup') {
    const journals = path.join(profile.stateDirectory, 'runs');
    const records = fs.existsSync(journals) ? fs.readdirSync(journals).filter(x => x.startsWith(o.run + '-') && x.endsWith('.json')) : [];
    const approvals = path.join(profile.stateDirectory, 'approvals');
    const matches = fs.existsSync(approvals)
      ? fs
          .readdirSync(approvals)
          .filter(x => x.endsWith('.json'))
          .map(f => ({ file: path.join(approvals, f), record: readJSON(path.join(approvals, f)) }))
          .filter(x => x.record.id === o.run)
      : [];
    check(records.length > 0 || matches.length > 0, 'RUN_MISSING', 'No owned run journal for this run.', 2);
    for (const { record: r } of matches)
      check(!r.active || !r.owner || !alive(r.owner), 'RUN_ACTIVE', 'Run supervisor is still alive; refusing recovery.');
    const results = [];
    for (const file of records) results.push(await cleanupWorkspace(path.join(journals, file)));
    for (const { file, record: r } of matches) {
      recoverApproval(profile.stateDirectory, r.planDigest);
      r.active = false;
      writeJSON(file, r);
    }
    print({ runId: o.run, cleanup: results });
    return results.every(r => r.removed) ? 0 : 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(
        JSON.stringify({
          error: error instanceof BenchError ? error.code : 'BENCH_FAILURE',
          message:
            error instanceof BenchError
              ? error.message
              : 'Bench operation failed; inspect private local setup without publishing raw diagnostics.'
        })
      );
      process.exitCode = error.exitCode ?? 1;
    });
