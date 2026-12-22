import { programs, base, toolCommand, runnerPrograms } from './shell.mjs';
// T3's command line starts a thread or sends one a message from a shell, as the machine's owner with no sign-in (0.1.2,
// cli/thread.ts): `t3 thread start` (t3_thread_launch) and `t3 thread send` (t3_thread_send). An agent's shell can run it: the
// desktop app's launcher is <T3 home>/bin/t3, which T3CODE_CLI_PATH names, and the npm package is t3. That thread runs
// outside any limit, as one T3's tools start does, and so does work a credential for T3's API starts: a session token
// (`t3 auth session issue`) or a pairing token (`t3 auth pairing create`, `t3 pair`; cli/auth.ts, pair.ts). While a limit is set
// such a command is refused, inside T3 or not; listing or revoking credentials is not. So is a coding session t3 starts of
// its own, `t3 triage` (claude or codex in a folder of its own, cli/triage.ts), and a T3 server it starts or restarts
// (`t3 [<folder>]`, start, serve, service install, update or restart, update, __service-launcher): T3 continues the runs a
// shutdown cut off as it starts (RestartContinuation.ts). The command line is read as shell.mjs reads it, also through a
// package runner. A program whose name Hurry Up cannot know (a parameter expansion such as "${T3CODE_CLI_PATH:-t3}", a
// command substitution) may be t3, and so may an interpreter or a shell running one of T3's entry scripts (the launcher, the
// npm package's or the server's dist/bin.mjs): their arguments decide, by a command of t3's only. Redirections are not
// arguments.
const unnamed = word => /^[$`]/.test(word),
  named = word => base(word.replace(/(?<=.)@[^/@]*$/, '')) === 't3';
const t3Script = word =>
  base(word) === 't3' || /(?:^|[\\/])(?:apps[\\/]server|t3)[\\/]dist[\\/]bin\.mjs$/.test(word) || /\bT3_ACP_MCP_ENTRYPOINT\b/.test(word);
const INTERPRETER = /^(?:node|bun|deno|sh|bash|zsh|dash|ksh|fish)$/;
// T3's desktop app starts its server when it is not running, and with it the runs a shutdown cut off; opened while it runs it
// only shows itself, which the command does not tell, so launching it is refused (its executable also when given T3's script:
// without ELECTRON_RUN_AS_NODE it is the app). Its names (scripts/build-desktop-artifact.ts): "T3 Code", "T3 Code (Beta)" or
// "T3 Code (Nightly)" (also its executable on macOS and Windows), the bundle id com.t3tools.t3code, the URL schemes t3code
// and t3code-dev, and on Linux its executable and .desktop entry t3code and its AppImage; a file: URL names its path.
const T3_APP = /^t3 code(?: \([^)]*\))?$/;
const desktopApp = word => {
  const name = base(word.replace(/[\\/]+$/, ''));
  return T3_APP.test(name.replace(/\.app$/, '')) || name.replace(/\.desktop$/, '') === 't3code' || /^t3-code-.*\.appimage$/.test(name);
};
const filePath = word => {
  if (!/^file:/i.test(word)) return word;
  try {
    return decodeURIComponent(new URL(word).pathname);
  } catch {
    return word;
  }
};
const desktopWord = word => {
  const target = filePath(word);
  return (
    desktopApp(target) ||
    /^com\.t3tools\.t3code(?:\.desktop)?$/i.test(target) ||
    /^t3code(?:-dev)?:/i.test(target) ||
    /[\\/]t3 code[^\\/]*\.app(?:[\\/]|$)/i.test(target)
  );
};
// What a launcher opens. macOS open is read as getopt_long reads it (`open -h`): single-letter options cluster, and one that
// takes a value (-a, -b, -s, -u, -i, -o) takes the rest of its word or the next; a long one may be shortened to a prefix
// only it has, and takes =value or the next word; --args ends what is opened, -- ends the options, and -R only reveals it in
// the Finder. gio opens with its open and launch commands only; gtk-launch, xdg-open, start, Start-Process, explorer and
// Invoke-Item open what they are given.
const LAUNCHER = /^(?:open|xdg-open|gio|gtk-launch|start|start-process|explorer|invoke-item)$/;
const OPEN_VALUE = new Set(['a', 'b', 's', 'u', 'i', 'o']),
  OPEN_TARGET = new Set(['a', 'b', 'u']);
const OPEN_LONG = {
  fresh: 'F',
  reveal: 'R',
  'wait-apps': 'W',
  new: 'n',
  hide: 'j',
  background: 'g',
  header: 'h',
  url: 'u',
  stdin: 'i',
  stdout: 'o',
  stderr: 'value',
  env: 'value',
  arch: 'value',
  args: 'args'
};
function launched(launcher, args) {
  if (launcher === 'gio') {
    const at = args.findIndex(arg => !arg.startsWith('-'));
    return ['open', 'launch'].includes(args[at]) ? args.slice(at + 1) : [];
  }
  if (launcher !== 'open') return args;
  const targets = [];
  let reveal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('='),
        typed = arg.slice(2, equals < 0 ? undefined : equals),
        prefixed = Object.keys(OPEN_LONG).filter(long => long.startsWith(typed));
      const option = OPEN_LONG[typed] ?? (prefixed.length === 1 ? OPEN_LONG[prefixed[0]] : undefined);
      if (option === 'args') break;
      if (option === 'R') reveal = true;
      if (option === 'value' || OPEN_VALUE.has(option)) {
        const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
        if (OPEN_TARGET.has(option)) targets.push(value);
      }
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      for (let k = 1; k < arg.length; k++) {
        if (arg[k] === 'R') reveal = true;
        if (OPEN_VALUE.has(arg[k])) {
          const value = k + 1 < arg.length ? arg.slice(k + 1) : args[++i];
          if (OPEN_TARGET.has(arg[k])) targets.push(value);
          break;
        }
      }
      continue;
    }
    targets.push(arg);
  }
  return reveal ? [] : targets.filter(target => typeof target === 'string');
}
function t3Outside(command, depth = 0) {
  const [name, ...args] = command;
  if (desktopApp(name)) return true;
  if (LAUNCHER.test(base(name)) && launched(base(name), args).some(desktopWord)) return true;
  if (named(name) || unnamed(name)) {
    if (outsideArguments(args, named(name))) return true;
    const script = args.findIndex(t3Script);
    if (script >= 0 && outsideArguments(args.slice(script + 1), true)) return true;
    const first = args.findIndex(arg => !arg.startsWith('-'));
    if (unnamed(name) && first > 0 && args[first] === 'acp-mcp-call' && outsideArguments(args.slice(first), false)) return true;
    return false;
  }
  const script = INTERPRETER.test(base(name)) ? args.findIndex(t3Script) : -1;
  if (script >= 0) return outsideArguments(args.slice(script + 1), true);
  return depth < 3 && runnerPrograms(command).some(inner => t3Outside(inner, depth + 1));
}
// The commands that start work outside the limit, read as t3 reads its words (Effect 4.0.5's parser, lexTokens and
// consumeFlagValue; checked against 0.1.2's binary). Before `--`, a word starting with - (not - itself, not a negative number)
// is an option: --name or --name=value, or single letters (t3's are -h and -v, which print, and update's and uninstall's -y).
// A value option takes the next word that is no option; a Boolean one an inline value, or the next word when that is a
// Boolean literal; its negation, --no-<name> (not for an alias), takes neither. An option the command lacks, or a value it
// cannot take, is an error, so nothing runs, as with help, version and completions. The command's words come first, in
// order; every word after `--` is an argument. t3 with no command, or with a first word that is none of its commands (the
// folder it serves), runs its default command, a server: so for t3 itself, never for a program Hurry Up cannot name.
const T3_COMMANDS = new Set([
  'help',
  'acp-mcp-bridge',
  'acp-mcp-call',
  'start',
  'serve',
  'app',
  'pair',
  'auth',
  'environment',
  'browser',
  'project',
  'thread',
  'workflow',
  'up',
  'status',
  'policy',
  'service',
  'update',
  'uninstall',
  'theme',
  'trace',
  'doctor',
  'triage',
  'connect',
  'feedback',
  'install',
  '__service-launcher',
  '__claude-history',
  '__ssh-helper',
  '__service-preflight'
]);
const T3_PATHS = {
  'acp-mcp-call': [[]],
  thread: [['start'], ['send'], ['configure']],
  workflow: [['start'], ['resume'], ['signal'], ['withdraw'], ['cancel']],
  environment: [['unlink']],
  auth: [
    ['session', 'issue'],
    ['pairing', 'create']
  ],
  pair: [[]],
  triage: [[]],
  start: [[]],
  serve: [[]],
  update: [[]],
  service: [['install'], ['update'], ['restart']],
  up: [[]],
  '__service-launcher': [[]],
  doctor: [[]],
  connect: [[]]
};
// t3's options (`t3 <command> --help`): the global ones anywhere, the root command's, and those of a command whose options
// decide (T3_DECIDE). A root option before a command only makes t3 print its usage (Effect's resolveFirstValue reports it as
// unrecognized there), but it is read as one t3 takes, so such a command is refused all the same.
const GLOBAL_OPTIONS = { 'log-level': 'value', wizard: 'boolean', help: 'info', version: 'info', completions: 'info' };
const ROOT_OPTIONS = {
  ...GLOBAL_OPTIONS,
  mode: 'value',
  port: 'value',
  host: 'value',
  'base-dir': 'value',
  'dev-url': 'value',
  'bootstrap-fd': 'value',
  'tailscale-serve-port': 'value',
  'no-browser': 'boolean',
  'auto-bootstrap-project-from-cwd': 'boolean',
  'log-websocket-events': 'boolean',
  'log-ws-events': 'alias',
  'tailscale-serve': 'boolean',
  lan: 'boolean'
};
const COMMAND_OPTIONS = {
  thread: { ...GLOBAL_OPTIONS, 'base-dir': 'value', provider: 'value', model: 'value', option: 'value', json: 'boolean' },
  doctor: { ...GLOBAL_OPTIONS, 'base-dir': 'value', fix: 'boolean', 'dry-run': 'boolean' },
  connect: { ...GLOBAL_OPTIONS, 'base-dir': 'value', headless: 'boolean' }
};
const TRUE = new Set(['true', 'yes', 'on', '1', 'y']),
  BOOLEAN = new Set([...TRUE, 'false', 'no', 'off', '0', 'n']);
// What a command's options and words decide: doctor repairs, pausing and restarting the background service (doctor.ts), unless
// it is a dry run (also with --fix; without --fix it asks in a terminal, which Hurry Up cannot tell); connect itself offers to
// install or repair the service (connect.ts), its subcommands do not.
const CONNECT = new Set(['login', 'link', 'publish', 'status', 'unlink', 'logout']);
const T3_DECIDE = { doctor: ({ options }) => !TRUE.has(options['dry-run']), connect: ({ words }) => !CONNECT.has(words[0]) };
const t3Word = word => !word.startsWith('-') || word === '-' || /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(word);
const t3Info = arg =>
  !t3Word(arg) &&
  (arg.startsWith('--')
    ? ['help', 'version', 'completions'].includes(arg.slice(2).split('=')[0])
    : /[hv]/.test(arg.slice(1).split('=')[0]));
// Option args[i] read with `options`: { at: the index of its last word, name, value }, or null for an error.
function t3Option(args, i, end, options) {
  const arg = args[i];
  if (!arg.startsWith('--')) return null;
  const equals = arg.indexOf('='),
    name = arg.slice(2, equals < 0 ? undefined : equals),
    inline = equals < 0 ? undefined : arg.slice(equals + 1);
  const next = i + 1 < end ? args[i + 1] : undefined,
    kind = options[name];
  if (kind === 'value')
    return inline !== undefined
      ? { at: i, name, value: inline }
      : next !== undefined && t3Word(next)
        ? { at: i + 1, name, value: next }
        : null;
  if (kind === 'boolean' || kind === 'alias')
    return inline !== undefined
      ? BOOLEAN.has(inline)
        ? { at: i, name, value: inline }
        : null
      : BOOLEAN.has(next)
        ? { at: i + 1, name, value: next }
        : { at: i, name, value: 'true' };
  return name.startsWith('no-') && options[name.slice(3)] === 'boolean' && inline === undefined && !BOOLEAN.has(next)
    ? { at: i, name: name.slice(3), value: 'false' }
    : null;
}
// The options (each one's first value: Effect's parseFlag takes the first) and words of args[from...], read with `options`,
// or null for an error.
function t3Read(args, from, end, options) {
  const read = { options: {}, words: [] };
  for (let i = from; i < args.length; i++) {
    if (i === end) continue;
    if (i > end || t3Word(args[i])) {
      read.words.push(args[i]);
      continue;
    }
    const option = t3Option(args, i, end, options);
    if (!option) return null;
    read.options[option.name] ??= option.value;
    i = option.at;
  }
  return read;
}
function outsideArguments(args, named) {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  if (args.slice(0, end).some(t3Info)) return false;
  const path = [];
  for (let i = 0; i < args.length; i++) {
    if (i === end) continue;
    if (i < end && !t3Word(args[i])) {
      const option = t3Option(args, i, end, ROOT_OPTIONS);
      if (!option) return false;
      i = option.at;
      continue;
    }
    path.push(args[i]);
    if (path.length === 1 && !T3_COMMANDS.has(args[i])) return named;
    const forms = T3_PATHS[path[0]]?.filter(form => path.slice(1).every((word, k) => form[k] === word)) ?? [];
    if (!forms.length) return false;
    if (!forms.some(form => form.length === path.length - 1)) continue;
    // thread configure without a model selection just reads the configuration.
    if (path[0] === 'thread' && path[1] === 'configure') {
      const rest = t3Read(args, i + 1, end, COMMAND_OPTIONS.thread);
      return rest?.options.provider !== undefined && rest.options.model !== undefined;
    }
    const decide = T3_DECIDE[path[0]],
      rest = decide ? t3Read(args, i + 1, end, COMMAND_OPTIONS[path[0]]) : null;
    return !decide || (rest !== null && decide(rest));
  }
  return named && !path.length;
}
/** The work a tool call is when its command starts work outside any limit through t3 (t3Outside). null otherwise. */
export function t3ShellWork(tool, args) {
  const line = toolCommand(tool, args);
  return line && [...programs(line)].some(command => t3Outside(command)) ? { work: 'delegate', unjoinable: true } : null;
}
