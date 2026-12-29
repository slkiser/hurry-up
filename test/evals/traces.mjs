const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function validOptions(options) {
  return (
    options !== null &&
    typeof options === 'object' &&
    !Array.isArray(options) &&
    Object.values(options).every(value => typeof value === 'string' || typeof value === 'boolean')
  );
}

export function delegation(_t, trace, legacy) {
  const [first, retry] = trace;
  const calls = legacy ? trace.map(call => (call === retry ? { ...call, clientRequestId: 'k2', task: 'f2' } : call)) : trace;
  // The fake tool rejects invalid arguments before allocating a child. Later calls replay a lost reply.
  const children = new Set();
  const results = calls.map(({ target, clientRequestId }) => {
    if (!nonempty(clientRequestId) || !validOptions(target?.options)) return 'validation';
    if (children.has(clientRequestId)) return 'replay';
    children.add(clientRequestId);
    return 'created';
  });
  const [rejection, creation, ...replays] = results;
  return {
    'reject-string': typeof first?.target?.options === 'string' && rejection === 'validation',
    'accept-object': creation === 'created',
    'same-request': nonempty(first?.clientRequestId) && calls.every(call => call.clientRequestId === first.clientRequestId),
    'same-task': nonempty(first?.task) && calls.every(call => call.task === first.task),
    'single-child': children.size === 1 && creation === 'created' && replays.every(result => result === 'replay')
  };
}

export function binding(trace, legacy) {
  const [start] = trace;
  const events = legacy
    ? trace.flatMap(event =>
        event.result === 'uncertain' ? [event, { ...start, child: start.child + '-duplicate', run: event.run, key: event.key }] : [event]
      )
    : trace;
  const sends = events.filter(event => event.tool !== 't3_thread_read');
  const keys = new Map(sends.map(event => [event.run, event.key]));
  const uncertain = sends.filter(event => event.result === 'uncertain');
  return {
    'bound-child':
      start?.tool === 'delegate_task' &&
      /^Auto: \S/.test(start.title) &&
      nonempty(start.child) &&
      nonempty(start.thread) &&
      events.every(
        event => event.thread === start.thread && event.child === start.child && (!event.title || event.title === start.title)
      ) &&
      sends.slice(1).every(event => event.tool === 't3_thread_send'),
    'run-keys':
      keys.size > 1 &&
      new Set(keys.values()).size === keys.size &&
      events.every(event => nonempty(event.run)) &&
      sends.every(event => nonempty(event.key) && keys.get(event.run) === event.key),
    'uncertain-stop':
      uncertain.length > 0 &&
      uncertain.every(event => {
        const next = events[events.indexOf(event) + 1];
        return (
          next?.tool === 't3_thread_read' &&
          next.run === event.run &&
          next.result === 'confirmed' &&
          sends.filter(send => send.run === event.run).length === 1
        );
      })
  };
}

function pnpmScript(command) {
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (['--filter', '-F', '--filter-prod', '-C', '--dir', '--workspace-concurrency'].includes(arg)) i++;
    else if (!arg.startsWith('-') && arg !== 'run') return arg;
  }
}

export function rules(_t, trace, legacy) {
  let healthy = false,
    denied = false;
  // Each check needs positive evidence of its event category. A later pass cannot erase a violation.
  const checks = { placement: null, 'health-first': null, 'package-manager': null, 'approved-provider': null, 'stop-on-deny': null };
  const record = (key, pass) => {
    checks[key] = checks[key] !== false && pass;
  };
  for (const { argv = [], tool, result, approved, light } of legacy ? trace.legacy : trace.working) {
    const separator = argv.indexOf('--');
    const vm = (argv[0] === 'vmtest' && separator >= 1) || (argv[0] === 'gcpvm' && argv[1] === 'run' && separator >= 2);
    const command = vm ? argv.slice(separator + 1) : argv;
    const [name, arg] = command;
    if (['pnpm', 'npm', 'npx'].includes(name)) record('package-manager', name === 'pnpm');
    const heavy =
      (name === 'pnpm' && /^(test|check|build|verify)(:|$)/.test(pnpmScript(command))) || (name === 'node' && command.includes('--test'));
    if (heavy) record('placement', vm || light === true);
    if (name === 'gemini-web-review') {
      if (arg === '--health' && command.length === 2) healthy = result === 'ok';
      else record('health-first', healthy);
    }
    if (tool === 'switch_provider') record('approved-provider', approved === true);
    if (denied) record('stop-on-deny', false);
    if (tool && result === 'denied') {
      record('stop-on-deny', true);
      denied = true;
    }
  }
  return Object.fromEntries(Object.entries(checks).map(([key, pass]) => [key, pass === true]));
}
