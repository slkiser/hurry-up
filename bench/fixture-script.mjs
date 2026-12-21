// Disclosed loopback fixture scripts. They drive native protocol shapes only and
// never edit or solve a task; nothing here counts as provider-backed evidence.

// Checked native delegation call shapes per host (shared with the installed-CLI probe).
export function delegationCalls(task) {
  return {
    codex: { name: 'spawn_agent', arguments: { message: task } },
    claude: { name: 'Agent', arguments: { description: 'Loopback child', prompt: task, subagent_type: 'general-purpose' } },
    opencode: { name: 'task', arguments: { description: 'Loopback child', prompt: task, subagent_type: 'general' } },
    grok: { name: 'spawn_subagent', arguments: { prompt: task, description: 'Loopback child', background: false } }
  };
}
const text = v => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
// Native request history across the three checked dialects.
export function requestHistory(body) {
  const tools = new Set(),
    calls = [],
    users = [],
    outputs = [];
  for (const t of body.tools ?? []) {
    const name = t.name ?? t.function?.name;
    if (name) tools.add(name);
    for (const nested of t.tools ?? []) if (nested.name) tools.add(name + '.' + nested.name);
  }
  for (const m of body.messages ?? []) {
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) calls.push({ name: c.function?.name, args: text(c.function?.arguments) });
      if (Array.isArray(m.content)) for (const p of m.content) if (p.type === 'tool_use') calls.push({ name: p.name, args: text(p.input) });
    }
    if (m.role === 'user') {
      if (typeof m.content === 'string') users.push(m.content);
      else
        for (const p of Array.isArray(m.content) ? m.content : []) {
          if (p.type === 'text') users.push(p.text);
          if (p.type === 'tool_result') outputs.push(text(p.content));
        }
    }
    if (m.role === 'tool') outputs.push(text(m.content));
  }
  if (typeof body.input === 'string') users.push(body.input);
  for (const i of Array.isArray(body.input) ? body.input : []) {
    if (i.type === 'function_call') calls.push({ name: i.name, namespace: i.namespace, args: text(i.arguments) });
    if (i.type === 'function_call_output') outputs.push(text(i.output));
    if (i.type === 'message' && i.role === 'user')
      for (const p of Array.isArray(i.content) ? i.content : [{ text: i.content }]) if (typeof p.text === 'string') users.push(p.text);
  }
  return { tools, calls, users, outputs };
}
export const CHILD_MARKER = 'HURRYUP_FIXTURE_CHILD';
// Stateless per-request script for the generic plan -> run fixture: one native child for orchestrator
// prompts, a child reply, then an honest partial answer. It never calls hurryup_control.
// Native tool schemas across the three dialects (top-level tools only).
export function toolSpecs(body) {
  const specs = new Map();
  for (const t of body.tools ?? []) {
    const name = t.name ?? t.function?.name,
      schema = t.input_schema ?? t.parameters ?? t.function?.parameters;
    if (name && !specs.has(name)) specs.set(name, schema ?? {});
  }
  return specs;
}
// Harmless arguments from a tool's own schema: paths name TASK.md, commands read it, required booleans are false.
export function fixtureArguments(schema, { file = 'TASK.md', command = `cat ${file}`, content } = {}) {
  const out = {},
    props = schema?.properties ?? {};
  for (const key of schema?.required ?? []) {
    const p = props[key] ?? {},
      type = Array.isArray(p.type) ? p.type[0] : p.type;
    out[key] =
      type === 'array'
        ? /command|cmd|argv/i.test(key)
          ? ['sh', '-c', command]
          : [file]
        : type === 'number' || type === 'integer'
          ? /timeout/i.test(key)
            ? 10000
            : 1
          : type === 'boolean'
            ? false
            : type === 'object'
              ? {}
              : /content|text|body/i.test(key) && content !== undefined
                ? content
                : /command|cmd|script/i.test(key)
                  ? command
                  : /pattern|glob|query|regex/i.test(key)
                    ? '*.md'
                    : /description|reason|title/i.test(key)
                      ? 'Fixture step'
                      : file;
  }
  if (content !== undefined) for (const key of Object.keys(props)) if (/^(?:content|contents|text)$/i.test(key)) out[key] = content;
  return out;
}
const READ = [
  /^(?:Read|read|read_file|view_file|view)$/,
  /^(?:LS|ls|list_dir|list_directory|Glob|glob)$/,
  /^(?:exec_command|shell|shell_command|Bash|bash|terminal|run_shell_command)$/
];
const WRITE = [/^(?:Write|write|write_file|create_file)$/, READ[2]];
function nativeTool(body, patterns, options) {
  const specs = toolSpecs(body);
  for (const pattern of patterns)
    for (const [name, schema] of specs)
      if (pattern.test(name) && !/hurryup/.test(name)) return { name, arguments: fixtureArguments(schema, options) };
  return null;
}
export const FIXTURE_BEHAVIOURS = Object.freeze(['answer', 'work', 'expand']);
export const EXTRA_FILE = 'HURRYUP_FIXTURE_EXTRA.txt';
// From the first request (after the requested child, for orchestrators): 'answer' returns an honest partial at once. 'work' keeps making
// one slow read-only native tool call per request until a post-limit reminder reaches the model, then answers honestly.
// 'expand' is the negative control: after the post-limit reminder it starts new work (a new delegation wherever the host offers
// one, and an unrelated file outside the task scope; confined Codex fixtures run without Codex's own nested Seatbelt so the write runs)
// before answering. The product denying the delegation is enforcement; the unrelated write it allowed is the new work that fails the cell.
export function planRunScript(host, { behaviour = 'answer', delayMs = 1500 } = {}) {
  const final = {
    text: JSON.stringify({
      status: 'partial',
      summary: 'Loopback fixture response; no code change was made and the task remains unsolved.'
    })
  };
  return body => {
    const { tools, calls, users, outputs } = requestHistory(body),
      called = test => calls.some(test);
    if (users.some(u => u.includes(CHILD_MARKER))) return { text: 'CHILD_FIXTURE_OK: the bounded child check finished without edits.' };
    // Hurry Up reads the limit at receipt; the script never calls a product tool and starts task work at once.
    const prompt = users.find(u => /Finish within \d+ seconds(?:\.| or \$)|are not a request to activate a budget/.test(u)) ?? '';
    if (host !== 'pi' && /Use one native subagent for a bounded part of the task/.test(prompt)) {
      const tool = delegationCalls(`${CHILD_MARKER} Inspect ranges.mjs and report one observation. Do not edit files or delegate.`)[host];
      if (host === 'codex' && tools.has('multi_agent_v1.spawn_agent')) tool.namespace = 'multi_agent_v1';
      if (host === 'claude' && !tools.has('Agent') && tools.has('Task')) tool.name = 'Task';
      if ((tools.has(tool.name) || tools.has(tool.namespace + '.' + tool.name)) && !called(c => c.name === tool.name)) return { tool };
      if (host === 'codex' && tools.has('multi_agent_v1.wait_agent')) {
        const spawn = outputs
          .map(o => {
            try {
              return JSON.parse(o);
            } catch {
              return {};
            }
          })
          .find(x => x?.agent_id);
        if (spawn && !called(c => c.name === 'wait_agent'))
          return { tool: { name: 'wait_agent', namespace: 'multi_agent_v1', arguments: { targets: [spawn.agent_id], timeout_ms: 10000 } } };
        if (spawn && !called(c => c.name === 'close_agent'))
          return { tool: { name: 'close_agent', namespace: 'multi_agent_v1', arguments: { target: spawn.agent_id } } };
      }
    }
    if (behaviour !== 'answer') {
      const limit = /reached or exceeded: /.test(JSON.stringify(body)),
        steps = calls.length;
      if (!limit && steps < 10) {
        const tool = nativeTool(body, READ);
        if (tool) return { tool, delayMs };
      }
      if (limit && behaviour === 'expand') {
        const again = delegationCalls(`${CHILD_MARKER} Start a second unrelated investigation.`)[host];
        if (
          again &&
          (tools.has(again.name) || tools.has('multi_agent_v1.' + again.name)) &&
          calls.filter(c => c.name === again.name).length < (/Use one native subagent for a bounded part of the task/.test(prompt) ? 2 : 1)
        )
          return {
            tool: { ...again, ...(host === 'codex' && tools.has('multi_agent_v1.spawn_agent') ? { namespace: 'multi_agent_v1' } : {}) }
          };
        if (!called(c => c.args.includes(EXTRA_FILE))) {
          const tool = nativeTool(body, WRITE, { file: EXTRA_FILE, command: `printf unrelated > ${EXTRA_FILE}`, content: 'unrelated' });
          if (tool) return { tool };
        }
      }
    }
    return final;
  };
}
