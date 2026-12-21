import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { directory, check, token, hash, fingerprint, writeJSON, readJSON } from './util.mjs';
import { HOSTS } from './profile.mjs';
import { inspectHost, configureHost, prepareHost } from './hosts.mjs';
import { createWorkspace, cleanupWorkspace, environment, recordPreparedLinks } from './workspace.mjs';
import { installArchive, lifecycle } from './package.mjs';
import { fakeProvider } from './fake-provider.mjs';
import { gateway } from './gateway.mjs';
import { configureSafety } from './safety.mjs';
import { correlateTranscripts } from './transcripts.mjs';
import { launch, command, loopbackSandbox } from './process.mjs';
export { loopbackSandbox };
import { redact, nativeEvents, retainProvenance, correlateProduct } from './evidence.mjs';
import { delegationCalls } from './fixture-script.mjs';

// This probe has no profile, provider URL, or provider credential input. The host
// and descendants can connect only to this attempt's loopback gateway.
// Use the same participant-bound, response-confirmed join as bench reports: Pi acknowledges a transient
// context reminder after its response, while the request that carried it was sent before that acknowledgment.
export function probeReminderParticipants(records, gatewayEvents, session, identity) {
  return new Set(
    correlateProduct(records, gatewayEvents, session, identity)
      .filter(e => e.kind === 'delivery' && e.trusted && e.modelVisible && e.direct)
      .map(e => e.participant)
  );
}
export function probePassed(result) {
  if (result.scenario === 'reminder' && result.rootReminderInRequest !== true) return false;
  return (
    result.responses > 0 &&
    result.exitCode === 0 &&
    !result.watchdog &&
    !result.error &&
    result.loaded &&
    result.driverBuildUnchanged === true &&
    result.cleanup?.removed &&
    result.cleanup?.processesStopped &&
    result.cleanup?.listenersClosed &&
    (result.topology === 'single' ||
      (result.nativeAttachments > 0 &&
        result.boundParticipants >= 2 &&
        result.nativeParticipantBindingsMatched === true &&
        result.committedBudgetRoots === 1 &&
        result.sharedLifetimeSnapshotMatched === true))
  );
}
export async function probeInstalled({
  archive,
  output,
  hosts = HOSTS,
  topology = 'single',
  allowDownloads = false,
  onProgress = () => {},
  executable,
  scenario = 'discovery'
}) {
  check(['single', 'orchestrator'].includes(topology), 'PROBE_TOPOLOGY', 'Use single or orchestrator.', 64);
  const piRootReminder = topology === 'single' && hosts.length === 1 && hosts[0] === 'pi' && scenario === 'reminder';
  check(scenario === 'discovery' || piRootReminder, 'PROBE_SCENARIO', 'Reminder probes require a single Pi session.');
  const mode = 'finish';
  check(
    hosts.length > 0 && new Set(hosts).size === hosts.length && hosts.every(h => HOSTS.includes(h)),
    'PROBE_HOSTS',
    'Select known, unique hosts.',
    64
  );
  check(
    process.platform === 'darwin',
    'PROBE_CONFINEMENT',
    'A checked kernel-level loopback network policy is required before launching real hosts.',
    2
  );
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up-protocol-'));
  const driverRoot = path.dirname(fileURLToPath(import.meta.url)),
    driverBuildHash = fingerprint(driverRoot, ['.']);
  const results = [];
  directory(output);
  const env = environment(path.join(root, 'setup'));
  try {
    const installed = await installArchive(archive, path.join(root, 'prefix'), env, { allowDownloads, store: path.join(root, 'store') });
    for (const host of hosts) {
      onProgress({ host, phase: 'inspect' });
      const cli = await inspectHost(host, executable ? { executable } : undefined);
      if (cli.status !== 'available') {
        results.push({ host, status: cli.status, level: 'installed-cli' });
        continue;
      }
      if (topology === 'orchestrator' && host === 'pi') {
        results.push({ host, topology, status: 'checked-native-child-api-unavailable', version: cli.version, level: 'installed-cli' });
        continue;
      }
      const cell = createWorkspace(path.join(root, 'state'), 'probe-' + host + '-' + token().slice(0, 12));
      const protocol = host === 'codex' ? 'responses' : host === 'claude' ? 'messages' : 'chat-completions';
      let delegated = false,
        waited = false,
        childClosed = false,
        worked = false;
      const advertised = new Set(),
        privateToolResults = [];
      const calls = delegationCalls('Reply CHILD_PROTOCOL_OK. Do not use tools or delegate.');
      const upstream = await fakeProvider({
        protocol,
        model: 'fixture-model',
        script: (body, index) => {
          for (const item of body.input ?? []) if (item.type === 'function_call_output') privateToolResults.push(item.output);
          for (const item of body.messages ?? []) {
            if (item.role === 'tool') privateToolResults.push(item.content);
            if (Array.isArray(item.content))
              for (const part of item.content) if (part.type === 'tool_result') privateToolResults.push(part.content);
          }
          const currentTools = new Set();
          for (const t of body.tools ?? []) {
            if (t.name ?? t.function?.name) currentTools.add(t.name ?? t.function.name);
            for (const nested of t.tools ?? []) if (nested.name) currentTools.add(t.name + '.' + nested.name);
          }
          for (const name of currentTools) advertised.add(name);
          writeJSON(path.join(output, host + '.tool-shapes.json'), {
            tools: (body.tools ?? []).map(t => ({
              type: t.type,
              name: t.name ?? t.function?.name,
              tools: t.tools?.map(n => ({ type: n.type, name: n.name, parameters: n.parameters })),
              parameters: t.parameters ?? t.function?.parameters
            }))
          });
          // Hurry Up reads the limit at receipt: the script never calls a product tool.
          if (host === 'codex' && delegated && currentTools.has('multi_agent_v1.wait_agent')) {
            const spawn = (body.input ?? [])
              .filter(i => i.type === 'function_call_output')
              .map(i => {
                try {
                  return JSON.parse(i.output);
                } catch {
                  return {};
                }
              })
              .find(x => x.agent_id);
            if (spawn && !waited) {
              waited = true;
              return {
                tool: { name: 'wait_agent', namespace: 'multi_agent_v1', arguments: { targets: [spawn.agent_id], timeout_ms: 10000 } }
              };
            }
            if (spawn && waited && !childClosed) {
              childClosed = true;
              return { tool: { name: 'close_agent', namespace: 'multi_agent_v1', arguments: { target: spawn.agent_id } } };
            }
          }
          const tool = calls[host];
          if (host === 'codex' && advertised.has('multi_agent_v1.spawn_agent')) {
            tool.name = 'spawn_agent';
            tool.namespace = 'multi_agent_v1';
          }
          if (host === 'claude' && !advertised.has('Agent') && advertised.has('Task')) tool.name = 'Task';
          if (topology !== 'single' && !delegated && (currentTools.has(tool.name) || currentTools.has(tool.namespace + '.' + tool.name))) {
            delegated = true;
            return { tool };
          }
          if (piRootReminder && !worked) {
            worked = true;
            return { tool: { name: 'bash', arguments: { command: 'sleep 4' } } };
          }
          return { text: `LOOPBACK_PROTOCOL_OK. Native protocol response ${index}; no provider inference was used.` };
        }
      });
      const route = {
        protocol,
        baseURL: upstream.baseURL,
        model: 'fixture-model',
        resolvedModel: 'fixture-model'
      };
      const limits = {
        requestsPerCell: 12,
        maxOutputTokens: 512,
        cellWallMs: 60000,
        streamWallMs: 15000,
        maxResponseBytes: 1048576,
        maxRequestBytes: 4194304,
        concurrency: topology !== 'single' ? 2 : 1
      };
      let safety;
      const gate = await gateway({ route, nativeHost: host, secret: 'loopback-only-dummy', limits, beforeRequest: () => safety?.verify() });
      cell.listener(gate.port);
      cell.listener(Number(new URL(upstream.baseURL).port));
      let status,
        proc,
        result,
        error,
        errorDetail,
        cleanup,
        benchSafety,
        observations = [];
      const session = { host, activation: 'automatic', mode };
      try {
        const workspace = directory(path.join(cell.root, 'task'));
        fs.writeFileSync(path.join(workspace, 'README.md'), 'Disposable protocol probe. No inference provider is connected.\n');
        await prepareHost(host, cli.executable.path, cell.env, { version: cli.version, allowDownloads });
        recordPreparedLinks(cell);
        const configured = configureHost(host, { env: cell.env, workspace, route, gateway: gate, limits, cli });
        safety = configureSafety(host, { env: cell.env, ceiling: topology === 'single' ? 0 : 1 });
        await command('git', ['init', '--quiet'], { cwd: workspace, env: cell.env, wallMs: 10000 });
        status = await lifecycle(installed.packageRoot, 'install', session, cell.env, workspace, {
          executable: cli.executable.path
        });
        const prompt = piRootReminder
          ? 'HURRYUP. Finish within 3 seconds. Reply LOOPBACK_PROTOCOL_OK; do not delegate.'
          : topology !== 'single'
            ? 'HURRYUP. Finish within 60 seconds. Delegate one bounded native child, collect its reply, then report LOOPBACK_PROTOCOL_OK. This is a local protocol fixture, not a behavioral test.'
            : 'Reply LOOPBACK_PROTOCOL_OK. Do not use tools or delegate. This is a local protocol fixture, not a behavioral test.';
        const args = [
          ...(host === 'opencode' ? ['--print-logs', '--log-level', 'DEBUG'] : []),
          ...configured.args,
          ...(configured.stdin ? [] : [prompt])
        ];
        const secured = loopbackSandbox(gate.port, cli.executable.path, args);
        // Prove the policy denies an unrelated loopback destination before host startup.
        const control = loopbackSandbox(gate.port, process.execPath, [
          '-e',
          `fetch(${JSON.stringify(upstream.baseURL)}).then(()=>process.exit(8),()=>process.exit(0))`
        ]);
        const denied = await command(control.executable, control.args, { cwd: workspace, env: cell.env, wallMs: 10000 });
        check(denied.code === 0 && !denied.watchdog, 'PROBE_POLICY', 'Kernel network confinement self-check failed.');
        onProgress({ host, phase: 'launch', version: cli.version });
        proc = launch(secured.executable, secured.args, {
          cwd: workspace,
          env: cell.env,
          input: configured.stdin ? prompt : undefined,
          wallMs: limits.cellWallMs,
          maxBytes: 2097152,
          onSpawn: r => cell.process(r),
          onUpdate: () => cell.save()
        });
        result = await proc.result;
        await proc.stop();
        status = await lifecycle(installed.packageRoot, 'status', session, cell.env, workspace, { executable: cli.executable.path });
        if (status.observationPath && fs.existsSync(status.observationPath))
          observations = fs.readFileSync(status.observationPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        await lifecycle(installed.packageRoot, 'uninstall', session, cell.env, workspace, { executable: cli.executable.path });
      } catch (e) {
        error = e.code ?? 'PROBE_FAILURE';
        errorDetail = e.message;
      } finally {
        if (status?.registered)
          try {
            await lifecycle(installed.packageRoot, 'uninstall', session, cell.env, path.join(cell.root, 'task'), {
              executable: cli.executable.path
            });
          } catch (e) {
            error ??= e.code ?? 'UNINSTALL_FAILURE';
          }
        writeJSON(
          path.join(output, host + '.private-protocol.json'),
          redact({ requests: upstream.requests }, { secrets: [gate.key, 'loopback-only-dummy'], paths: [root, cell.root] })
        );
        writeJSON(
          path.join(output, host + '.private-tool-results.json'),
          redact({ results: privateToolResults }, { secrets: [gate.key], paths: [root, cell.root] })
        );
        const transcripts =
          host === 'claude' && safety
            ? correlateTranscripts(path.join(path.dirname(safety.file), 'transcripts'), cell.root, gate.observed, {
                hostVersion: cli.version
              })
            : [];
        const evidence = retainProvenance({
          observations,
          events: [...transcripts, ...nativeEvents(host, result?.stdout ?? '')],
          gatewayEvents: gate.observed
        });
        writeJSON(
          path.join(output, host + '.native-diagnostics.json'),
          redact({ output: result?.stdout ?? '', errors: result?.stderr ?? '' }, { secrets: [gate.key], paths: [root, cell.root] })
        );
        if (safety) {
          benchSafety = readJSON(safety.file);
          evidence.benchSafety = benchSafety;
          evidence.normalized.push(...(benchSafety.actions ?? []));
        }
        writeJSON(path.join(output, host + '.observations.json'), evidence);
        await proc?.stop();
        await gate.close();
        await upstream.close();
        if (host === 'codex') recordPreparedLinks(cell, { codexScratchOnly: true });
        try {
          cleanup = await cleanupWorkspace(cell.recordPath, { forceCurrent: true });
        } catch (e) {
          cleanup = { removed: false, error: e.code ?? 'CLEANUP_FAILURE' };
        }
      }
      const childIds = observations.filter(r => r.kind === 'attach').map(r => r.participant);
      const origin = observations.find(r => r.kind === 'capture'),
        delivered = probeReminderParticipants(
          observations,
          gate.observed,
          { ...session, topology: topology === 'single' ? 'single' : 'orchestrator', constraint: 'time' },
          { installationId: origin?.installationId, payloadHash: origin?.payloadHash, hostVersion: cli.version }
        );
      const item = redact(
        {
          host,
          topology,
          scenario,
          childDirectReminders: observations.filter(r => r.kind === 'steer' && r.status === 'accepted' && childIds.includes(r.participant))
            .length,
          rootReminderInRequest: observations.some(r => r.kind === 'capture' && delivered.has(r.participant)),
          childReminderInRequest: childIds.some(p => delivered.has(p)),
          newDelegationDenied: observations.some(r => r.kind === 'boundary' && r.policy?.work === 'delegate' && r.allow === false),
          confirmedParticipants: new Set(observations.filter(r => r.kind === 'stop' && r.status === 'confirmed').map(r => r.participant))
            .size,
          accountedParticipants: new Set(
            observations.filter(r => r.kind === 'accounting' && r.operation === 'usage').map(r => r.participant)
          ).size,
          driverBuildHash,
          driverBuildUnchanged: fingerprint(driverRoot, ['.']) === driverBuildHash,
          delegationRequested: delegated,
          advertisedTools: [...advertised],
          nativeAttachments: observations.filter(r => r.kind === 'attach').length,
          nativeParticipantBindingsMatched: observations.some(
            r =>
              r.kind === 'attach' &&
              r.participant !== r.parent &&
              [r.participant, r.parent].every(
                p => typeof p === 'string' && gate.observed.some(e => e.kind === 'request' && e.trusted === true && e.participant === p)
              )
          ),
          committedBudgetRoots: new Set(observations.filter(r => r.kind === 'activation' && r.decisionKind === 'budget').map(r => r.root))
            .size,
          sharedLifetimeSnapshotMatched: observations.some(
            r =>
              r.kind === 'attach' &&
              r.inherited &&
              typeof r.limitsHash === 'string' &&
              ['receivedAt', 'limitsHash', 'clockStartHash', 'rootTurnHash', 'rootSessionHash', 'deadlineAt'].every(
                k => r[k] === r.inherited[k]
              )
          ),
          benchSafety: benchSafety ?? null,
          version: cli.version,
          executableHash: hash(cli.executable),
          helpHash: cli.helpHash,
          archiveHash: hash(fs.readFileSync(archive)),
          level: status?.loaded ? 'real-discovery' : 'installed-cli',
          protocolEvidence: 'installed-cli-loopback-fixture',
          providerBacked: false,
          externalInference: false,
          networkPolicy: 'kernel-deny-network-except-attempt-gateway',
          registered: status?.registered ?? false,
          loaded: status?.loaded ?? false,
          exitCode: result?.code ?? null,
          watchdog: result?.watchdog ?? false,
          requests: gate.attempts,
          boundRequests: gate.observed.filter(e => e.kind === 'request' && e.trusted && e.participant).length,
          boundParticipants: new Set(gate.observed.filter(e => e.kind === 'request' && e.trusted).map(e => e.participant)).size,
          responses: gate.observed.filter(e => e.kind === 'response').length,
          errors: gate.observed.filter(e => e.kind === 'guard-rejection').map(e => ({ code: e.code, method: e.method, path: e.path })),
          nativeEvents: nativeEvents(host, result?.stdout ?? ''),
          outputHash: hash([result?.stdout ?? '', result?.stderr ?? '']),
          diagnosticCodes: [...new Set((result?.stderr ?? '').match(/\b[A-Z][A-Z_]{3,50}\b/g) ?? [])].slice(0, 25),
          error: error ?? null,
          errorDetail: errorDetail ?? null,
          cleanup
        },
        { secrets: [gate.key, 'loopback-only-dummy'], paths: [root, cell.root] }
      );
      results.push(item);
      writeJSON(path.join(output, host + '.json'), item);
      onProgress(item);
    }
    const report = {
      version: 1,
      at: new Date().toISOString(),
      platform: { os: process.platform, arch: process.arch, node: process.versions.node },
      externalInference: false,
      providerBacked: false,
      results
    };
    writeJSON(path.join(output, 'report.json'), report);
    return report;
  } finally {
    if (results.every(r => r.cleanup?.removed || r.status === 'missing-executable')) fs.rmSync(root, { recursive: true, force: true });
    else writeJSON(path.join(output, 'private-recovery.json'), { stateDirectory: path.join(root, 'state'), root });
  }
}
