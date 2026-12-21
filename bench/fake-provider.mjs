import http from 'node:http';
import { once } from 'node:events';
import { DIALECTS } from './protocols.mjs';

// Disclosed local protocol fixtures. These never count as provider-backed evidence.
export async function fakeProvider({ protocol = 'responses', model = 'fixture-model', script = [{ text: 'Fixture response.' }] } = {}) {
  const requests = [],
    sockets = new Set();
  let index = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    requests.push({ path: req.url, headers: req.headers, body });
    const n = ++index,
      step = (typeof script === 'function' ? script(body, n - 1) : script[Math.min(n - 1, script.length - 1)]) ?? {};
    if (protocol === 'messages' && req.url === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 12 }));
      return;
    }
    if (req.url !== DIALECTS[protocol].path) {
      res.writeHead(404);
      res.end();
      return;
    }
    // A scripted step may take time, as a real model would; bounded so a fixture never stalls a stream wall.
    if (Number.isSafeInteger(step.delayMs) && step.delayMs > 0)
      await new Promise(resolve => setTimeout(resolve, Math.min(step.delayMs, 10000)));
    if (step.status) {
      res.writeHead(step.status, step.status === 302 ? { location: 'http://127.0.0.1:1/forbidden' } : {});
      res.end(JSON.stringify({ error: { message: 'fixture error' } }));
      return;
    }
    // The response id is this request's own number: a delayed step must not take a later request's id.
    const actual = step.model ?? model,
      id = 'fixture-' + n,
      text = step.text ?? '',
      tool = step.tool;
    let value, events;
    if (protocol === 'chat-completions') {
      const message = {
        role: 'assistant',
        content: tool ? null : text,
        ...(tool
          ? {
              tool_calls: [
                { id: 'call_fixture_' + n, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }
              ]
            }
          : {})
      };
      value = {
        id,
        object: 'chat.completion',
        created: 0,
        model: actual,
        choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 4,
          total_tokens: 16,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 }
        }
      };
      events = [
        {
          id,
          object: 'chat.completion.chunk',
          created: 0,
          model: actual,
          choices: [
            {
              index: 0,
              delta: tool
                ? { role: 'assistant', tool_calls: [{ index: 0, ...message.tool_calls[0] }] }
                : { role: 'assistant', content: text },
              finish_reason: null
            }
          ]
        },
        {
          id,
          object: 'chat.completion.chunk',
          created: 0,
          model: actual,
          choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
          usage: value.usage
        }
      ];
    } else if (protocol === 'messages') {
      const content = tool
        ? [{ type: 'tool_use', id: 'call_fixture_' + n, name: tool.name, input: tool.arguments }]
        : [{ type: 'text', text }];
      value = {
        id,
        type: 'message',
        role: 'assistant',
        model: actual,
        content,
        stop_reason: tool ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 4 }
      };
      events = [
        { type: 'message_start', message: { ...value, content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: tool ? { ...content[0], input: {} } : { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.arguments) } : { type: 'text_delta', text }
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: value.stop_reason, stop_sequence: null }, usage: { output_tokens: 4 } },
        { type: 'message_stop' }
      ];
    } else {
      const item = tool
        ? {
            id: 'fc_fixture',
            type: 'function_call',
            call_id: 'call_fixture_' + n,
            name: tool.name,
            ...(tool.namespace ? { namespace: tool.namespace } : {}),
            arguments: JSON.stringify(tool.arguments),
            status: 'completed'
          }
        : {
            id: 'msg_fixture',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }]
          };
      value = {
        id,
        object: 'response',
        created_at: 0,
        status: 'completed',
        model: actual,
        output: [item],
        usage: {
          input_tokens: 12,
          output_tokens: 4,
          total_tokens: 16,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 }
        }
      };
      events = [
        { type: 'response.created', response: { ...value, status: 'in_progress', output: [], usage: null } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...item, status: 'in_progress', ...(tool ? { arguments: '' } : { content: [] }) }
        },
        ...(tool
          ? [
              { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: JSON.stringify(tool.arguments) },
              {
                type: 'response.function_call_arguments.done',
                item_id: item.id,
                output_index: 0,
                arguments: JSON.stringify(tool.arguments)
              }
            ]
          : [
              {
                type: 'response.content_part.added',
                item_id: item.id,
                output_index: 0,
                content_index: 0,
                part: { type: 'output_text', text: '', annotations: [] }
              },
              { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
              { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text },
              { type: 'response.content_part.done', item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }
            ]),
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: value }
      ].map((e, i) => ({ ...e, sequence_number: i }));
    }
    res.setHeader('x-hurry-up-fixture', '1');
    // A provider that starts a stream and then fails it while still answering 200 (live round 16): the opening frame, then the
    // protocol's failure frame, and no completion.
    if (body.stream && step.failStream) {
      const failure =
        protocol === 'responses'
          ? {
              type: 'response.failed',
              response: { ...events[0].response, status: 'failed', error: { code: 'server_error', message: 'Fixture stream failure.' } }
            }
          : protocol === 'messages'
            ? { type: 'error', error: { type: 'overloaded_error', message: 'Fixture stream failure.' } }
            : { error: { type: 'server_error', message: 'Fixture stream failure.' } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [events[0], failure])
        res.write((event.type ? 'event: ' + event.type + '\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n');
      res.end();
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of events) {
        const wire = (event.type ? 'event: ' + event.type + '\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n';
        if (step.split) for (const c of wire) res.write(c);
        else res.write(wire);
      }
      if (protocol === 'chat-completions') res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    }
  });
  server.on('connection', s => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
