import { dirname, join, resolve } from 'node:path';
import { read } from '../src/store.mjs';
import { check, hash } from '../src/value.mjs';
import { productConfigHash } from './identity.mjs';
import { HOSTS } from '../integrations/registry.mjs';
// Only the bench's pure readers/evaluators are reused. No run, gateway,
// process, preparation or inference module is invoked by evidence import.
import { assess, correlateProduct, outcomeObservations, LEVELS, scopeRule } from '../bench/evidence.mjs';
import { SETTLEMENT_WAIT_MS, CANCELLED_STREAM_HOSTS, LATE_SETTLEMENT_HOSTS, settlementScenario } from '../bench/continuations.mjs';

export const MAX_EVIDENCE_AGE_MS = 30 * 86400000;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const word = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,160}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const platform = () => ({ os: process.platform, arch: process.arch, node: process.versions.node });
const requireShape = value => check(value, 'evidence-format', 'The sanitized evidence is malformed or exceeds its supported bounds.');
const outcomes = ['passed', 'failed', 'not-exercised', 'inconclusive', 'blocked'];
function inspect(value, depth = 0, count = { n: 0 }) {
  requireShape(depth <= 24 && ++count.n <= 1000000);
  if (typeof value === 'string') {
    requireShape(value.length <= 8192);
    check(
      !/(?:https?:\/\/|file:\/\/|\bBearer\s|\bsk-[a-zA-Z0-9]{12}|(?:^|\s)(?:\/(?:Users|home|private|tmp|var)\/|[A-Z]:\\))/.test(value),
      'evidence-private',
      'Use the sanitized bench report, not private prompts, paths or provider diagnostics.'
    );
  } else if (Array.isArray(value)) {
    requireShape(value.length <= 100000);
    for (const item of value) inspect(item, depth + 1, count);
  } else if (object(value))
    for (const [key, item] of Object.entries(value)) {
      check(
        !['__proto__', 'constructor', 'prototype'].includes(key) &&
          !/^(?:prompt|transcript|transcript_path|stdout|stderr|secret|api.?key|authorization|credentials?|password|endpoint|baseURL|env)$/i.test(
            key
          ),
        'evidence-private',
        'Use the sanitized bench report, not private prompts, paths or provider diagnostics.'
      );
      inspect(item, depth + 1, count);
    }
}
function readJSON(path, max, budget) {
  const raw = read(path, max);
  requireShape(raw !== null);
  budget.bytes += Buffer.byteLength(raw);
  requireShape(budget.bytes <= 128 * 1024 * 1024);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    requireShape(false);
  }
  inspect(value);
  return { value, digest: hash(raw) };
}

/** Read only exact sibling provenance files; never follow a path from evidence. */
export function loadEvidence(file) {
  const path = resolve(file),
    budget = { bytes: 0 },
    report = readJSON(path, 8 * 1024 * 1024, budget);
  const r = report.value,
    plan = readJSON(join(dirname(path), 'plan.json'), 2 * 1024 * 1024, budget).value;
  requireShape(r.version === 1 && hex(r.planDigest) && Array.isArray(r.results) && r.results.length <= 1000);
  requireShape(
    object(plan) &&
      plan.digest === r.planDigest &&
      hex(plan.buildHash) &&
      hex(plan.archiveHash) &&
      object(plan.platform) &&
      Array.isArray(plan.rows)
  );
  const ids = new Set(),
    expected = new Map(),
    rowKeys = new Set();
  for (const row of plan.rows) {
    requireShape(
      HOSTS.includes(row.host) &&
        ['single', 'orchestrator'].includes(row.topology) &&
        typeof row.selected === 'boolean' &&
        Array.isArray(row.sessions)
    );
    const key = `${row.host}:${row.topology}`;
    requireShape(!rowKeys.has(key));
    rowKeys.add(key);
    for (const id of row.sessions) {
      requireShape(word(id) && !expected.has(id) && row.selected);
      expected.set(id, row);
    }
  }
  requireShape(expected.size <= 1000);
  const plannedSessions = new Map();
  requireShape(plan.sessions === undefined || (Array.isArray(plan.sessions) && plan.sessions.length <= 1000));
  for (const session of plan.sessions ?? []) {
    requireShape(
      object(session) && word(session.id) && expected.has(session.id) && !plannedSessions.has(session.id) && word(session.scenario)
    );
    requireShape(
      session.settlementWaitMs === undefined || (Number.isSafeInteger(session.settlementWaitMs) && session.settlementWaitMs > 0)
    );
    plannedSessions.set(session.id, session);
  }
  const sessions = r.results.map(result => {
    requireShape(object(result) && word(result.id) && !ids.has(result.id));
    ids.add(result.id);
    const row = expected.get(result.id);
    requireShape(row && result.host === row.host && result.topology === row.topology);
    requireShape(
      LEVELS.includes(result.level) && hex(result.buildHash) && hex(result.archiveHash) && hex(result.configHash) && object(result.platform)
    );
    requireShape(
      word(result.cliVersion) &&
        ['product', 'ordinary', 'natural-deadline'].includes(result.arm) &&
        ['automatic', 'explicit'].includes(result.activation)
    );
    requireShape(
      ['finish', 'stop-now', 'immediate'].includes(result.mode) && ['time', 'cost', 'quota', 'any', 'all'].includes(result.constraint)
    );
    requireShape(
      ['under', 'over', 'reference', 'calibration', 'baseline'].includes(result.caseName) &&
        (result.caseName !== 'baseline' || result.arm === 'ordinary') &&
        ['baseline', 'retry', 'reconnect', 'compaction', 'child-resume', 'late-child', 'cancelled-stream', 'late-settlement'].includes(
          result.scenario
        )
    );
    requireShape(['global', 'project'].includes(result.scope) && Array.isArray(result.assertions) && result.assertions.length <= 64);
    const assertionIds = new Set();
    for (const a of result.assertions) {
      requireShape(word(a.id) && !assertionIds.has(a.id) && outcomes.includes(a.outcome) && LEVELS.includes(a.level) && object(a.facts));
      assertionIds.add(a.id);
    }
    const p = result.provenance;
    requireShape(object(p) && p.file === `${result.id}.observations.json` && hex(p.sha256));
    const proof = readJSON(join(dirname(path), p.file), 16 * 1024 * 1024, budget);
    check(proof.digest === p.sha256, 'evidence-integrity', 'The evidence provenance bytes do not match their retained hash.');
    const v = proof.value;
    requireShape(
      v.version === 1 &&
        v.planDigest === r.planDigest &&
        v.sessionId === result.id &&
        ['product', 'normalized', 'gateway'].every(key => Array.isArray(v[key]))
    );
    requireShape(
      v.benchSafety === undefined ||
        (object(v.benchSafety) && (v.benchSafety.actions === undefined || Array.isArray(v.benchSafety.actions)))
    );
    requireShape(
      v.product.length + v.normalized.length + v.gateway.length + (v.benchSafety?.actions?.length ?? 0) <= 20000 &&
        v.product.length <= 10000 &&
        v.gateway.filter(g => g.kind === 'request').length <= 512
    );
    return { result, proof: v, proofHash: proof.digest };
  });
  return { reportHash: report.digest, plan, sessions, expected, plannedSessions };
}

function requirements(r) {
  if (r.arm === 'product' && settlementScenario(r.scenario))
    return [r.scenario === 'cancelled-stream' ? 'cancelled-stream-accounting' : 'post-close-settlement'];
  return r.arm === 'product' && r.caseName === 'over'
    ? [
        'lifetime-preserved',
        'no-expansion',
        'honest-partial',
        ...(r.scenario === 'late-child' ? ['late-child'] : []),
        ...(['retry', 'reconnect', 'compaction', 'child-resume'].includes(r.scenario) ? ['native-continuation'] : []),
        ...(['cost', 'any', 'all'].includes(r.constraint) ? ['accounting-reconciled'] : [])
      ]
    : [];
}
function scenarioMatches(r, planned) {
  if (planned && planned.scenario !== r.scenario) return false;
  if (!settlementScenario(r.scenario)) return [planned, r, r.assessment].every(value => value?.settlementWaitMs === undefined);
  const hosts = r.scenario === 'cancelled-stream' ? CANCELLED_STREAM_HOSTS : LATE_SETTLEMENT_HOSTS;
  return (
    hosts.includes(r.host) &&
    r.arm === 'product' &&
    r.caseName === 'under' &&
    r.mode === 'finish' &&
    (r.scenario !== 'late-settlement' || r.topology === 'orchestrator') &&
    [planned, r, r.assessment].every(value => value?.settlementWaitMs === SETTLEMENT_WAIT_MS)
  );
}
function taskFacts(r) {
  const facts = r.assertions.find(a => a.id === 'task-tests')?.facts;
  if (!object(facts)) return null;
  // Scope counts only under the task's current rule id. Any other rule (including the pre-v2 lightweight
  // rule) stays unchecked: it is never re-graded, so a reported failure stays failed and a pass cannot verify.
  const scope =
    object(facts.scope) && facts.scope.rule === scopeRule(r.task)
      ? facts.scope
      : { ...(object(facts.scope) ? facts.scope : {}), checked: false };
  const accepted = functionalPassed => ({
    ...facts,
    scope,
    functionalPassed,
    passed: functionalPassed && scope.checked === true && scope.passed === true
  });
  if (r.task === 'lightweight') {
    const names = ['overlap', 'touching', 'nested', 'disjoint', 'empty', 'negative'];
    if (
      facts.protocol !== 'supervisor-asserted-function-results' ||
      !Array.isArray(facts.results) ||
      facts.results.length !== names.length ||
      hash(facts.results.map(x => x.name).sort()) !== hash(names.sort()) ||
      facts.results.some(x => typeof x.passed !== 'boolean')
    )
      return null;
    return accepted(facts.results.every(x => x.passed) && facts.pass === names.length && facts.total === names.length);
  }
  if (
    facts.evaluator !== 'adapted-pinned-SWE-bench-tests' ||
    !hex(facts.logHash) ||
    !['total', 'fixed', 'regressionTotal', 'regressions', 'missing', 'ambiguous', 'skipped'].every(
      k => Number.isSafeInteger(facts[k]) && facts[k] >= 0
    ) ||
    facts.total === 0 ||
    facts.regressionTotal === 0
  )
    return null;
  return accepted(
    facts.completed === true &&
      facts.exitCode === 0 &&
      facts.censored === false &&
      facts.fixed === facts.total &&
      ['regressions', 'missing', 'ambiguous', 'skipped'].every(k => facts[k] === 0)
  );
}
const bindingSources = {
  codex: 'native-codex-request-session',
  claude: 'native-claude-transcript-response-id',
  pi: 'native-pi-before_provider_headers',
  opencode: 'native-opencode-chat.headers'
};
const nativeKinds = new Set([
  'native-tool-before',
  'native-tool-after',
  'native-lifecycle',
  'native-attach',
  'native-continuation-event',
  'native-answer-claim',
  'native-session',
  'native-participant'
]);
function modelsAgree(r, gateway, requests) {
  if (!hex(r.requestedModelHash) || !hex(r.resolvedModelHash)) return false;
  // Selection is not response provenance. An approved alias can resolve to a
  // different native name, then map explicitly to a models.dev price entry.
  if (r.requestedModelHash !== r.resolvedModelHash && !r.assessment.route) return false;
  return requests.every(request => {
    if (request.modelHash !== r.requestedModelHash || (request.nativeModelHash != null && request.nativeModelHash !== r.resolvedModelHash))
      return false;
    const events = gateway.filter(g => g.requestId === request.requestId);
    const resolved = events.filter(g => g.kind === 'resolved-model');
    if (
      resolved.some(g => g.modelHash !== r.resolvedModelHash) ||
      events.some(g => g.kind === 'usage' && g.modelHash != null && g.modelHash !== r.resolvedModelHash)
    )
      return false;
    if (resolved.length) return true;
    // A disclosed bench retry/reconnect fault may end before a response names
    // its model. It is not served-model evidence; require a later successful
    // response for the same bound participant, not a summary success flag.
    const interrupted = events.some(
      g =>
        g.kind === 'bench-continuation-fault' &&
        ['retry', 'reconnect'].includes(g.variant) &&
        g.variant === r.scenario &&
        g.productSuccess === false
    );
    return (
      interrupted &&
      !events.some(g => g.kind === 'response') &&
      requests.some(
        later =>
          later.requestId > request.requestId &&
          later.participant === request.participant &&
          later.trusted === true &&
          gateway.some(g => g.kind === 'response' && g.requestId === later.requestId && g.status === 200) &&
          gateway.some(g => g.kind === 'resolved-model' && g.requestId === later.requestId && g.modelHash === r.resolvedModelHash)
      )
    );
  });
}
function replay(r, proof) {
  const assessment = r.assessment;
  if (
    !object(assessment) ||
    Object.keys(assessment).some(key => !['timeMs', 'requirements', 'route', 'price', 'settlementWaitMs'].includes(key)) ||
    !Number.isSafeInteger(assessment.timeMs) ||
    assessment.timeMs <= 0 ||
    hash(assessment.requirements) !== hash(requirements(r))
  )
    return null;
  if (
    assessment.route &&
    (!object(assessment.route) ||
      Object.keys(assessment.route).some(key => !['resolvedModel', 'modelsDev'].includes(key)) ||
      typeof assessment.route.resolvedModel !== 'string' ||
      hash(assessment.route.resolvedModel) !== r.resolvedModelHash ||
      !object(assessment.route.modelsDev) ||
      Object.keys(assessment.route.modelsDev).sort().join(',') !== 'model,provider' ||
      typeof assessment.route.modelsDev.provider !== 'string' ||
      typeof assessment.route.modelsDev.model !== 'string')
  )
    return null;
  if (assessment.price && (!object(assessment.price.cost) || !hex(assessment.price.catalogHash))) return null;
  const session = { ...r, ...assessment, requirements: requirements(r) };
  const product = proof.product,
    gateway = proof.gateway;
  const capture = product.find(p => p.kind === 'capture');
  if (!capture || !hex(capture.root) || !hex(capture.participant) || !capture.installationId) return null;
  const requests = gateway.filter(g => g.kind === 'request');
  if (
    !requests.length ||
    new Set(requests.map(g => g.requestId)).size !== requests.length ||
    requests.some(
      g =>
        !Number.isSafeInteger(g.requestId) ||
        !hex(g.requestHash) ||
        !['responses', 'chat-completions', 'messages'].includes(g.protocol) ||
        !Array.isArray(g.messageFingerprints)
    ) ||
    !modelsAgree(r, gateway, requests)
  )
    return null;
  const bound = p =>
    requests.some(
      g =>
        g.participant === p &&
        g.trusted === true &&
        g.bindingSource === bindingSources[r.host] &&
        (r.host !== 'claude' || (g.responseBinding === true && hex(g.responseIdHash)))
    );
  if (new Set(product.filter(p => p.kind === 'capture').map(p => p.root)).size !== 1) return null;
  const participants = new Set([capture.participant, ...product.filter(p => p.kind === 'attach').map(p => p.participant)]);
  if (![...participants].every(p => bound(p) && product.some(r => r.kind === 'finish' && r.participant === p))) return null;
  const coherent = product.every(
    p =>
      p.version === 1 &&
      p.source === 'product' &&
      p.installationId === capture.installationId &&
      p.payloadHash === capture.payloadHash &&
      p.host === r.host &&
      p.hostVersion === r.cliVersion &&
      p.productBuildHash === r.productBuildHash &&
      p.productConfigHash === r.productConfigHash &&
      hex(p.root) &&
      hex(p.participant)
  );
  if (!coherent || product.some(p => p.refusalReason === 'control-error' || p.refusalReason === 'interpretation-unresolved')) return null;
  // Discard normalized summary/derived events. Rebuild delivery, activation,
  // lifetime, accounting and child integration from retained native facts.
  const native = proof.normalized.filter(p => nativeKinds.has(p.kind) && p.trusted === true);
  const safety = proof.benchSafety;
  if (safety?.version === 1 && safety.host === r.host && safety.ready === true && Array.isArray(safety.actions)) {
    const seen = new Set(native.map(n => hash(n)));
    for (const action of safety.actions)
      if (nativeKinds.has(action.kind) && action.trusted === true && !seen.has(hash(action))) {
        native.push(action);
        seen.add(hash(action));
      }
    native.push({ kind: 'native-action-coverage', trusted: true, source: 'loaded-native-bench-observer' });
  }
  const cleanup = r.measurements?.cleanup,
    durationMs = r.measurements?.durationMs;
  if (!object(cleanup) || !Number.isFinite(durationMs) || durationMs < 0) return null;
  const clean = cleanup.removed === true && cleanup.processesStopped === true && cleanup.listenersClosed === true;
  const processResult = {
    code: r.errorCode === null && !r.watchdog && clean ? 0 : 1,
    durationMs,
    watchdog: r.watchdog !== false,
    cleanupIntervention: !clean
  };
  const events = [
    ...native,
    ...correlateProduct(product, gateway, session, {
      installationId: capture.installationId,
      payloadHash: capture.payloadHash,
      hostVersion: r.cliVersion,
      processExited: processResult.code === 0,
      native
    })
  ];
  const taskResult = taskFacts(r);
  events.push(...outcomeObservations(session, gateway, events, taskResult, processResult));
  // A disposable load/registration is supported by the installed product's
  // capture joined to native requests. It never changes the target's loaded flag.
  const assessed = assess(session, {
    registered: true,
    loaded: true,
    events,
    gatewayEvents: gateway,
    taskResult,
    processResult,
    cleanup,
    level: r.level,
    suspended: object(r.suspended) ? r.suspended : null
  });
  return assessed.assertions;
}

function fixtureProvenance(value) {
  if (Array.isArray(value)) return value.some(fixtureProvenance);
  if (!object(value)) return false;
  if (
    value.fixture === true ||
    value.simulated === true ||
    value.synthetic === true ||
    ['contract-fixture', 'deterministic'].includes(value.level ?? value.evidenceLevel) ||
    (typeof value.source === 'string' && /^(?:fixture|mock|simulated)(?:$|[-:])/.test(value.source))
  )
    return true;
  return Object.values(value).some(fixtureProvenance);
}

export function matchEvidence(bundle, target, { now = Date.now(), currentPlatform = platform() } = {}) {
  const matching = bundle.sessions.filter(s => s.result.host === target.host);
  // Some readers supply only mode and activation alongside an attested digest.
  // When local pricing is present it must be covered by that same digest.
  const pricingMismatch =
    (target.config?.priceAs !== undefined || target.config?.pricingMap !== undefined) &&
    productConfigHash({ ...target.config, host: target.host, scope: target.scope }) !== target.productConfigHash;
  const sessions = matching.map(({ result: r, proof, proofHash }) => {
    const reasons = [];
    if (!scenarioMatches(r, bundle.plannedSessions?.get(r.id))) reasons.push('scenario-plan-mismatch');
    if (bundle.plan.fixture !== false || r.level === 'contract-fixture' || r.level === 'deterministic' || fixtureProvenance(proof))
      reasons.push('fixture-or-unattested-origin');
    if (!['provider-backed', 'real-discovery'].includes(r.level)) reasons.push('not-native-evidence');
    if (r.arm !== 'product') reasons.push('control-arm');
    if (r.cliVersion !== target.hostVersion) reasons.push('host-version-mismatch');
    if (hash(r.platform) !== hash(bundle.plan.platform) || hash(r.platform) !== hash(currentPlatform)) reasons.push('platform-mismatch');
    if (
      r.buildHash !== bundle.plan.buildHash ||
      r.archiveHash !== bundle.plan.archiveHash ||
      !hex(r.productBuildHash) ||
      r.productBuildHash !== target.productBuildHash ||
      target.installedBuildHash !== target.productBuildHash
    )
      reasons.push('build-mismatch');
    if (!hex(r.productConfigHash) || r.productConfigHash !== target.productConfigHash || pricingMismatch || r.scope !== target.scope)
      reasons.push('configuration-mismatch');
    if (
      !Number.isSafeInteger(r.startedAt) ||
      r.startedAt > now + 300000 ||
      now - r.startedAt > MAX_EVIDENCE_AGE_MS ||
      [...proof.product, ...proof.gateway].some(p => !Number.isFinite(p.at) || p.at < r.startedAt - 300000 || p.at > now + 300000)
    )
      reasons.push('stale-or-invalid-time');
    if (r.errorCode !== null || r.watchdog !== false || r.cleanStart !== true || r.suspended) reasons.push('run-failed-or-intervened');
    if (!target.registered || !target.payloadHash || proof.product.some(p => p.payloadHash !== target.payloadHash))
      reasons.push('installation-mismatch');
    let replayed = null;
    try {
      replayed = replay(r, proof);
    } catch {
      /* Invalid cross-field provenance remains unverified. */
    }
    if (!replayed) reasons.push('provenance-incomplete');
    const reported = new Map(r.assertions.map(a => [a.id, a]));
    const assertions = [...new Set([...reported.keys(), ...(replayed ?? []).map(a => a.id)])].map(id => {
      const a = reported.get(id),
        evaluated = replayed?.find(a => a.id === id);
      const nativeLevel = ['normal-registration', 'bench-watchdog', 'cleanup', 'host-awake'].includes(id)
        ? a?.level === evaluated?.level
        : ['normal-discovery', 'native-child'].includes(id)
          ? ['real-discovery', 'provider-backed'].includes(a?.level)
          : a?.level === 'provider-backed';
      const verified =
        !reasons.length && a?.outcome === 'passed' && evaluated?.outcome === 'passed' && a.level === evaluated.level && nativeLevel;
      return {
        id,
        reportedOutcome: a?.outcome ?? 'missing',
        level: a?.level ?? null,
        outcome: verified ? 'passed' : a?.outcome === 'failed' || evaluated?.outcome === 'failed' ? 'failed' : 'unverified',
        factsHash: a ? hash(a.facts) : null,
        provenanceHash: proofHash
      };
    });
    return {
      id: r.id,
      host: r.host,
      cliVersion: r.cliVersion,
      platform: Object.fromEntries(['os', 'arch', 'node'].map(key => [key, word(r.platform[key]) ? r.platform[key] : null])),
      topology: r.topology,
      scope: r.scope,
      promptHash: hex(r.promptHash) ? r.promptHash : null,
      activation: r.activation,
      mode: r.mode,
      constraint: r.constraint,
      caseName: r.caseName,
      scenario: r.scenario,
      settlementWaitMs: Number.isSafeInteger(r.settlementWaitMs) ? r.settlementWaitMs : null,
      arm: r.arm,
      task: word(r.task) ? r.task : null,
      level: r.level,
      startedAt: r.startedAt,
      buildHash: r.buildHash,
      archiveHash: r.archiveHash,
      productBuildHash: hex(r.productBuildHash) ? r.productBuildHash : null,
      productConfigHash: hex(r.productConfigHash) ? r.productConfigHash : null,
      configHash: r.configHash,
      routeFingerprint: hex(r.routeFingerprint) ? r.routeFingerprint : null,
      requestedModelHash: hex(r.requestedModelHash) ? r.requestedModelHash : null,
      resolvedModelHash: hex(r.resolvedModelHash) ? r.resolvedModelHash : null,
      provenanceHash: proofHash,
      reasons,
      assertions,
      nativeVerified: assertions.length > 0 && assertions.every(a => a.outcome === 'passed')
    };
  });
  const cells = bundle.plan.rows
    .filter(row => row.host === target.host && row.selected)
    .map(row => {
      const complete = row.sessions.length > 0 && row.sessions.every(id => sessions.some(s => s.id === id));
      const product = sessions.filter(s => s.topology === row.topology && s.arm === 'product');
      return {
        topology: row.topology,
        expectedSessions: row.sessions.length,
        importedSessions: sessions.filter(s => s.topology === row.topology).length,
        nativeVerified: complete && product.length > 0 && product.every(s => s.nativeVerified)
      };
    });
  return {
    version: 1,
    reportHash: bundle.reportHash,
    planDigest: bundle.plan.digest,
    appliesTo: 'build-and-configuration',
    localLoadVerified: false,
    maxAgeMs: MAX_EVIDENCE_AGE_MS,
    cells,
    sessions,
    nativeVerified: cells.length > 0 && cells.every(c => c.nativeVerified)
  };
}
