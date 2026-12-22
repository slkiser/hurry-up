#!/usr/bin/env node
// Real installed CLIs through the generic bench plan -> run path against scripted local
// fake providers. Contract-fixture evidence only: no provider, profile credential or
// upstream inference. On macOS each CLI is kernel-confined to its cell gateway.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, external, hash, readJSON, writeJSON, directory } from '../../bench/util.mjs';
import { HOSTS, TOPOLOGIES, validateProfile } from '../../bench/profile.mjs';
import { benchLocalExecutable, hostProtocols, inspectHost, prepareHostCache } from '../../bench/hosts.mjs';
import { contract } from '../../integrations/registry.mjs';
import { CURRENT_CLI_PINS } from './install-bench-clis.mjs';
import { createPlan, planDigest, savePlan } from '../../bench/plan.mjs';
import { runPlan } from '../../bench/run.mjs';
import { preparePackage } from '../../bench/package.mjs';
import { preparePrices } from '../../bench/pricing.mjs';
import { prepareTask, manifest, BENCHMARK_TASKS } from '../../bench/tasks.mjs';
import { environment } from '../../bench/workspace.mjs';
import { fakeProvider } from '../../bench/fake-provider.mjs';
import { planRunScript, FIXTURE_BEHAVIOURS } from '../../bench/fixture-script.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CREDENTIAL = 'HURRYUP_FIXTURE_UPSTREAM_KEY';
export const EXPECTED = Object.freeze(Object.fromEntries(HOSTS.map(host => [host, CURRENT_CLI_PINS[host]])));
const PROTOCOL = { codex: 'responses', claude: 'messages' };
export function summarizeCell(result, evidenceDir) {
  const proof = readJSON(path.join(evidenceDir, result.provenance.file)),
    requests = proof.gateway.filter(g => g.kind === 'request'),
    safety = proof.benchSafety ?? {};
  const grade = result.assertions.find(x => x.id === 'task-tests')?.facts ?? {};
  return {
    id: result.id,
    host: result.host,
    topology: result.topology,
    task: result.task,
    caseName: result.caseName,
    arm: result.arm,
    cliVersion: result.cliVersion,
    status: result.status,
    level: result.level,
    confined: result.confined,
    taskStoreHidden: result.taskStoreHidden,
    errorCode: result.errorCode,
    grade: {
      evaluator: grade.evaluator ?? grade.protocol ?? null,
      os: grade.os ?? null,
      completed: grade.completed ?? null,
      fixed: grade.fixed ?? grade.pass ?? null,
      total: grade.total ?? null,
      regressions: grade.regressions ?? null,
      regressionTotal: grade.regressionTotal ?? null,
      missing: grade.missing ?? null,
      scopePassed: result.assertions.find(x => x.id === 'task-scope')?.facts?.passed ?? null
    },
    enforcement: result.enforcement,
    taskSuccess: result.taskSuccess,
    requests: requests.length,
    boundParticipants: new Set(requests.filter(g => g.trusted === true && g.participant).map(g => g.participant)).size,
    unboundRequests: requests.filter(g => g.trusted !== true).length,
    guardRejections: proof.gateway.filter(g => g.kind === 'guard-rejection').map(g => g.code),
    productAttach: proof.product.filter(r => r.kind === 'attach').length,
    nativeAttachObserved: (safety.actions ?? []).filter(x => x.kind === 'native-attach').length,
    committedBudgetRoots: new Set(
      proof.product.filter(r => r.kind === 'activation' && r.decisionKind === 'budget' && r.active === true).map(r => r.root)
    ).size,
    delegationDenied: proof.product.filter(r => r.kind === 'boundary' && r.policy?.work === 'delegate' && r.allow === false).length,
    reminders: result.measurements.reminders,
    postLimitReminders: result.measurements.postLimitReminders,
    admission: { used: safety.used ?? null, ceiling: safety.ceiling ?? null, ready: safety.ready ?? null },
    cleanup: result.measurements.cleanup,
    assertions: Object.fromEntries(result.assertions.map(x => [x.id, x.outcome])),
    ...(result.functional
      ? {
          functional: result.functional,
          pricing: result.pricing ?? null,
          costAccounting: result.assertions.find(x => x.id === 'cost-accounting')?.facts ?? null,
          committed: result.assertions.find(x => x.id === 'activation')?.facts?.committed ?? null
        }
      : {})
  };
}
// suite 'benchmark' runs the pinned benchmark task (default sympy__sympy-24661); suite 'functional' runs one product cell per row
// on that task under a combined time-or-cost limit (--budget-ms, --cost-usd) and grades product behaviour only. Its task store must already be prepared
// (bench tasks prepare --allow-downloads); here it is only re-validated offline, so downloads stay limited to packages.
// pricesCatalog: an already downloaded models.dev api.json. Every route's native fixture model is then priced as modelsDev (default
// openai/gpt-5.6-sol) through the same path a live run uses: prepared prices bound into the plan, the product's cache seeded with
// the exact catalog, the native price map and the product's own snapshot rules. Without it a functional plan is blocked.
// versions: another checked version for a host, run from its own executable.
export async function runPlanFixture({
  archive,
  output,
  hosts = HOSTS,
  topologies = TOPOLOGIES,
  allowDownloads = false,
  executables = {},
  versions = {},
  suite = 'smoke',
  task,
  taskStore,
  budgetMs,
  costUSD,
  modes,
  behaviour = 'answer',
  pricesCatalog,
  modelsDev = 'openai/gpt-5.6-sol',
  protocols = {},
  onProgress = () => {}
}) {
  check(
    FIXTURE_BEHAVIOURS.includes(behaviour) && (behaviour === 'answer' || suite === 'functional'),
    'ARGUMENT',
    '--fixture-behaviour is answer, work or expand (work/expand: functional suite only).',
    64
  );
  check(['smoke', 'benchmark', 'functional'].includes(suite), 'ARGUMENT', 'Fixture suites are smoke, benchmark and functional.', 64);
  check(costUSD === undefined || suite === 'functional', 'ARGUMENT', '--cost-usd applies only to the functional suite.', 64);
  const benchmark = suite === 'benchmark' || suite === 'functional',
    taskId = task ?? (benchmark ? BENCHMARK_TASKS[0] : 'lightweight');
  check(
    benchmark ? BENCHMARK_TASKS.includes(taskId) : taskId === 'lightweight',
    'ARGUMENT',
    'Task does not belong to the selected fixture suite.',
    64
  );
  check(
    taskStore === undefined || (benchmark && typeof taskStore === 'string' && path.isAbsolute(taskStore)),
    'ARGUMENT',
    '--task-store is an absolute path for the benchmark suite.',
    64
  );
  // executables may override each isolated bench executable; executables.pi is the single-root Pi.
  check(
    hosts.length &&
      hosts.every(h => HOSTS.includes(h)) &&
      new Set(hosts).size === hosts.length &&
      topologies.length &&
      topologies.every(t => TOPOLOGIES.includes(t)),
    'ARGUMENT',
    'Select known, unique hosts and topologies.',
    64
  );
  check(pricesCatalog === undefined || /^[\w.-]+\/[\w.:-]+$/.test(modelsDev), 'ARGUMENT', '--models-dev is provider/model.', 64);
  check(
    Object.entries(versions).every(([h, v]) => hosts.includes(h) && contract(h).versions.includes(v)),
    'ARGUMENT',
    '--<host>-version names a selected host and one of its checked versions.',
    64
  );
  const expected = { ...EXPECTED, ...versions };
  check(
    Object.entries(protocols).every(([h, p]) => hosts.includes(h) && hostProtocols(h).includes(p)),
    'ARGUMENT',
    '--protocol overrides name a selected host and a protocol it speaks.',
    64
  );
  for (const file of [archive, output, ...(taskStore ? [taskStore] : []), ...(pricesCatalog ? [pricesCatalog] : [])]) {
    check(typeof file === 'string' && path.isAbsolute(file), 'ARGUMENT', 'Paths must be absolute.', 64);
    external(file, REPO);
  }
  check(!fs.existsSync(output) || fs.readdirSync(output).length === 0, 'OUTPUT_EXISTS', 'Use a new empty external output directory.', 64);
  directory(output);
  const upstreams = {};
  const old = process.env[CREDENTIAL];
  try {
    const protocolOf = host => protocols[host] ?? PROTOCOL[host] ?? 'chat-completions',
      priced = pricesCatalog ? (([provider, ...model]) => ({ provider, model: model.join('/') }))(modelsDev.split('/')) : null;
    for (const host of hosts)
      upstreams[host] = await fakeProvider({
        protocol: protocolOf(host),
        model: 'fixture-model',
        script: planRunScript(host, { behaviour })
      });
    const hostConfig = Object.fromEntries(
      hosts.map(host => {
        const executable = executables[host] ?? benchLocalExecutable(host);
        check(executable, 'EXECUTABLE', `No ${host} executable in the pinned bench directory.`, 64);
        return [
          host,
          {
            executable,
            expectedVersion: expected[host],
            route: host
          }
        ];
      })
    );
    const routes = Object.fromEntries(
      hosts.map(host => {
        const model = 'fixture-model';
        return [
          host,
          {
            baseURL: upstreams[host].baseURL,
            protocol: protocolOf(host),
            model,
            resolvedModel: model,
            modelsDev: priced ?? { provider: 'fixture', model },
            credential: { env: CREDENTIAL },
            upstreamRetries: 'none',
            accountSwitching: 'disabled',
            estimatedUSD: null
          }
        ];
      })
    );
    const cells = hosts.length * topologies.length * (suite === 'functional' ? 1 : benchmark ? 2 : 3);
    const profile = {
      version: 1,
      stateDirectory: path.join(output, 'state'),
      evidenceDirectory: path.join(output, 'evidence'),
      taskStore: taskStore ?? path.join(output, 'tasks'),
      archive,
      hosts: hostConfig,
      routes,
      limits: {
        requestsPerCell: 16,
        maxOutputTokens: 512,
        cellWallMs: 120000,
        matrixWallMs: Math.min(86400000, cells * 240000),
        streamWallMs: 15000,
        maxResponseBytes: 1048576,
        maxRequestBytes: 8388608,
        children: 1,
        retries: 0,
        concurrency: 1
      },
      isolation: { mode: 'environment', acknowledgeUnconfined: true },
      cleanup: { retainWorkspace: false }
    };
    // Fixture prices live beside this output, never in the shared task store another profile's plan may have bound.
    if (pricesCatalog) profile.priceStore = path.join(output, 'prices');
    validateProfile(profile, REPO);
    const profilePath = path.join(output, 'profile.private.json');
    writeJSON(profilePath, profile, true);
    if (pricesCatalog)
      try {
        await preparePrices(profile, { catalogPath: pricesCatalog });
      } catch (e) {
        return { blocked: true, code: e.code ?? 'PRICE_PREPARATION', step: 'price preparation' };
      }
    const env = environment(directory(path.join(profile.taskStore, 'setup-environment')));
    const blocked = (code, extra) => {
      const blocker = { blocked: true, code, allowDownloads, ...extra };
      writeJSON(path.join(output, 'blocker.json'), blocker, true);
      return blocker;
    };
    // Registry downloads, when allowed, are limited to package and host dependency preparation.
    try {
      await preparePackage(profile, env, { allowDownloads });
    } catch (e) {
      return blocked(e.code ?? 'PACKAGE_PREPARATION', { step: 'package preparation' });
    }
    const inventory = [];
    for (const host of hosts) inventory.push(await inspectHost(host, profile.hosts[host]));
    if (hosts.includes('opencode') && inventory.find(x => x.host === 'opencode').features?.nativeAdmission)
      try {
        await prepareHostCache(profile, env, { allowDownloads });
      } catch (e) {
        return blocked(e.code ?? 'HOST_PREPARATION', { step: 'OpenCode host dependency preparation' });
      }
    // A store validated for the current manifest is reused as is: offline re-preparation of a store that keeps only the
    // reference hash must re-read the dataset, fails closed, and would first discard the valid receipt. Grading re-checks the
    // interpreter and export digests (EVALUATOR_DRIFT, EXPORT_DRIFT) against that receipt.
    const receipt = path.join(profile.taskStore, taskId, 'prepared.json'),
      validated =
        benchmark &&
        fs.existsSync(receipt) &&
        (r => r.validated === true && r.referenceRetained === false && r.manifestHash === hash(manifest(taskId)))(readJSON(receipt));
    if (!validated)
      try {
        await prepareTask(taskId, profile.taskStore, env, { allowDownloads: false });
      } catch (e) {
        return blocked(e.code ?? 'TASK_PREPARATION', { step: 'offline task preparation', task: taskId });
      }
    onProgress({ phase: 'prepared', task: taskId, reused: validated });
    const plan = createPlan({
      profile,
      profilePath,
      repo: REPO,
      inventory,
      suite,
      hosts: hosts.join(','),
      topologies: topologies.join(','),
      tasks: taskId,
      fixture: true,
      ...(benchmark && budgetMs !== undefined ? { budgetMs } : {}),
      ...(costUSD !== undefined ? { costUSD } : {}),
      ...(modes !== undefined ? { modes } : {})
    });
    check(
      Object.values(profile.routes).every(r => new URL(r.baseURL).hostname === '127.0.0.1'),
      'FIXTURE_ROUTE',
      'Fixture plans may use only loopback endpoints.'
    );
    plan.fixture = true;
    plan.digest = planDigest(plan);
    savePlan(path.join(output, 'plan.json'), plan);
    const blockers = [...new Set(plan.sessions.flatMap(s => s.blockers))];
    if (blockers.length)
      return blocked('PLAN_BLOCKED', {
        blockers,
        rows: plan.rows
          .filter(r => r.selected)
          .map(({ host, topology, status }) => ({
            host,
            topology,
            status,
            blockers: [...new Set(plan.sessions.filter(s => s.host === host && s.topology === topology).flatMap(s => s.blockers))]
          })),
        inventory: inventory.map(({ host, topology, status, version }) => ({ host, topology, status, version }))
      });
    process.env[CREDENTIAL] = 'loopback-fixture-dummy';
    const report = await runPlan(plan, { profile, repo: REPO, approve: plan.digest, allowProviderTraffic: true, onProgress });
    const evidenceDir = path.join(profile.evidenceDirectory, report.runId);
    const summary = {
      version: 1,
      evidence: 'contract-fixture real-CLI loopback fake-endpoint; not provider-backed',
      providerBacked: false,
      externalInference: false,
      fixtureBehaviour: behaviour,
      planDigest: plan.digest,
      runId: report.runId,
      archiveSha256: hash(fs.readFileSync(archive)),
      upstreamFixtureRequests: Object.fromEntries(hosts.map(h => [h, upstreams[h].requests.length])),
      rows: report.rows.filter(r => r.selected),
      cells: report.results.map(r => summarizeCell(r, evidenceDir))
    };
    writeJSON(path.join(output, 'report.json'), summary, true);
    return summary;
  } finally {
    if (old === undefined) delete process.env[CREDENTIAL];
    else process.env[CREDENTIAL] = old;
    for (const u of Object.values(upstreams)) await u.close();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2),
    o = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]?.slice(2);
    check(argv[i]?.startsWith('--') && !Object.hasOwn(o, key), 'ARGUMENT', 'Expected unique --name value options.', 64);
    if (key === 'allow-downloads') {
      o[key] = true;
      continue;
    }
    check(argv[i + 1] && !argv[i + 1].startsWith('--'), 'ARGUMENT', 'Option requires a value.', 64);
    o[key] = argv[++i];
  }
  for (const k of Object.keys(o))
    check(
      [
        'archive',
        'output',
        'hosts',
        'topologies',
        'allow-downloads',
        'suite',
        'task',
        'task-store',
        'budget-ms',
        'cost-usd',
        'fixture-behaviour',
        'modes',
        'prices-catalog',
        'models-dev',
        'protocols',
        'pi-single-executable',
        ...HOSTS.filter(h => h !== 'pi').flatMap(h => [h + '-executable', h + '-version']),
        'pi-version'
      ].includes(k),
      'ARGUMENT',
      'Unknown option.',
      64
    );
  const list = (v, all) => (!v || v === 'all' ? all : v.split(','));
  runPlanFixture({
    archive: o.archive,
    output: o.output,
    hosts: list(o.hosts, HOSTS),
    topologies: list(o.topologies, TOPOLOGIES),
    allowDownloads: o['allow-downloads'] === true,
    executables: {
      ...Object.fromEntries(HOSTS.filter(h => h !== 'pi' && o[h + '-executable']).map(h => [h, o[h + '-executable']])),
      ...(o['pi-single-executable'] ? { pi: o['pi-single-executable'] } : {})
    },
    versions: Object.fromEntries(HOSTS.filter(h => o[h + '-version']).map(h => [h, o[h + '-version']])),
    suite: o.suite ?? 'smoke',
    task: o.task,
    taskStore: o['task-store'],
    budgetMs: o['budget-ms'] === undefined ? undefined : Number(o['budget-ms']),
    costUSD: o['cost-usd'],
    modes: o.modes,
    behaviour: o['fixture-behaviour'],
    pricesCatalog: o['prices-catalog'],
    ...(o['models-dev'] ? { modelsDev: o['models-dev'] } : {}),
    protocols: o.protocols ? Object.fromEntries(o.protocols.split(',').map(x => x.split('='))) : {},
    onProgress: e => console.error(JSON.stringify(e))
  })
    .then(r => {
      console.log(JSON.stringify(r, null, 2));
      process.exitCode = r.blocked ? 2 : r.cells.every(c => c.cleanup?.removed) ? 0 : 1;
    })
    .catch(e => {
      console.error(JSON.stringify({ ok: false, code: e.code ?? 'FIXTURE_FAILURE', message: e.message }));
      process.exitCode = e.exitCode ?? 1;
    });
}
