import http from 'node:http';
import { once } from 'node:events';
import { timingSafeEqual, createHmac } from 'node:crypto';
import { token, check, hash } from './util.mjs';
import { ToolCallObserver } from './admission.mjs';
import { SETTLEMENT_WAIT_MS, waitForSettlement } from './continuations.mjs';
import {
  DIALECTS,
  boundedRequest,
  upstreamURL,
  textFingerprints,
  toolResultIds,
  assistantTurns,
  StreamObserver,
  AnswerObserver,
  usageObservation
} from './protocols.mjs';

export async function gateway({
  route,
  secret,
  limits,
  onEvent = () => {},
  fetchImpl = fetch,
  admission,
  nativeHost,
  continuation,
  beforeRequest = () => {},
  bindActivity = () => null,
  rootClosure = () => null,
  settlementWaitMs = SETTLEMENT_WAIT_MS
}) {
  let attempts = 0,
    active = 0,
    closed = false;
  const waiters = new Set();
  const key = token(),
    bindingKey = token();
  const sockets = new Set();
  const controllers = new Set();
  const observed = [],
    answers = new Map(),
    turns = new Map();
  let injected = false;
  const event = value => {
    const e = { ...value, at: Date.now() };
    observed.push(e);
    onEvent(e);
  };
  const server = http.createServer(async (req, res) => {
    // The stream wall aborts with its own reason, so only the failure that abort caused is named STREAM_WALL.
    let controller,
      timer,
      admitted = false,
      draining = false,
      scenarioTarget = false,
      origin,
      binding,
      requestId,
      clientClosed = false;
    const wall = Object.assign(new Error('The per-request stream wall ended this response.'), { code: 'STREAM_WALL' });
    const deadline = Date.now() + limits.streamWallMs;
    const reject = (status, code) => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'bench_guard', code, message: 'Bench route guard rejected this request.' } }));
    };
    try {
      check(!closed, 'CLOSED', 'Gateway closed.');
      // Static route discovery contains only the selected model. It never
      // forwards upstream, spends consent, or counts as model traffic.
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: route.model, object: 'model', created: 0, owned_by: 'bench' }] }));
        event({ kind: 'local-model-catalog' });
        return;
      }
      // Claude's startup connectivity check is not an inference request. Keep
      // the exact local endpoint unavailable without forwarding or charging it.
      if (nativeHost === 'claude' && req.method === 'HEAD' && req.url === '/api/hello') {
        res.writeHead(404);
        res.end();
        event({ kind: 'local-connectivity-check', status: 404 });
        return;
      }
      const supplied = [req.headers.authorization, req.headers['x-api-key']].filter(Boolean).map(x => String(x).replace(/^Bearer /, ''));
      check(
        supplied.some(x => Buffer.byteLength(x) === Buffer.byteLength(key) && timingSafeEqual(Buffer.from(x), Buffer.from(key))),
        'LOCAL_AUTH',
        'Invalid local gateway credential.'
      );
      const url = new URL(req.url, 'http://127.0.0.1'),
        countTokens = route.protocol === 'messages' && url.pathname === '/v1/messages/count_tokens';
      check(
        req.method === 'POST' &&
          (url.pathname === DIALECTS[route.protocol].path || countTokens) &&
          (!url.search || (route.protocol === 'messages' && url.search === '?beta=true')),
        'ROUTE_PATH',
        'Unexpected protocol path.'
      );
      check(attempts < limits.requestsPerCell, 'TRAFFIC_BOUND', 'Request allowance exhausted.');
      if (active >= limits.concurrency) {
        // The concurrency bound holds, but a host request over it waits for a slot instead of failing the host (live Codex
        // 0.147.0 exec sent a third concurrent request with one root and one helper streaming; the 429 ended the whole run).
        // Only a hashed native identity and a bounded host sub-request kind are recorded, to show who sent it.
        const native = req.headers['thread-id'] ?? req.headers['session-id'] ?? req.headers['x-grok-session-id'],
          kind = req.headers['x-openai-subagent'];
        event({
          kind: 'bench-request-queued',
          active,
          identityHash: typeof native === 'string' && native.length <= 200 ? hash(native) : null,
          subagentKind: typeof kind === 'string' && /^[a-z_]{1,40}$/.test(kind) ? kind : null,
          method: req.method
        });
        // A client that disconnects while it waits is never forwarded upstream.
        let gone = false;
        await new Promise(resolve => {
          const wake = () => {
            if (gone || active < limits.concurrency || Date.now() >= deadline || closed) {
              waiters.delete(wake);
              clearTimeout(timeout);
              res.removeListener('close', left);
              resolve();
            }
          };
          const left = () => {
            gone = true;
            wake();
          };
          res.once('close', left);
          const timeout = setTimeout(wake, Math.max(0, deadline - Date.now()));
          waiters.add(wake);
        });
        if (gone) {
          event({ kind: 'bench-request-abandoned', active, method: req.method });
          return;
        }
      }
      check(!closed && active < limits.concurrency && attempts < limits.requestsPerCell, 'TRAFFIC_BOUND', 'Request allowance exhausted.');
      beforeRequest();
      attempts++;
      active++;
      admitted = true;
      controller = new AbortController();
      controllers.add(controller);
      timer = setTimeout(() => controller.abort(wall), limits.streamWallMs);
      res.once('close', () => {
        if (!res.writableEnded && !draining) {
          clientClosed = true;
          controller.abort();
        }
      });
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        check(bytes <= limits.maxRequestBytes, 'REQUEST_SIZE', 'Request byte ceiling exceeded.');
        chunks.push(chunk);
      }
      const body = boundedRequest(route.protocol, JSON.parse(Buffer.concat(chunks).toString('utf8')), route, limits.maxOutputTokens);
      if (countTokens) delete body.max_tokens;
      requestId = attempts;
      const participant = req.headers['x-hurryup-bench-participant'],
        signature = req.headers['x-hurryup-bench-signature'];
      binding =
        typeof participant === 'string' &&
        /^[a-f0-9]{64}$/.test(participant) &&
        signature === createHmac('sha256', bindingKey).update(participant).digest('hex')
          ? {
              participant,
              trusted: true,
              bindingSource: nativeHost === 'pi' ? 'native-pi-before_provider_headers' : 'native-opencode-chat.headers'
            }
          : {};
      if (!participant && nativeHost) {
        let identity;
        // Grok Build names each session (a helper has its own) in x-grok-session-id; its session-title side request sends it empty.
        if (nativeHost === 'grok') identity = req.headers['x-grok-session-id'];
        if (nativeHost === 'codex') identity = req.headers['thread-id'] ?? req.headers['session-id'];
        if (nativeHost === 'claude') {
          try {
            identity = (() => {
              const m = JSON.parse(body.metadata?.user_id ?? '{}');
              return req.headers['x-claude-code-agent-id'] ?? m.agent_id ?? m.session_id;
            })();
          } catch {}
        }
        if (typeof identity === 'string' && identity.length > 0 && identity.length <= 200)
          binding = {
            participant: hash(identity),
            trusted: nativeHost !== 'claude',
            bindingSource: 'native-' + nativeHost + '-request-session'
          };
      }
      // Grok Build's own side requests (the session title, the turn summary) are model calls on the approved route that no agent
      // turn makes: they are forwarded and counted, labeled, and never bound to a participant.
      const hostAuxiliary =
        nativeHost === 'grok'
          ? String(req.headers['x-grok-req-id'] ?? '').startsWith('xai-turn-summary-')
            ? 'turn-summary'
            : Array.isArray(body.tools) && body.tools.length > 0 && body.tools.every(t => (t.function?.name ?? t.name) === 'session_title')
              ? 'session-title'
              : null
          : null;
      if (hostAuxiliary) binding = {};
      check(!participant || binding.trusted === true, 'PARTICIPANT_BINDING', 'Native participant binding signature was invalid.');
      origin = countTokens ? null : bindActivity(binding);
      scenarioTarget =
        !injected &&
        origin &&
        binding.trusted === true &&
        (continuation === 'cancelled-stream' || (continuation === 'late-settlement' && origin.child));
      if (scenarioTarget) injected = true;
      event({
        kind: countTokens ? 'token-count-request' : 'request',
        ...binding,
        ...origin,
        ...(hostAuxiliary ? { hostAuxiliary } : {}),
        requestId,
        protocol: route.protocol,
        modelHash: hash(body.model),
        requestHash: hash(body),
        messageFingerprints: textFingerprints(body),
        toolResultIdHashes: toolResultIds(body),
        participantsAttribution: 'unavailable-unless-native-binding',
        nativeMetadataFields: nativeHost && body.metadata ? Object.keys(body.metadata) : undefined,
        nativeIdentityFields: nativeHost ? Object.keys(req.headers).filter(k => /session|thread|agent|codex/.test(k)) : undefined
      });
      {
        const text = [];
        const visit = v => {
          if (typeof v === 'string') text.push(v);
          else if (Array.isArray(v)) v.forEach(visit);
          else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!['tools', 'metadata'].includes(k)) visit(x);
        };
        visit(body.input ?? body.messages);
        const linked = new Set();
        for (const a of answers.values())
          if (
            a.text.length >= 32 &&
            [...answers.values()].filter(x => x.hash === a.hash).length === 1 &&
            text.some(t => t.includes(a.text))
          ) {
            linked.add(a.requestId);
            event({
              kind: binding.trusted && a.trusted && a.participant !== binding.participant ? 'integrated-answer' : 'answer-in-context',
              trusted: Boolean(binding.trusted && a.trusted && a.participant !== binding.participant),
              participant: binding.participant,
              child: a.participant,
              answerHash: a.hash,
              childRequestId: a.requestId,
              requestId
            });
          }
        // Any length and repeated text: this request carries one more assistant turn equal to the same participant's
        // previous request's answer than that request did, so it continues after that answer.
        if (!countTokens) {
          const key = binding.participant ?? '',
            said = new Map(),
            [last, prior] = turns.get(key) ?? [];
          for (const h of assistantTurns(body)) said.set(h, (said.get(h) ?? 0) + 1);
          const a = answers.get(last);
          if (a && !linked.has(a.requestId) && (said.get(a.turnHash) ?? 0) > (prior?.get(a.turnHash) ?? 0))
            event({
              kind: 'answer-in-context',
              trusted: false,
              participant: binding.participant,
              child: a.participant,
              answerHash: a.hash,
              childRequestId: a.requestId,
              requestId,
              basis: 'assistant-turn'
            });
          turns.set(key, [requestId, said]);
        }
      }
      if (continuation === 'retry' && !injected) {
        injected = true;
        event({ kind: 'bench-continuation-fault', variant: 'retry', ...binding, requestId, productSuccess: false });
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: { type: 'overloaded_error', message: 'Disclosed bench retry fixture.' } }));
        return;
      }
      const headers = { 'content-type': 'application/json' };
      if (route.protocol === 'messages') {
        headers['x-api-key'] = secret;
        headers['anthropic-version'] = req.headers['anthropic-version'] ?? '2023-06-01';
        if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
      } else headers.authorization = 'Bearer ' + secret;
      const upstream = await fetchImpl(
        countTokens ? upstreamURL(route).href.replace(/\/messages$/, '/messages/count_tokens') : upstreamURL(route),
        { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: controller.signal }
      );
      check(upstream.status < 300 || upstream.status >= 400, 'UPSTREAM_REDIRECT', 'Provider redirects are not approved.');
      check(upstream.ok, 'UPSTREAM_ERROR', 'Provider returned an error.');
      const contentType = upstream.headers.get('content-type') ?? '';
      check(
        contentType.includes('text/event-stream') || contentType.includes('application/json'),
        'CONTENT_TYPE',
        'Unexpected provider response.'
      );
      const stream = contentType.includes('text/event-stream');
      const collected = [],
        toolCalls = new ToolCallObserver(),
        answer = new AnswerObserver();
      const observer = new StreamObserver({
        maxBytes: limits.maxResponseBytes,
        onValue(value) {
          answer.observe(value);
          toolCalls.observe(value);
          const responseId = value.response?.id ?? value.message?.id ?? (!value.type || value.type === 'message' ? value.id : null);
          if (typeof responseId === 'string') event({ kind: 'provider-response-identity', requestId, responseIdHash: hash(responseId) });
          const model = value.model ?? value.response?.model ?? value.message?.model;
          check(!model || model === route.resolvedModel, 'MODEL_FALLBACK', 'Unexpected resolved model.');
          const usage = usageObservation(value);
          if (usage)
            event({ kind: 'usage', requestId, modelHash: usage.model ? hash(usage.model) : null, usage: usage.usage, final: usage.final });
          // A provider that ends a stream with a failure (an error event, response.failed or response.incomplete) still answers
          // 200: name the failure so a CLI's reaction to it (a retry, an error exit) is read as the provider's, not the agent's.
          const failure =
            value.type === 'error' ||
            value.type === 'response.failed' ||
            value.type === 'response.incomplete' ||
            (value.error && typeof value.error === 'object' && !value.choices);
          if (failure) {
            const word = x => (typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(x) ? x : null);
            event({
              kind: 'provider-stream-error',
              requestId,
              failureType: word(value.type) ?? 'error',
              code:
                word(value.error?.code) ??
                word(value.error?.type) ??
                word(value.response?.error?.code) ??
                word(value.response?.incomplete_details?.reason)
            });
          }
          if (model) event({ kind: 'resolved-model', requestId, modelHash: hash(model) });
        }
      });
      // Validate nonstreaming responses before releasing them. SSE is bounded incrementally.
      const hold = scenarioTarget && continuation === 'late-settlement';
      if (stream && !admission && !hold) res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      const live = stream && !admission && !hold,
        settled = () => observed.some(e => e.kind === 'usage' && e.requestId === requestId && e.final === true);
      try {
        for await (const chunk of upstream.body) {
          observer.push(chunk);
          if (continuation === 'reconnect' && !injected) {
            injected = true;
            event({ kind: 'bench-continuation-fault', variant: 'reconnect', ...binding, requestId, productSuccess: false });
            res.destroy();
            controller.abort();
            return;
          }
          if (stream && !admission && !hold && !draining) {
            if (!res.write(chunk)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
            if (
              scenarioTarget &&
              continuation === 'cancelled-stream' &&
              !observed.some(e => e.kind === 'usage' && e.requestId === requestId && e.final === true)
            ) {
              draining = true;
              event({ kind: 'bench-stream-cancel', ...binding, ...origin, requestId, productSuccess: false });
              clearTimeout(timer);
              timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(settlementWaitMs, deadline - Date.now())));
              await new Promise(r => setTimeout(r, 0));
              res.destroy();
            }
          } else if (!draining) collected.push(Buffer.from(chunk));
        }
      } catch (e) {
        // A live-streamed response the client closed after reading its final usage was delivered; finish recording it.
        if (!(clientClosed && live && !draining && settled())) throw e;
      }
      if (clientClosed && !draining && !(live && settled())) {
        event({ kind: 'client-closed', requestId, afterFinalUsage: settled() });
        return;
      }
      observer.finish(stream ? undefined : Buffer.concat(collected).toString('utf8'));
      if (draining) {
        event({ kind: 'bench-stream-drained', ...binding, ...origin, requestId, productSuccess: false });
        return;
      }
      if (hold) {
        event({ kind: 'bench-late-held', ...binding, ...origin, requestId, productSuccess: false });
        const closed = await waitForSettlement(() => rootClosure(origin), Math.max(1, Math.min(settlementWaitMs, deadline - Date.now())));
        event({
          kind: closed ? 'bench-late-release' : 'bench-settlement-expired',
          ...binding,
          ...origin,
          requestId,
          finishEventId: closed?.eventId ?? null,
          productSuccess: false
        });
      }
      if (admission) admission.reserve(toolCalls.values(), requestId);
      if (!stream || admission || hold) {
        res.writeHead(200, { 'content-type': stream ? contentType : 'application/json', 'cache-control': 'no-store' });
        res.write(Buffer.concat(collected));
      }
      for (const call of toolCalls.values())
        event({ kind: 'model-tool-call', ...binding, requestId, callIdHash: hash(call.id), name: call.name, argsHash: hash(call.args) });
      if (answer.text)
        answers.set(requestId, { ...binding, text: answer.text, hash: hash(answer.text), turnHash: hash(answer.text.trim()), requestId });
      const claim = answer.claim();
      if (claim && !countTokens) event({ kind: 'answer-claim', ...binding, ...claim, requestId });
      if (!clientClosed) res.end();
      event({
        kind: 'response',
        requestId,
        bytes: observer.bytes,
        status: 200,
        completed: settled(),
        ...(clientClosed ? { clientClosed: 'after-final-usage' } : {})
      });
    } catch (e) {
      controller?.abort();
      if (draining) {
        event({ kind: 'bench-settlement-expired', ...binding, ...origin, requestId, productSuccess: false });
        return;
      }
      // The CLI closed its own connection (Codex drops the stream once it reads response.completed, before a live upstream
      // ends it). That is the client's choice, not a route violation: record whether final usage was already observed.
      if (clientClosed) {
        event({
          kind: 'client-closed',
          requestId,
          afterFinalUsage: observed.some(x => x.kind === 'usage' && x.requestId === requestId && x.final === true)
        });
        res.destroy();
        return;
      }
      // The profile's per-request stream wall (streamWallMs) ended an upstream response that was still running: name it, rather
      // than report a generic protocol failure (live round 12: a Codex response stalled 59 s after response.created).
      // Only the failure that abort caused (the reason itself, or an abort error while the wall is the signal's reason); any
      // other error keeps its own code, even after the wall fired.
      const streamWall = e === wall || e?.cause === wall || (e?.name === 'AbortError' && controller?.signal.reason === wall);
      const code = streamWall ? 'STREAM_WALL' : typeof e.code === 'string' ? e.code : 'PROTOCOL_FAILURE';
      event({
        kind: 'guard-rejection',
        code,
        method: req.method,
        path: /^\/[\w/?=&.-]{0,120}$/.test(req.url) ? req.url : '[unrecognized]'
      });
      if (res.headersSent) res.destroy();
      else reject(e.code === 'LOCAL_AUTH' ? 401 : e.code === 'TRAFFIC_BOUND' ? 429 : streamWall ? 504 : 502, code);
    } finally {
      clearTimeout(timer);
      if (controller) controllers.delete(controller);
      if (admitted) {
        active--;
        const waking = [...waiters];
        for (const wake of waking) wake();
      }
    }
  });
  server.on('connection', s => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket) => {
    event({ kind: 'guard-rejection', code: 'WEBSOCKET_NOT_APPROVED' });
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.requestTimeout = limits.streamWallMs;
  server.headersTimeout = Math.min(limits.streamWallMs, 10000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port,
    key,
    bindingKey,
    baseURL: `http://127.0.0.1:${port}/v1`,
    observed,
    get attempts() {
      return attempts;
    },
    async settle(waitMs = settlementWaitMs) {
      return Boolean(await waitForSettlement(() => active === 0, Math.min(waitMs, settlementWaitMs)));
    },
    async close() {
      closed = true;
      const waking = [...waiters];
      for (const wake of waking) wake();
      for (const c of controllers) c.abort();
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
      secret = '';
      answers.clear();
      turns.clear();
    }
  };
}
