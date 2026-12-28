import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { posix, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from '../src/value.mjs';

// Shell syntax shared by T3 hand-off checks and the Codex terminal guard. Parse literal
// scripts and substitutions without executing commands or expanding variables.
const SEPARATORS = ';&|()\n';
// The end of the substitution whose "(" is at i: its matching ")", past quoted text.
function closing(text, i) {
  let depth = 0,
    quote = null;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"') i++;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '\\') i++;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return text.length;
}
function backquoted(text, i) {
  for (i++; i < text.length && text[i] !== '`'; i++) if (text[i] === '\\') i++;
  return i;
}
// Arithmetic itself is not a command, but its substitutions run.
function substitute(text, i, found) {
  const close = closing(text, i + 1);
  if (text[i + 2] === '(') substitutions(text.slice(i + 3, close - 1), found);
  else found.push(text.slice(i + 2, close));
  return close;
}
// The scripts substituted in text where quotes are literal (an expanding heredoc's body, arithmetic).
function substitutions(text, found) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '$' && text[i + 1] === '(') i = substitute(text, i, found);
    else if (text[i] === '`') {
      const close = backquoted(text, i);
      found.push(text.slice(i + 1, close));
      i = close;
    }
  }
}
// Keep redirections separate from quoted arguments. A later fd 0 redirect overrides a pipe or earlier redirect.
function commands(text) {
  const all = [],
    heredocs = [];
  let words = [],
    word = null,
    quote = null,
    redirect = null,
    pipeline = 0;
  const end = () => {
    if (word === null) return;
    if (redirect === '<<<') words.input = (words.input ?? '') + word + '\n';
    else if (redirect === '<' || redirect === '<>') words.redirected = !terminalPath(word);
    else if (redirect === '<&') words.redirected = word === '-';
    else if (!redirect) words.push(word);
    word = null;
    redirect = null;
  };
  const split = () => {
    end();
    if (words.length || words.input !== undefined || words.scripts) {
      words.pipeline = pipeline;
      all.push(words);
    }
    words = [];
    redirect = null;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i],
      next = text[i + 1] ?? '';
    if ((!quote || quote === '"') && ((ch === '$' && next === '(') || ch === '`')) {
      const close = ch === '$' ? substitute(text, i, (words.scripts ??= [])) : backquoted(text, i);
      if (ch === '`') (words.scripts ??= []).push(text.slice(i + 1, close));
      word = (word ?? '') + text.slice(i, close + 1);
      i = close;
    } else if (quote === "$'") {
      // ANSI-C quoting ($'...'): backslash escapes are decoded.
      if (ch === "'") quote = null;
      else if (ch === '\\') {
        const code = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(text.slice(i + 1));
        if (code) {
          word += String.fromCodePoint(Math.min(parseInt(code[1] ?? code[2] ?? code[3] ?? code[4], code[4] ? 8 : 16), 0x10ffff));
          i += code[0].length;
        } else {
          const e = text[++i] ?? '';
          word += { n: '\n', t: '\t', r: '\r', e: '\x1b', E: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v' }[e] ?? e;
        }
      } else word += ch;
    } else if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && /["\\$`]/.test(next)) word += text[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= '';
    } else if (ch === '$' && next === "'") {
      quote = "$'";
      word ??= '';
      i++;
    } else if (ch === '$' && next === '"') {
      quote = '"';
      word ??= '';
      i++;
    }
    // A # that starts a word starts a comment, to the end of the line.
    else if (ch === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '\\' && next === '\n') i++;
    // A backslash escapes a shell character; any other (a Windows path's) is kept.
    else if (ch === '\\' && /[\s'"\\$`;&|()<>]/.test(next)) word = (word ?? '') + text[++i];
    // (( ... )) that starts a command is arithmetic: only the scripts substituted inside it run.
    else if (ch === '(' && next === '(' && word === null && words.every(w => LEADING.has(w))) {
      const close = closing(text, i);
      substitutions(text.slice(i + 2, close - 1), (words.scripts ??= []));
      i = close;
    }
    // Only a here-string or heredoc on fd 0 replaces standard input.
    else if (ch === '<' && next === '<') {
      const inputFd = /^\d+$/.test(word ?? '') ? Number(word) : null;
      if (inputFd !== null) word = null;
      end();
      if (!inputFd) words.redirected = true;
      if (text[i + 2] === '<') {
        i += 2;
        redirect = '<<<';
        continue;
      }
      let j = i + 2;
      const strip = text[j] === '-';
      if (strip) j++;
      while (text[j] === ' ' || text[j] === '\t') j++;
      let delimiter = '',
        quoted = false;
      for (; j < text.length && !/[\s;&|()<>]/.test(text[j]); j++) {
        if (text[j] === "'" || text[j] === '"') {
          const close = text.indexOf(text[j], j + 1);
          quoted = true;
          delimiter += text.slice(j + 1, close < 0 ? text.length : close);
          j = close < 0 ? text.length : close;
        } else if (text[j] === '\\') {
          quoted = true;
          delimiter += text[++j] ?? '';
        } else delimiter += text[j];
      }
      if (delimiter) heredocs.push({ words, delimiter, strip, quoted });
      i = j - 1;
    } else if (ch === '<' || (ch === '>' && next !== '=') || (ch === '&' && next === '>')) {
      const fd = /^\d+$/.test(word ?? '') ? word : '';
      if (fd) word = null;
      end();
      const op = text.slice(i).match(/^(?:&>>?|<>|>>|[<>]&?)/)[0];
      i += op.length - 1;
      redirect = (fd === '0' ? '' : fd) + op;
      if (/^(?:1?>|&>)/.test(redirect)) words.output = true;
    } else if (SEPARATORS.includes(ch)) {
      split();
      // A pipe (| or |&, not ||) keeps the pipeline; any other separator starts the next one.
      if (!((ch === '|' && next !== '|' && text[i - 1] !== '|') || (ch === '&' && text[i - 1] === '|'))) pipeline++;
      if (ch === '\n')
        for (const doc of heredocs.splice(0)) {
          const body = [];
          while (i < text.length) {
            const stop = text.indexOf('\n', i + 1),
              line = text.slice(i + 1, stop < 0 ? text.length : stop);
            i = stop < 0 ? text.length : stop;
            if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.delimiter) break;
            body.push(line);
          }
          doc.words.input = (doc.words.input ?? '') + body.join('\n') + '\n';
          if (!doc.quoted) substitutions(body.join('\n'), (doc.words.scripts ??= []));
        }
    } else if (/\s/.test(ch)) end();
    else word = (word ?? '') + ch;
  }
  split();
  return all;
}
/** A program's name without its folder or Windows extension, in lower case. */
export const base = word =>
  word
    .split(/[\\/]/)
    .pop()
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
const word = w => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`);
export function toolCommand(tool, args) {
  if (!args || typeof args !== 'object' || /(?:^|\.)apply_patch$/.test(String(tool ?? ''))) return null;
  for (const key of ['command', 'cmd', 'CommandLine']) {
    const v = args[key];
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.length && v.every(x => typeof x === 'string')) return v.map(word).join(' ');
  }
  return null;
}
// Paths that can still read from the controlling terminal or the original stdin.
const TERMINAL_FD0 = [/^\/dev\/(?:tty|console|ptmx|pts\/|stdin$|fd\/0$)/, /^\/proc\/[^/]+\/fd\/0$/];
// Excessive nesting is treated as terminal access.
const MAX_DEPTH = 24;
const terminalPath = path => TERMINAL_FD0.some(re => re.test(posix.normalize(path)));
// Consume one option word. A value belongs to its flag even in a cluster (-iu root, -qp3.12).
const list = s => new Set(s.split(' '));
function option(args, i, takes) {
  const word = args[i++],
    parts = [];
  if (word.startsWith('--') || takes.has(word)) {
    const at = word.indexOf('=');
    const name = at < 0 ? word : word.slice(0, at);
    parts.push([name, at >= 0 ? word.slice(at + 1) : takes.has(name) ? args[i++] : undefined]);
  } else
    for (let j = 1; j < word.length; j++) {
      const name = '-' + word[j];
      if (takes.has(name)) {
        parts.push([name, word.slice(j + 1) || args[i++]]);
        break;
      }
      parts.push([name]);
    }
  return { parts, next: i };
}
function options(args, values = '', permute = false) {
  const takes = list(values),
    flags = new Map(),
    rest = [],
    all = [];
  let i = 0;
  for (; i < args.length;) {
    if (args[i] === '--') {
      i++;
      break;
    }
    if (!/^-.+/.test(args[i])) {
      if (!permute) break;
      rest.push(args[i++]);
      continue;
    }
    const { parts, next } = option(args, i, takes);
    i = next;
    for (const [name, value] of parts) {
      all.push([name, value]);
      flags.set(name, value);
    }
  }
  return { rest: rest.concat(args.slice(i)), flags, all, has: (...names) => names.some(n => flags.has(n)) };
}
const LEADING = list(
  'env exec command builtin nohup time sudo doas nice timeout xargs then do else if elif while until ! { stdbuf unbuffer'
);
const VALUES = {
  env: '-u --unset -C --chdir -S --split-string',
  exec: '-a',
  nice: '-n --adjustment',
  time: '-f --format -o --output',
  timeout: '-s --signal -k --kill-after',
  sudo: '-u --user -g --group -p --prompt -C --close-from -D --chdir -R --chroot -r --role -t --type -U --other-user -T --command-timeout -c --login-class',
  doas: '-a -C -u',
  xargs: '-I -n --max-args -P --max-procs -L --max-lines -s --max-chars -d --delimiter -E -a --arg-file',
  stdbuf: '-i --input -o --output -e --error'
};
// Prefix commands have no independent shell except a login or elevated shell without a command.
function program(words) {
  let args = words;
  for (let depth = 0; args.length; depth++) {
    if (depth > MAX_DEPTH) return ['sh'];
    const name = base(args[0]);
    if (/^[A-Za-z_]\w*=/.test(args[0])) {
      args = args.slice(1);
      continue;
    }
    if (!LEADING.has(name)) break;
    const { rest, flags, has } = options(args.slice(1), VALUES[name]);
    if (name === 'command' && has('-v', '-V')) return [];
    if (name === 'env' && has('-S', '--split-string')) {
      const split = flags.get('-S') ?? flags.get('--split-string') ?? '';
      args = [...(commands(split)[0] ?? []), ...rest];
      continue;
    }
    if (name === 'sudo' || name === 'doas') {
      if (
        name === 'sudo'
          ? has('-h', '--help', '-V', '--version', '-l', '--list', '-v', '--validate', '-K', '--remove-timestamp')
          : has('-C', '-L')
      )
        return [];
      if (!rest.length && (has('-i', '--login', '-s', '--shell') || !has('-k', '--reset-timestamp', '-n', '--non-interactive')))
        return ['sh'];
    }
    args = name === 'timeout' ? rest.slice(1) : rest;
  }
  return args;
}

const SHELLS = list('sh bash zsh dash ksh mksh ash yash csh tcsh fish nu xonsh pwsh powershell cmd $shell ${shell}');
const INFO_QUERY = /^(?:--?version|--?help|-h|-V|-\?|\/\?)$/;
function powershell(args, name) {
  let stdin = false;
  for (let i = 0; i < args.length; i++) {
    const [p, inline] = args[i].toLowerCase().split(':');
    const value = () => (inline === undefined ? args[++i] : args[i].slice(p.length + 1));
    if (!p.startsWith('-') || p === '-')
      return { stdin: stdin || p === '-', script: name === 'powershell' ? args.slice(i).join(' ') : undefined };
    if (p === '-noexit' || p === '-noe') stdin = true;
    else if (p === '-?' || p === '-help' || (name === 'pwsh' && p === '-version')) return {};
    else if (p === '-c' || p === '-cwa' || '-commandwithargs'.startsWith(p)) {
      const script = [value(), ...args.slice(i + 1)].join(' ');
      return { stdin: stdin || script === '-', script };
    } else if (p === '-e' || p === '-ec' || '-encodedcommand'.startsWith(p))
      return { stdin, script: Buffer.from(value() ?? '', 'base64').toString('utf16le') };
    else if ('-file'.startsWith(p)) return { stdin: value() === '-' || stdin };
    else if (
      ['-wd', '-ep', '-w', '-v', '-of', '-if', '-settingsfile', '-configurationname'].includes(p) ||
      ['-workingdirectory', '-executionpolicy', '-windowstyle', '-inputformat', '-outputformat', '-version'].some(key => key.startsWith(p))
    )
      value();
  }
  return { stdin: true };
}
// Return the literal commands the shell executes and whether it then reads commands from stdin.
function shellRun(name, args) {
  if (name === 'pwsh' || name === 'powershell') return powershell(args, name);
  if (name === 'cmd') {
    const i = args.findIndex(w => /^\/[ck]$/i.test(w));
    return i < 0 ? { stdin: !args.includes('/?') } : { stdin: /k/i.test(args[i]), script: args.slice(i + 1).join(' ') };
  }
  if (name === 'fish') {
    const { all, has, rest } = options(
      args,
      '-c --command -C --init-command -f --features -d --debug -o --debug-output -D --debug-stack-frames -p --profile --profile-startup'
    );
    if (has('-v', '--version', '--print-debug-categories') || (has('-n', '--no-execute') && !has('-i', '--interactive'))) return {};
    const scripts = all.filter(([k]) => ['-C', '--init-command', '-c', '--command'].includes(k)).map(([, v]) => v);
    return { script: scripts.join('\n'), stdin: !has('-c', '--command', '-h', '--help') && !rest.length };
  }
  if (name === 'nu' || name === 'xonsh') {
    const { rest, flags, has } = options(args, '-c --commands -e --execute --config --env-config --log-level -D -st --shell-type');
    if (has('-v', '-V', '--version', '--help', '--lsp', '--dap', '--mcp', '-n')) return {};
    if (has('-c', '--commands')) return { script: flags.get('-c') ?? flags.get('--commands') };
    return {
      stdin: !rest.length || (has('--rc', '--log-include', '--log-exclude') && !rest.includes('--')),
      script: flags.get('-e') ?? flags.get('--execute')
    };
  }
  let stdin = false,
    command = false,
    interactive = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === '--' || w === '-') return command ? { script: args[i + 1] } : { stdin: stdin || i === args.length - 1 };
    if (!/^[-+]/.test(w)) return command ? { script: w } : { stdin };
    if (INFO_QUERY.test(w) && !stdin && !interactive) return {};
    if (w.startsWith('--')) {
      if (/^--(?:rcfile|init-file|emulate)$/.test(w)) i++;
      if (w === '--no-execute') return {};
      continue;
    }
    for (const flag of w.slice(1)) {
      if (flag === 'c') command = true;
      if (flag === 'i') interactive = true;
      if (flag === 's') stdin = true;
      if (flag === 'n' || (/[oO]/.test(flag) && args[++i] === 'noexec')) return {};
    }
  }
  return { stdin: !command };
}

// The same runner grammar drives T3 and Codex. * allows a binary without a subcommand.
const RUNNERS = new Map();
for (const [names, forms] of [
  ['npx pnpx bunx uvx corepack nix-shell', '*'],
  ['bundle bundler rbenv pyenv nodenv asdf direnv fnm stack cabal', 'exec'],
  ['uv pipx conda mamba micromamba rye pdm volta', 'run'],
  ['poetry pipenv pixi hatch devbox', 'run shell'],
  ['pnpm', 'exec dlx *'],
  ['npm mise', 'exec x'],
  ['yarn', 'exec run dlx *'],
  ['bun', 'run x'],
  ['flox', 'activate'],
  ['nvm', 'exec run'],
  ['nix', 'run shell develop']
])
  for (const name of list(names)) RUNNERS.set(name, list(forms));
const RUNNER_VALUES = list(
  '--option -p --package --from --with --python --spec --index-url -C --dir --filter -F --workspace -w --cwd --project --group --env-file --color --directory --loglevel --using --name -n --env -e --pypi-mirror --prefix --registry --cache --userconfig --config --config-file --extra --index --with-requirements --with-editable'
);
const SWITCHES = list(
  '-y --yes -q --quiet -r --recursive --no-sync --offline --frozen --locked --no-plugins -A -t -i --lts --silent --verbose --ignore-scripts --no-install --prefer-offline'
);
function* runs([word, ...args]) {
  const name = base(word),
    forms = RUNNERS.get(name);
  if (!forms) return;
  if (name === 'nix-shell') {
    let script = null,
      hasCommand = false,
      info = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--run' || a === '--command') {
        hasCommand = true;
        script = args[++i] ?? '';
        break;
      }
      if (/^--(?:run|command)=/.test(a)) {
        hasCommand = true;
        script = a.slice(a.indexOf('=') + 1);
        break;
      }
      if (a === '--option') i += 2;
      else if (['-I', '-A', '--attr', '--arg', '--argstr', '--expr', '-E'].includes(a)) i += a === '--arg' || a === '--argstr' ? 2 : 1;
      else if (INFO_QUERY.test(a)) info = true;
    }
    if (hasCommand) yield script ? ['sh', '-c', script] : ['sh'];
    else if (!info) yield ['sh'];
    return;
  }
  const todo = [[0, '']],
    seen = new Set();
  const takes = new Set(RUNNER_VALUES);
  if (!['npx', 'pnpx', 'npm', 'uv', 'uvx'].includes(name)) takes.delete('-p');
  if (['npm', 'npx', 'pnpx'].includes(name)) for (const k of ['-c', '--call', '--run', '--command']) takes.add(k);
  if (name === 'uv') for (const k of ['-m', '--module']) takes.add(k);
  while (todo.length) {
    let [i, sub] = todo.pop();
    const key = i + ':' + sub;
    if (seen.has(key)) continue;
    if (seen.size >= 512) return yield ['sh'];
    seen.add(key);
    const arg = args[i];
    if (arg === '--') i++;
    else if (name === 'nix' && ['shell', 'develop'].includes(sub)) {
      const at = args.findIndex((a, j) => j >= i && ['--command', '-c'].includes(a));
      if (at >= 0) yield args.slice(at + 1);
      else if (!args.slice(i).some(a => INFO_QUERY.test(a))) yield ['sh'];
      continue;
    } else if (/^-.+/.test(arg)) {
      const { parts, next } = option(args, i, takes);
      if (parts.some(([k]) => INFO_QUERY.test(k))) continue;
      const call = parts.find(([k]) => takes.has(k) && ['-c', '--call', '--run', '--command'].includes(k));
      if (call) {
        yield call[1] ? ['sh', '-c', call[1]] : ['sh'];
        continue;
      }
      if (name === 'uv' && parts.some(([k]) => k === '-m' || k === '--module')) continue;
      todo.push([next + (arg === '--option' ? 1 : 0), sub]);
      if (!arg.includes('=') && next === i + 1 && parts.some(([k]) => !SWITCHES.has(k))) todo.push([i + 2, sub]);
      continue;
    }
    const cmd = args[i];
    if (!sub && cmd) {
      if (name === 'uv' && cmd === 'tool' && args[i + 1] === 'run') {
        todo.push([i + 2, 'run']);
        continue;
      }
      if (name === 'yarn' && (cmd === 'workspace' || (cmd === 'workspaces' && args[i + 1] === 'foreach'))) {
        todo.push([i + 2, '']);
        continue;
      }
      if (forms.has(cmd)) {
        todo.push([i + 1, cmd]);
        continue;
      }
      if (!forms.has('*')) continue;
      if (name === 'pnpm' && cmd === 'run') continue;
    }
    if (sub === 'shell' || (!cmd && (name === 'npx' || name === 'nix-shell' || (name === 'npm' && sub) || sub === 'activate'))) {
      yield ['sh'];
      continue;
    }
    if (name === 'nvm' && sub === 'run') {
      yield ['node', ...args.slice(i + (cmd && !cmd.includes('.') ? 1 : 0))];
      continue;
    }
    if (!cmd) continue;
    if (name === 'direnv') i++;
    if (name === 'mise' && args.includes('--', i)) i = args.indexOf('--', i) + 1;
    if (name === 'nvm' && args[i + 1] && /^(?:v?\d|default$|node$|stable$|system$|lts\/)/.test(cmd)) i++;
    let bin = args[i],
      tail = args.slice(i + 1);
    if (!bin) continue;
    if (name === 'hatch') bin = bin.replace(/^[\w.-]+:/, '');
    if (name === 'nix') {
      bin = bin.split('#').at(-1);
      if (tail[0] === '--') tail = tail.slice(1);
    }
    if (/\s/.test(bin)) yield ['sh', '-c', [bin, ...tail].join(' ')];
    else yield [bin.replace(/^(?:npm|jsr):/, '').replace(/(?<=.)@[^/@]*$|[<>=!~].*$/, ''), ...tail];
  }
}

// T3 inspects commands even when input is a file. Follow literal scripts fed through a pipe too.
export function* programs(text, depth = 0) {
  if (typeof text !== 'string' || depth > MAX_DEPTH) return;
  const all = commands(text),
    pipes = new Set();
  for (const words of all) {
    const command = program(words),
      [word, ...args] = command;
    if (!word) continue;
    const name = base(word);
    yield [word, ...args];
    if (name === 'eval') yield* programs(args.join(' '), depth + 1);
    if (SHELLS.has(name)) {
      const { script, stdin } = shellRun(name, args);
      if (stdin) pipes.add(words.pipeline);
      yield* programs(script, depth + 1);
    }
  }
  for (const words of all) {
    for (const code of words.scripts ?? []) yield* programs(code, depth + 1);
    if (!pipes.has(words.pipeline)) continue;
    yield* programs(words.input, depth + 1);
    const [word, ...args] = program(words);
    if (word && ['echo', 'printf'].includes(base(word)) && !words.output)
      for (const code of new Set([args.join(' '), ...args])) yield* programs(code, depth + 1);
  }
}
export const runnerPrograms = command => Array.from(runs(command)).flatMap(args => [...programs(args.map(word).join(' '))]);

function forwards(words) {
  const [name = '', ...args] = program(words);
  const cmd = base(name);
  if (cmd === 'tee') return true;
  if (cmd === 'dd') {
    const file = args.find(a => a.startsWith('if='));
    return !file || terminalPath(file.slice(3));
  }
  return (
    ['cat', 'tac', 'pv', 'buffer', 'mbuffer'].includes(cmd) &&
    (args.some(a => a === '-' || terminalPath(a)) || !args.some(a => !a.startsWith('-')))
  );
}

const CONTAINER_GLOBAL =
  '-c --context -H --host --config --log-level -n --namespace --kubeconfig --cluster --user --server --token --url --connection --runtime';
const CONTAINER_ARGS =
  '-u --user -w --workdir -e --env --env-file --env-from-file --index --entrypoint --gpus --shm-size --device --cap-add --cap-drop --ulimit --pod -c --cpu-shares --cpus -m --memory -v --volume --mount --name --network --net -p --publish --platform --label --security-opt --detach-keys --hostname --restart --pull --userns --add-host --runtime --ipc --pid --dns --log-driver --log-opt --tmpfs --env-host';
function container(name, args, depth) {
  let [sub, ...tail] = options(args, CONTAINER_GLOBAL).rest;
  const compose = name.endsWith('-compose') || sub === 'compose',
    pod = name.startsWith('podman');
  if (compose) {
    [sub, ...tail] = options(sub === 'compose' ? tail : args, '-f --file -p --project-name --project-directory --profile --env-file').rest;
  } else if (sub === 'container') [sub, ...tail] = tail;
  if (!['run', 'exec', 'attach', 'start', 'debug'].includes(sub)) return false;
  if (name === 'kubectl') {
    const { has, rest } = options(
      tail,
      CONTAINER_GLOBAL + ' --image --target --container --pod-running-timeout --profile --port --env --restart --overrides',
      true
    );
    const command = rest.slice(1);
    if (sub === 'exec') return command.length > 0 && terminalProgram(command, depth + 1);
    return has('-i', '--stdin') && (!command.length || terminalProgram(command, depth + 1));
  }
  const { flags, has, rest } = options(tail, CONTAINER_ARGS + (pod && sub === 'exec' ? '' : ' -l'));
  if (has('--help', '--version')) return false;
  if (sub === 'attach') return !has('--no-stdin');
  if (sub === 'start') return has('-a', '--attach') && has('-i', '--interactive');
  if (!rest.length || sub === 'debug') return false;
  const command = pod && sub === 'exec' && has('-l', '--latest') ? rest : rest.slice(1);
  const entry = sub === 'run' && flags.get('--entrypoint');
  if (entry) {
    let prefix = compose ? (commands(entry)[0] ?? []) : [entry];
    if (entry.startsWith('[')) {
      try {
        const names = JSON.parse(entry);
        if (Array.isArray(names) && names.every(x => typeof x === 'string')) prefix = names;
      } catch {
        /* A literal program name. */
      }
    }
    command.unshift(...prefix);
  }
  if (command.length) return terminalProgram(command, depth + 1);
  return (
    sub === 'run' &&
    !has('-d', '--detach') &&
    (compose ? flags.get('--interactive') !== 'false' : has('-i', '--interactive', '-t', '--tty'))
  );
}
function tmux(args, depth) {
  if (depth > MAX_DEPTH) return true;
  const { rest, flags } = options(args, '-c -f -L -S -T');
  if (flags.has('-V') || flags.has('--help')) return false;
  if (flags.has('-c')) return readsTerminal(flags.get('-c'), depth + 1);
  if (!rest.length) return true;
  const line = rest.indexOf(';');
  if (line >= 0) {
    const left = rest.slice(0, line),
      right = rest.slice(line + 1);
    return (left.length > 0 && tmux(left, depth + 1)) || (right.length > 0 && tmux(right, depth + 1));
  }
  const [sub, ...tail] = rest,
    session = ['new', 'new-session'].includes(sub);
  if (['attach', 'attach-session', 'a', 'at'].includes(sub)) return true;
  if (!session && !['new-window', 'neww', 'splitw', 'split-window'].includes(sub)) return false;
  const { rest: cmd, has } = options(tail, '-c -e -F -f -n -s -t -x -y -l -p -m -R -S');
  return (
    (session && has('-A')) ||
    (cmd.length ? (cmd.length === 1 ? readsTerminal(cmd[0], depth + 1) : terminalProgram(cmd, depth + 1)) : session && !has('-d'))
  );
}
function terminalProgram(words, depth) {
  if (depth > MAX_DEPTH) return true;
  const [word, ...args] = program(words);
  if (!word) return false;
  const name = base(word),
    next = cmd => terminalProgram(cmd, depth + 1),
    code = text => readsTerminal(text, depth + 1);
  if (name === 'eval') return code(args.join(' '));
  if (SHELLS.has(name)) {
    const { stdin, script } = shellRun(name, args);
    return stdin === true || code(script);
  }
  if (INFO_QUERY.test(args[0])) return false;
  if (RUNNERS.has(name)) {
    for (const cmd of runs([word, ...args])) if (next(cmd)) return true;
    return false;
  }
  if (/^(?:(?:docker|podman)(?:-compose)?|kubectl)$/.test(name)) return container(name, args, depth);
  switch (name) {
    case 'tmux':
    case 'byobu':
      return tmux(args, depth);
    case 'zellij':
      return [undefined, 'a', 'attach'].includes(options(args, '-s --session -l --layout --config').rest[0]);
    case 'screen': {
      const screenValues = list('-c -e -h -p -s -S -t -T -Logfile');
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || !a.startsWith('-')) break;
        if (['-v', '-ls', '-list', '-wipe'].includes(a)) return false;
        if (screenValues.has(a)) i++;
      }
      const { has, rest } = options(args, '-c -e -h -p -s -S -t -T -Logfile');
      if (has('-X', '-Q')) return false;
      return has('-r', '-R', '-x') || (rest.length ? next(rest) : !has('-d', '-D'));
    }
    case 'ssh': {
      const values = '-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -P -p -Q -R -S -W -w';
      const host = options(args, values),
        remote = options(host.rest.slice(1), values);
      const offline = o => o.has('-n', '-N', '-f', '-V', '-G', '-O', '-Q', '-W');
      return !!host.rest.length && !offline(host) && !offline(remote) && (!remote.rest.length || code(remote.rest.join(' ')));
    }
    case 'su':
    case 'script': {
      const su = name === 'su';
      const { flags, has, rest } = options(
        args,
        su
          ? '-c --command -C --session-command -g --group -G --supp-group -s --shell -w --whitelist-environment'
          : '-c --command -E --echo -B --log-io -I --log-in -O --log-out -T --log-timing -m --logging-format -o --output-limit -t -F',
        su
      );
      if (has('-c', '--command', '-C', '--session-command'))
        return code(flags.get('-c') ?? flags.get('--command') ?? flags.get('-C') ?? flags.get('--session-command'));
      if (has('--help', '--version')) return false;
      if (su && rest[0] === '-') rest.shift();
      return rest.length <= 1 || next(su ? ['sh', ...rest.slice(1)] : rest.slice(1));
    }
    case 'rake':
      return args[0] === 'console';
    case 'login':
      return true;
    case 'expect':
      return !args.length || args[0] === '-' || args[0] === '-i';
    // Bare language commands reached directly or through a package runner, without interpreting language-specific flags.
    default:
      return /^(?:python[\d.]*|node|tsx|ts-node|ipython|ruby|irb|pry|ghci)$/.test(name) && (!args.length || args[0] === '-');
  }
}
export function readsTerminal(text, depth = 0) {
  if (typeof text !== 'string') return false;
  if (depth > MAX_DEPTH) return true;
  let pipeline, terminal;
  for (const words of commands(text)) {
    if (words.scripts?.some(script => readsTerminal(script, depth + 1))) return true;
    const input = !(words.redirected ?? (pipeline === words.pipeline && !terminal));
    if (input && terminalProgram(words, depth)) return true;
    terminal = input && !words.output && forwards(words);
    pipeline = words.pipeline;
  }
  return false;
}

// Codex (0.163.0, 0.164.0, 0.166.0) runs no hook for write_stdin, the text typed into a running exec_command session (write_stdin.rs: it
// "continues a command that already ran PreToolUse as Bash"), and its PostToolUse names that command, not what was typed. A
// shell started on its terminal therefore runs whatever is typed into it unseen, including a T3 Code command that
// hands work to another agent: while a limit is set, starting one is refused as such a command is.
// A command the detector cannot classify (it throws) is taken for such a shell: under a limit it is refused as one, and with no
// limit the boundary allows it (recording it as an open shell), so a detector error never denies a call by itself.
export const codexTypedShell = (tool, args) => {
  try {
    return readsTerminal(toolCommand(tool, args));
  } catch {
    return true;
  }
};

const packageLauncher = fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url));
// Only literal, standalone invocations of the product launcher qualify for a local read or activation.
// In particular, commands() alone would erase redirects, comments and trailing separators.
export const shellTool = tool =>
  /^(?:bash|shell|powershell|shell_command|exec_command|run_command|run_terminal_command|run_terminal_cmd|run_shell_command)$/i.test(tool);
export function sessionCommand(tool, input, trustedLauncher) {
  if (!shellTool(tool)) return null;
  if (['command', 'cmd', 'CommandLine'].filter(k => input?.[k] !== undefined).length !== 1) return null;
  const script = toolCommand(tool, input);
  if (!script || script.length > 4096) return null;
  // Permit exactly one unquoted shell expansion, then verify the expanded file's identity.
  const homeLauncher = /^node[ \t]+~\/\.hurry-up\/bin\/hurry-up\.mjs[ \t]+/.exec(script);
  const text = homeLauncher ? script.slice(homeLauncher[0].length) : script;
  // Quoted Windows drive paths may contain literal backslashes and short names like RUNNER~1.
  // Keep the original spelling for parsing and filesystem checks.
  const rest = text.replace(/(["'])[a-z]:(?:[\\/][\w@%+.,~ -]+)+\1/gi, '');
  if (!text || /[^a-zA-Z0-9_@%+.,:/\- '"\t]/.test(rest)) return null;
  const parts = commands(text);
  if (parts.length !== 1 || !/^(?:[^'"]|'[^']*'|"[^"]*")+$/.test(text)) return null;
  const words = [...parts[0]];
  const node = homeLauncher || words[0] === 'node' || (path.isAbsolute(words[0]) && sameFile(words[0], process.execPath));
  if (node && !homeLauncher) words.shift();
  const launcher = homeLauncher ? join(homedir(), '.hurry-up', 'bin', 'hurry-up.mjs') : words.shift();
  if (!(launcher === 'hurry-up' && !node) && !installedLauncher(launcher, trustedLauncher)) return null;
  if (
    (words[0] === 'clock' && words.length === 1) ||
    (words[0] === 'status' && words[1] === '--current' && words.length === 2) ||
    words[0] === 'arm'
  )
    return words;
  return null;
}
function sameFile(a, b) {
  try {
    // Resolve both sides through the OS so Windows junctions and drive casing agree.
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}
// Installed hooks live in a private payload. They never load from the source package, which
// may have been a disposable checkout. Pin its launcher without keeping the source path.
export function launcherIdentity(path) {
  const file = realpathSync.native(path);
  const { dev, ino } = statSync(file, { bigint: true });
  return hash([file, String(dev), String(ino)]);
}
function installedLauncher(file, trustedLauncher) {
  if (!file || !path.isAbsolute(file)) return false;
  try {
    return trustedLauncher ? [trustedLauncher].flat().includes(launcherIdentity(file)) : sameFile(file, packageLauncher);
  } catch {
    return false;
  }
}
