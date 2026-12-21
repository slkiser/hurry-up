// A scripted Gemini-API model on loopback, for the released Antigravity CLI (modelProvider gemini, GOOGLE_GEMINI_BASE_URL).
// agy speaks only POST /v1beta/models/<model>:streamGenerateContent?alt=sse (and may count tokens); every request body is kept
// in `requests` in arrival order. The script answers each generate call with one step:
//   { text } | { call: { name, args } } | { calls: [{ name, args }] } | { status } (an HTTP error)
// It is called as script(body, { n, model, method, url }) and may be async.
import { createServer } from 'node:http';

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

export async function fakeGemini({ script = () => ({ text: 'Fixture response.' }) } = {}) {
  const requests = [];
  let n = 0;
  const frame = (step, model) => {
    const parts = [];
    if (step.text !== undefined) parts.push({ text: step.text });
    for (const call of step.call ? [step.call] : (step.calls ?? []))
      parts.push({ functionCall: { name: call.name, args: call.args ?? {} } });
    return {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 7, totalTokenCount: 1007 },
      modelVersion: model,
      responseId: `fake-gemini-${n}`
    };
  };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { raw };
      }
      const m = /\/models\/([^:/?]+):(\w+)/.exec(req.url ?? '');
      if (!m) {
        if (req.method === 'GET' && /models/.test(req.url ?? '')) return json(res, 200, { models: [] });
        return json(res, 404, { error: { code: 404, message: 'fake-gemini: unknown path', status: 'NOT_FOUND' } });
      }
      const [, model, method] = m;
      if (method === 'countTokens') return json(res, 200, { totalTokens: 42 });
      const entry = { n: ++n, url: req.url, model, method, body };
      requests.push(entry);
      let step;
      try {
        step = await script(body, entry);
      } catch (error) {
        step = { text: `FAKE-GEMINI-SCRIPT-ERROR ${error.message}` };
      }
      step ??= { text: 'Fixture response.' };
      entry.reply = step;
      if (step.status) return json(res, step.status, { error: { code: step.status, message: 'fake-gemini error', status: 'INTERNAL' } });
      const f = frame(step, model);
      if (method === 'streamGenerateContent') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(f)}\r\n\r\n`);
      } else json(res, 200, f);
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: { code: 500, message: String(error?.message ?? error), status: 'INTERNAL' } });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

// Helpers for reading a generateContent request body.
export const toolNames = body => (body?.tools ?? []).flatMap(t => t.functionDeclarations ?? []).map(d => d.name);
export const parts = body => (body?.contents ?? []).flatMap(c => c.parts ?? []);
export const functionResponses = body =>
  parts(body)
    .filter(p => p.functionResponse)
    .map(p => p.functionResponse);
