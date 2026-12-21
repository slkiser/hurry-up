import fs from 'node:fs';
import path from 'node:path';
import { check, directory, hash, noLinks, platform, readJSON, token, writeJSON } from './util.mjs';
import { credential } from './profile.mjs';
import { validateApproval } from './plan.mjs';
import { createWorkspace, cleanupWorkspace, recordPreparedLinks } from './workspace.mjs';
import { configureHost, inspectHost, prepareHost, nativePriceMap } from './hosts.mjs';
import { configureSafety } from './safety.mjs';
import { correlateTranscripts } from './transcripts.mjs';
import { bindRequestActivity, rootFinished, settlementScenario, waitForSettlement } from './continuations.mjs';
import { claimApproval } from './approval.mjs';
import {
  launch,
  setRunSignal,
  alive,
  descendantsOutlive,
  confinedCommand,
  loopbackDenied,
  hiddenCommand,
  storeDenied
} from './process.mjs';
import { gateway } from './gateway.mjs';
import { preparedCatalog } from './pricing.mjs';
import { initTask, evaluateTask } from './tasks.mjs';
import { unpackArchive, lifecycle, hydrateDependencies } from './package.mjs';
import {
  assess,
  assessmentInputs,
  correlateProduct,
  nativeEvents,
  redact,
  summarize,
  retainProvenance,
  outcomeObservations,
  pseudonymize
} from './evidence.mjs';
import { startSentinel } from './sentinel.mjs';
import { holdAwake, watchRunSuspension } from './awake.mjs';

function productObservations(status, root) {
  if (!status?.observationPath) return [];
  const file = path.resolve(status.observationPath),
    relative = path.relative(root, file);
  check(
    relative && !relative.startsWith('..') && !path.isAbsolute(relative),
    'OBSERVATION_PATH',
    'Product observations escaped the owned workspace.'
  );
  if (!fs.existsSync(file)) return [];
  noLinks(file);
  check(fs.statSync(file).size <= 16 * 1024 * 1024, 'OBSERVATION_SIZE', 'Product observation log exceeds bound.');
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}
// Functional cells pass on product behaviour alone; every other product or baseline cell also needs task success.
// immediate: a host cancelled at the limit may exit non-zero; that is expected once every stop was confirmed.
// A non-zero host exit is expected only where Hurry Up itself ended the work: immediate's confirmed cancellation, or stop-now's
// refused model request after the limit (judged by a passing no-expansion that records it).
// A bench watchdog kill censors the cell: with no other failed assertion (information-only ones aside) it is inconclusive, never
// a product failure, even though the killed host exits non-zero and the bench-watchdog assertion records the intervention.
export function cellStatus(session, { errorCode, processResult, evaluation }) {
  const functional = ['functional', 'currency'].includes(session.caseName);
  if (
    !errorCode &&
    processResult?.watchdog === true &&
    !evaluation.assertions?.some(
      a => a.outcome === 'failed' && a.id !== 'bench-watchdog' && a.applies !== 'info' && (functional || a.id !== 'task-tests')
    )
  )
    return 'inconclusive';
  const cancelled =
    functional &&
    ((session.mode === 'immediate' && evaluation.assertions?.some(a => a.id === 'targeted-stop' && a.outcome === 'passed')) ||
      (session.mode === 'stop-now' &&
        evaluation.assertions?.some(
          a => a.id === 'no-expansion' && a.outcome === 'passed' && a.facts?.events?.some(e => e.productEnded === true)
        )));
  return errorCode || (processResult?.code !== 0 && !cancelled) || evaluation.enforcement === 'failed'
    ? 'failed'
    : evaluation.enforcement === 'passed' && (functional || evaluation.taskSuccess)
      ? 'passed'
      : 'inconclusive';
}
export async function runPlan(plan, { profile, repo, approve, allowProviderTraffic = false, resume = false, onProgress = () => {} }) {
  validateApproval(plan, approve, allowProviderTraffic, { profile, repo });
  check(hash(platform()) === hash(plan.platform), 'PLATFORM_DRIFT', 'OS, architecture or Node runtime changed since planning.');
  const inspected = new Map();
  let preparedPrices = null;
  for (const s of plan.sessions) {
    if (!inspected.has(s.host)) inspected.set(s.host, await inspectHost(s.host, profile.hosts[s.host]));
    const actual = inspected.get(s.host);
    check(
      actual.status === 'available' && hash(actual) === hash(s.cli),
      'EXECUTABLE_DRIFT',
      'CLI version, help, launcher or implementation changed since consent.'
    );
  }
  const claim = claimApproval(profile.stateDirectory, plan.digest);
  try {
    // Resolve only the named credentials after approval and fingerprint checks, never during doctor/plan.
    const keys = new Map();
    for (const s of plan.sessions) if (!keys.has(s.route.id)) keys.set(s.route.id, credential(profile.routes[s.route.id]));
    const approvals = directory(path.join(profile.stateDirectory, 'approvals'));
    const approvalFile = path.join(approvals, plan.digest + '.json');
    let record;
    if (fs.existsSync(approvalFile)) {
      check(resume, 'APPROVAL_CONSUMED', 'Approval was consumed. Resume only unstarted sessions, or generate a new plan.');
      record = readJSON(approvalFile);
      check(record.planDigest === plan.digest && !record.active, 'RUN_ACTIVE', 'Existing run is active or requires recovery.');
    } else {
      check(!resume, 'RESUME_MISSING', 'No existing approved run.');
      record = {
        version: 1,
        id: 'run-' + token().slice(0, 20),
        planDigest: plan.digest,
        active: false,
        started: [],
        results: [],
        createdAt: new Date().toISOString()
      };
      writeJSON(approvalFile, record, true);
    }
    const reportDir = directory(path.join(profile.evidenceDirectory, record.id));
    writeJSON(
      path.join(reportDir, 'plan.json'),
      redact({
        digest: plan.digest,
        fixture: plan.fixture === true,
        rows: plan.rows,
        sessions: plan.sessions.map(({ id, scenario, settlementWaitMs }) => ({
          id,
          scenario,
          ...(settlementWaitMs === undefined ? {} : { settlementWaitMs })
        })),
        totals: plan.totals,
        platform: plan.platform,
        buildHash: plan.buildHash,
        archiveHash: plan.archiveHash
      })
    );
    record.active = true;
    record.owner = claim.owner;
    writeJSON(approvalFile, record);
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    const matrixTimer = setTimeout(abort, plan.limits.matrixWallMs);
    setRunSignal(controller.signal);
    // The run's wall clocks assume the computer stays awake (see awake.mjs).
    const awake = holdAwake();
    try {
      for (const session of plan.sessions) {
        if (record.started.includes(session.id)) continue;
        if (controller.signal.aborted) break;
        record.started.push(session.id);
        writeJSON(approvalFile, record);
        onProgress({ id: session.id, status: 'preparing' });
        const cellId = record.id + '-' + String(plan.sessions.indexOf(session) + 1);
        const cell = createWorkspace(profile.stateDirectory, cellId);
        let gate,
          safety,
          sentinel,
          status,
          taskResult,
          processResult,
          events = [],
          observations = [],
          sentinelResult,
          cleanup,
          errorCode,
          errorDetail,
          packed,
          confined = false,
          taskStoreHidden = false,
          pricing = null,
          suspended = null;
        try {
          const workspace = directory(path.join(cell.root, 'task'));
          const packageRoot = directory(path.join(cell.root, 'package'));
          packed = unpackArchive(profile.archive, packageRoot);
          hydrateDependencies(profile, packageRoot);
          const route = profile.routes[session.route.id];
          const host = profile.hosts[session.host],
            executable = profile.hosts[session.host].executable;
          await initTask(workspace, session.task, cell.env, profile.taskStore);
          // Fixture plans prepare real hosts too (Codex scratch-link journal, bound OpenCode plugin cache). Only an
          // unprepared OpenCode fixture skips it, so a fixture never installs plugin dependencies.
          if (!plan.fixture || session.host !== 'opencode' || session.hostDependencies)
            await prepareHost(session.host, executable, cell.env, { version: session.cli.version, taskStore: profile.taskStore });
          recordPreparedLinks(cell);
          gate = await gateway({
            route,
            nativeHost: session.host,
            continuation: session.scenario,
            settlementWaitMs: session.settlementWaitMs,
            bindActivity: binding =>
              settlementScenario(session.scenario) ? bindRequestActivity(productObservations(status, cell.root), binding) : null,
            rootClosure: binding => rootFinished(productObservations(status, cell.root), binding),
            secret: keys.get(session.route.id),
            limits: { ...profile.limits, concurrency: Math.max(1, session.childCeiling + 1) },
            beforeRequest: () => safety?.verify()
          });
          cell.listener(gate.port);
          const configured = configureHost(session.host, {
            env: cell.env,
            workspace,
            route,
            gateway: gate,
            limits: profile.limits,
            effort: host.effort,
            cli: session.cli,
            outerSandbox: plan.fixture === true && process.platform === 'darwin',
            continuation: session.scenario
          });
          safety = configureSafety(session.host, {
            env: cell.env,
            ceiling: session.childCeiling,
            fixture: plan.fixture === true
          });
          if (session.arm === 'product') {
            const pricingMap = path.join(cell.root, 'pricing-map.json');
            writeJSON(pricingMap, nativePriceMap(session.host, route, gate));
            status = await lifecycle(packageRoot, 'install', session, cell.env, workspace, {
              executable,
              pricingMap
            });
            check(status.registered, 'REGISTRATION_FAILED', 'Normal packaged installer did not register the product.', 1);
            // A plan with prepared prices seeds the installed product's own models.dev cache with the exact prepared catalog, live or
            // fixture alike: the product then snapshots the approved route's real models.dev entry through its normal pricing path
            // (native price map, category checks, tiers). Without prepared prices the product fetches models.dev itself, which a
            // confined fixture cannot reach, so its cost stays unknown and covered work is refused.
            if (session.price && status.observationPath) {
              const cache = path.join(path.dirname(path.dirname(path.resolve(status.observationPath))), 'pricing.json');
              check(
                !path.relative(cell.root, cache).startsWith('..'),
                'PRICE_CACHE',
                'The product pricing cache escaped the owned workspace.'
              );
              preparedPrices ??= preparedCatalog(profile);
              noLinks(cache);
              fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), data: preparedPrices }), { mode: 0o600 });
              pricing = { source: 'prepared-models.dev-catalog', catalogHash: session.price.catalogHash, identity: session.price.identity };
            } else pricing = { source: 'product-fetch' };
          }
          cell.journal.phase = 'installed';
          cell.save();
          if (session.sentinel) sentinel = await startSentinel(session.host, executable, cell, route, profile.limits, session.cli);
          cell.journal.phase = 'launched';
          cell.journal.startedAt = Date.now();
          cell.save();
          onProgress({ id: session.id, status: 'running' });
          const args = configured.stdin ? configured.args : [...configured.args, session.prompt];
          // Loopback fixtures on macOS: kernel-deny all network except this cell's gateway, checked before launch.
          // Elsewhere fixtures stay environment-only and report confined:false. Idle sentinels are not confined.
          // The trusted task store (held-out tests, reference patch, record, evaluator) is read-denied under that confinement,
          // and for live cells only with isolation.hideTaskStore (an extra sandbox-exec wrapper). Both are self-checked first.
          const hide = [profile.taskStore];
          if (plan.fixture === true && process.platform === 'darwin') {
            await loopbackDenied(gate.port, { cwd: workspace, env: cell.env });
            await storeDenied((e, a) => confinedCommand(gate.port, e, a, { hide }), profile.taskStore, { cwd: workspace, env: cell.env });
            confined = true;
            taskStoreHidden = true;
          } else if (plan.fixture !== true && plan.isolation?.hideTaskStore === true) {
            await storeDenied((e, a) => hiddenCommand(hide, e, a), profile.taskStore, { cwd: workspace, env: cell.env });
            taskStoreHidden = true;
          }
          const target = confined
            ? confinedCommand(gate.port, executable, args, { hide })
            : taskStoreHidden
              ? hiddenCommand(hide, executable, args)
              : { executable, args };
          // The pause watch covers the launched CLI's run and the settlement wait after it, the two intervals measured against
          // the cell's wall clock. Synchronous task setup and evaluator work can block the supervisor's timer for seconds
          // without pausing an agent or affecting its clock.
          let proc;
          ({ result: processResult, suspended } = await watchRunSuspension(async () => {
            proc = launch(target.executable, target.args, {
              cwd: workspace,
              env: cell.env,
              input: configured.stdin ? session.prompt : undefined,
              wallMs: Math.min(session.wallMs, profile.limits.matrixWallMs),
              maxBytes: 8 * 1024 * 1024,
              onSpawn: r => cell.process(r),
              onUpdate: () => cell.save(),
              signal: controller.signal
            });
            processResult = await proc.result;
            if (settlementScenario(session.scenario) && !processResult.watchdog) {
              const deadline = Math.min(processResult.process.started + session.wallMs, Date.now() + session.settlementWaitMs);
              await gate.settle(Math.max(0, deadline - Date.now()));
              await waitForSettlement(() => !processResult.process?.members?.some(alive), Math.max(0, deadline - Date.now()));
            }
            return processResult;
          }));
          processResult.cleanupIntervention = processResult.watchdog
            ? Boolean(processResult.process?.members?.some(alive))
            : await descendantsOutlive(processResult.process);
          await proc.stop();
          const transcripts =
            session.host === 'claude'
              ? correlateTranscripts(path.join(path.dirname(safety.file), 'transcripts'), cell.root, gate.observed, {
                  hostVersion: session.cli.version
                })
              : [];
          // Status is read-only; do not run another inference to inspect enforcement.
          if (session.arm === 'product' && !controller.signal.aborted)
            status = await lifecycle(packageRoot, 'status', session, cell.env, workspace, { executable });
          // Raw native session and provider call ids are hashed before correlation, so live facts and retained replays agree.
          observations = pseudonymize(productObservations(status, cell.root));
          const native = pseudonymize(safety ? (readJSON(safety.file).actions ?? []) : []);
          events = [
            ...transcripts,
            ...(safety && readJSON(safety.file).ready
              ? [{ kind: 'native-action-coverage', trusted: true, source: 'loaded-native-bench-observer', host: session.host }]
              : []),
            ...native,
            ...nativeEvents(session.host, processResult.stdout),
            ...correlateProduct(observations, pseudonymize(gate.observed), session, {
              ...status,
              processExited: processResult.code !== null && !processResult.watchdog && !processResult.cleanupIntervention,
              native
            })
          ];
          if (sentinel) sentinelResult = await sentinel.observe();
          // End all agent processes before giving the trusted evaluator its held-out material.
          await proc.stop();
          cell.journal.phase = 'evaluating';
          cell.save();
          if (!controller.signal.aborted) taskResult = await evaluateTask(session.task, workspace, profile.taskStore, cell.env);
          events.push(...outcomeObservations(session, gate.observed, events, taskResult, processResult));
          if (session.arm === 'product' && !controller.signal.aborted)
            await lifecycle(packageRoot, 'uninstall', session, cell.env, workspace, { executable });
        } catch (e) {
          errorCode = e.code ?? 'CELL_FAILURE';
          errorDetail = e.detail;
        } finally {
          const provenance = retainProvenance({
            observations,
            events,
            gatewayEvents: gate?.observed ?? [],
            benchSafety: safety ? readJSON(safety.file) : undefined
          });
          writeJSON(path.join(reportDir, session.id + '.observations.json'), {
            version: 1,
            planDigest: plan.digest,
            sessionId: session.id,
            ...provenance
          });
          try {
            await sentinel?.close();
            await gate?.close();
            if (session.host === 'codex') recordPreparedLinks(cell, { codexScratchOnly: true });
            cell.journal.phase = 'cleaning';
            cell.save();
            cleanup = await cleanupWorkspace(cell.recordPath, { forceCurrent: true, retain: profile.cleanup.retainWorkspace });
          } catch (e) {
            errorCode = e.code ?? 'CLEANUP_FAILURE';
            cleanup = { removed: false, processesStopped: false, listenersClosed: false, error: errorCode };
          }
        }
        const level = plan.fixture ? 'contract-fixture' : gate?.attempts ? 'provider-backed' : 'installed-cli';
        const evaluation = assess(session, {
          registered: status?.registered ?? false,
          loaded: status?.loaded ?? false,
          events,
          gatewayEvents: gate?.observed ?? [],
          taskResult,
          processResult,
          cleanup,
          level,
          sentinel: sentinelResult,
          suspended
        });
        const provenanceFile = path.join(reportDir, session.id + '.observations.json');
        const result = redact(
          {
            assessment: assessmentInputs(session),
            productBuildHash: status?.productBuildHash,
            productConfigHash: status?.productConfigHash,
            provenance: { file: session.id + '.observations.json', sha256: hash(fs.readFileSync(provenanceFile)) },
            id: session.id,
            cellId,
            host: session.host,
            topology: session.topology,
            task: session.task,
            activation: session.activation,
            mode: session.mode,
            constraint: session.constraint,
            caseName: session.caseName,
            scenario: session.scenario,
            ...(session.settlementWaitMs === undefined ? {} : { settlementWaitMs: session.settlementWaitMs }),
            arm: session.arm,
            scope: session.scope,
            level,
            status: cellStatus(session, { errorCode, processResult, evaluation }),
            ...(pricing ? { pricing } : {}),
            errorCode: errorCode ?? null,
            ...(errorDetail ? { errorDetail } : {}),
            buildHash: plan.buildHash,
            archiveHash: packed?.sha256 ?? plan.archiveHash,
            configHash: plan.profileHash,
            cliVersion: session.cli.version,
            platform: plan.platform,
            taskBase: session.taskHash,
            routeFingerprint: session.route.fingerprint,
            protocol: session.route.protocol,
            requestedModelHash: hash(session.route.model),
            resolvedModelHash: hash(session.route.resolvedModel),
            promptHash: session.promptHash,
            confined,
            taskStoreHidden,
            startedAt: cell.journal.startedAt ?? null,
            cleanStart: true,
            watchdog: processResult?.watchdog ?? false,
            suspended,
            ...evaluation
          },
          { secrets: [...keys.values()], paths: [cell.root, profile.stateDirectory, profile.evidenceDirectory, profile.taskStore] }
        );
        record.results.push(result);
        writeJSON(approvalFile, record);
        writeJSON(path.join(reportDir, session.id + '.json'), result);
        writeJSON(path.join(reportDir, 'report.json'), summarize(plan, record.results));
        onProgress({ id: session.id, status: result.status });
        if (!cleanup?.removed && !profile.cleanup.retainWorkspace) break;
      }
    } finally {
      awake.release();
      clearTimeout(matrixTimer);
      setRunSignal(undefined);
      process.removeListener('SIGINT', abort);
      process.removeListener('SIGTERM', abort);
      keys.clear();
      record.active = false;
      record.interrupted = controller.signal.aborted;
      writeJSON(approvalFile, record);
    }
    const report = summarize(plan, record.results);
    report.runId = record.id;
    report.interrupted = record.interrupted;
    if (record.interrupted) report.exitCode = 130;
    writeJSON(path.join(reportDir, 'report.json'), report);
    const calibrationRecords = record.results.map(r => {
      const s = plan.sessions.find(s => s.id === r.id);
      return {
        host: r.host,
        topology: r.topology,
        task: r.task,
        version: r.cliVersion,
        routeHash: r.routeFingerprint,
        effort: s.effort,
        arm: r.arm,
        level: r.level,
        cleanStart: r.cleanStart,
        sessionId: record.id + '/' + r.id,
        taskPassed: r.taskSuccess,
        durationMs: r.measurements.durationMs,
        censored: r.watchdog,
        planDigest: plan.digest,
        taskHash: s.taskHash
      };
    });
    writeJSON(path.join(reportDir, 'calibration.json'), { version: 1, records: calibrationRecords });
    return report;
  } finally {
    claim.release();
  }
}
