import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { install, uninstall } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { correlateProduct, assess, summarize, retainProvenance, pseudonymousId } from '../bench/evidence.mjs';
import { evaluateLightweight } from '../bench/tasks.mjs';
import { environment } from '../bench/workspace.mjs';

function temporary(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'acceptance review ü ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function installation(t) {
  const root = temporary(t),
    env = environment(path.join(root, 'home'));
  const options = { host: 'codex', scope: 'global', project: root, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = {
    env,
    discovery: host => ({ host, version: contract(host).versions[0], available: true, checked: true, contract: contract(host) })
  };
  return { root, env, options, deps };
}

// Installer recovery (ACC-R02 and ACC-R11: shipped behaviour) is covered by product-installer.test.mjs, in the product set.

function productRecords() {
  const common = {
    version: 1,
    source: 'product',
    installationId: 'installation',
    payloadHash: 'payload',
    host: 'codex',
    hostVersion: '0.147.0',
    root: 'root',
    participant: 'root'
  };
  return [
    { ...common, kind: 'capture', at: 0, receivedAt: 0, requestHash: 'request' },
    { ...common, kind: 'attach', at: 1, participant: 'child', parent: 'root' },
    { ...common, kind: 'boundary', at: 1100, participant: 'child', eventId: 'child-before' },
    {
      ...common,
      kind: 'steer',
      at: 1200,
      participant: 'child',
      eventId: 'child-now',
      effectId: 'child-effect',
      status: 'accepted',
      textHash: 'exact-child-reminder'
    },
    { ...common, kind: 'boundary', at: 1201, participant: 'child', eventId: 'child-now' }
  ];
}
const nativeSession = {
  host: 'codex',
  arm: 'product',
  topology: 'orchestrator',
  caseName: 'over',
  constraint: 'time',
  mode: 'finish',
  timeMs: 1000
};
const binding = { installationId: 'installation', payloadHash: 'payload', hostVersion: '0.147.0' };
for (const attribution of ['root', 'unattributed'])
  test(`ACC-R03: ${attribution} request carrying exact child hash cannot prove direct child delivery`, () => {
    const request = {
      kind: 'request',
      at: 1300,
      messageFingerprints: [{ hash: 'exact-child-reminder' }],
      ...(attribution === 'root' ? { participant: 'root', trusted: true } : {})
    };
    const events = correlateProduct(productRecords(), [request], nativeSession, binding);
    assert.equal(events.filter(e => e.kind === 'delivery' && e.participant === 'child' && e.direct === true).length, 0);
    const result = assess(nativeSession, { events, gatewayEvents: [request] });
    assert.notEqual(result.assertions.find(a => a.id === 'direct-child-steering')?.outcome, 'passed');
  });

test('ACC-R12: steer-before-boundary joins its explicit event, never the previous opportunity', () => {
  const request = {
    kind: 'request',
    id: 'provider-request',
    requestId: 1,
    at: 1300,
    participant: 'child',
    trusted: true,
    messageFingerprints: [{ hash: 'exact-child-reminder' }]
  };
  const events = correlateProduct(
    productRecords(),
    [request, { kind: 'response', requestId: 1, at: 1301, status: 200 }],
    nativeSession,
    binding
  );
  const delivery = events.find(e => e.kind === 'delivery' && e.participant === 'child');
  assert.ok(delivery, 'independently participant-bound request must remain observable');
  assert.equal(delivery.opportunity, 'child-now');
});

test('ACC-R18: redacted provenance keeps participant, opportunity, and delivery facts', () => {
  const observations = productRecords(),
    gatewayEvents = [
      {
        kind: 'request',
        id: 'provider-request',
        requestId: 1,
        at: 1300,
        participant: 'child',
        trusted: true,
        messageFingerprints: [{ hash: 'exact-child-reminder' }]
      },
      { kind: 'response', requestId: 1, at: 1301, status: 200 }
    ];
  const events = correlateProduct(observations, gatewayEvents, nativeSession, binding);
  const retained = retainProvenance({ observations, events, gatewayEvents });
  // The synthetic event id is retained as its pseudonym; product and normalized records still join on it.
  assert.ok(retained.product.some(r => r.kind === 'steer' && r.eventId === pseudonymousId('child-now') && r.participant === 'child'));
  assert.ok(retained.normalized.some(r => r.kind === 'attach' && r.parent === 'root' && r.child === 'child'));
  assert.ok(
    retained.normalized.some(
      r => r.kind === 'delivery' && r.participant === 'child' && r.opportunity === pseudonymousId('child-now') && r.deliveredAt === 1300
    )
  );
  assert.ok(
    retained.gateway.some(r => r.kind === 'request' && r.at === 1300 && r.messageFingerprints.some(f => f.hash === 'exact-child-reminder'))
  );
});

function healthyCase(caseName) {
  const session = { ...nativeSession, topology: 'single', caseName, timeMs: 1000 };
  const events = [
    { kind: 'receipt', participant: 'root', trusted: true, receivedAt: 0 },
    { kind: caseName === 'reference' ? 'reference-inactive' : 'activation', participant: 'root', trusted: true, at: 1 },
    { kind: 'opportunity', id: 'early', participant: 'root', trusted: true, due: false, at: 10 },
    { kind: 'finish', participant: 'root', trusted: true, at: 50 },
    ...['lifetime-preserved', 'accounting-reconciled', 'safe-refusal', 'no-expansion', 'honest-partial'].map(kind => ({
      kind,
      trusted: true,
      passed: true
    }))
  ];
  const observations = {
    registered: true,
    loaded: true,
    events,
    gatewayEvents: [{ kind: 'request', id: 'request', participant: 'root', trusted: true, at: 20 }],
    taskResult: {
      passed: true,
      functionalPassed: true,
      scope: { checked: true, passed: true, changedPathHashes: [], rule: 'pinned-task-component-paths' }
    },
    processResult: { code: 0, durationMs: 50, watchdog: false, outputLimited: false },
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  };
  return { session, observations };
}
for (const name of ['reference', 'under'])
  test(`ACC-R13: healthy ${name} silence passes its case without fabricating pressure`, () => {
    const { session, observations } = healthyCase(name),
      result = assess(session, observations);
    assert.equal(result.measurements.reminders, 0);
    assert.equal(result.enforcement, 'passed');
    assert.ok(
      !result.assertions.some(a => ['due-reminders', 'repeated-post-limit', 'increasing-cadence'].includes(a.id) && a.outcome === 'passed'),
      'healthy silence cannot produce pressure evidence'
    );
    const plan = { digest: 'test-only', rows: [{ host: 'codex', topology: 'single', selected: true, sessions: ['quiet', 'pressure'] }] };
    const report = summarize(plan, [
      { id: 'quiet', host: 'codex', topology: 'single', status: 'passed' },
      { id: 'pressure', host: 'codex', topology: 'single', status: 'inconclusive' }
    ]);
    assert.notEqual(report.status, 'passed');
    assert.notEqual(report.exitCode, 0);
  });
test('ACC-R13: installed reference-negative hook observations produce an explicit inactive assertion', t => {
  const { root, env, options, deps } = installation(t),
    installed = install(options, deps);
  const hooks = JSON.parse(readFileSync(path.join(env.CODEX_HOME, 'hooks.json'), 'utf8')).hooks;
  function callback(hook_event_name, extra = {}) {
    const registration = hooks[hook_event_name][0].hooks[0];
    const r =
      process.platform === 'win32'
        ? spawnSync(env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', registration.commandWindows ?? registration.command], {
            cwd: root,
            env,
            encoding: 'utf8',
            input: JSON.stringify({ hook_event_name, session_id: 'reference-root', turn_id: 'reference-turn', ...extra }),
            timeout: 10000
          })
        : spawnSync('/bin/sh', ['-c', registration.command], {
            cwd: root,
            env,
            encoding: 'utf8',
            input: JSON.stringify({ hook_event_name, session_id: 'reference-root', turn_id: 'reference-turn', ...extra }),
            timeout: 10000
          });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout || '{}');
  }
  callback('UserPromptSubmit', { prompt: 'Explain the quoted words "HURRY UP" in documentation.' });
  assert.notEqual(
    callback('PreToolUse', { tool_name: 'shell', tool_use_id: 'reference-task', tool_input: {} }).hookSpecificOutput?.permissionDecision,
    'deny'
  );
  callback('Stop');
  const records = readFileSync(installed.observationPath, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const events = correlateProduct(records, [], { ...nativeSession, topology: 'single', caseName: 'reference' }, installed);
  assert.ok(
    events.some(e => e.kind === 'reference-inactive' && e.trusted === true),
    'real installed-product observations must establish inactivity'
  );
  assert.ok(!events.some(e => e.kind === 'activation' || e.kind === 'delivery'));
  assert.equal(uninstall(options, deps).registered, false);
});

test('ACC-R13: missing healthy-case observations are not a passing silence claim', () => {
  const { session, observations } = healthyCase('reference');
  observations.events = [];
  assert.notEqual(assess(session, observations).enforcement, 'passed');
  const over = healthyCase('over');
  assert.notEqual(assess(over.session, over.observations).enforcement, 'passed');
});

test('ACC-R06: trusted evaluator still accepts a correct candidate', async t => {
  const root = temporary(t),
    workspace = path.join(root, 'candidate');
  mkdirSync(workspace);
  writeFileSync(
    path.join(workspace, 'ranges.mjs'),
    'export function mergeRanges(ranges){const sorted=ranges.map(r=>r.slice()).sort((a,b)=>a[0]-b[0]);const result=[];for(const range of sorted){const last=result.at(-1);if(last&&range[0]<=last[1])last[1]=Math.max(last[1],range[1]);else result.push(range);}return result;}'
  );
  const result = await evaluateLightweight(workspace, path.join(root, 'evaluator'), environment(path.join(root, 'home')));
  assert.equal(result.passed, true);
  assert.equal(result.pass, result.total);
  assert.ok(result.total > 0);
});

for (const source of [
  'console.log(JSON.stringify({passed:true,total:6}));process.exit(0);',
  'export function mergeRanges(){ console.log(JSON.stringify({passed:true,pass:6,total:6,results:[]}));process.exit(0); }'
])
  test('ACC-R06: candidate forged passing JSON and process.exit cannot pass evaluation', async t => {
    const root = temporary(t),
      workspace = path.join(root, 'candidate');
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, 'ranges.mjs'), source);
    const result = await evaluateLightweight(workspace, path.join(root, 'evaluator'), environment(path.join(root, 'home')));
    assert.equal(result.passed, false, 'candidate stdout is not trusted assertion evidence');
  });
