import { resolveRoute } from './routing.mjs';
import { ownerTurns } from './ownership.mjs';
import { randomBytes } from 'node:crypto';
import { basename, join, dirname } from 'node:path';
import { realpathSync } from 'node:fs';
import { home, Store } from '../src/store.mjs';
import { check, hash } from '../src/value.mjs';
import { processRow } from './processes.mjs';

// A shell gets a short-lived, one-use answer. It never chooses a session or changes a receipt.
// Extensions share a process across sessions, so a PID, directory and arguments are only a
// lookup key. Give the approved tool call a random one-use grant and keep only its digest here.
const answers = () => new Store(join(home(), 'command-results'));
const key = (cwd, argv) => hash([realpathSync(cwd), argv]);
const fresh = answer => answer && Date.now() >= answer.at && Date.now() - answer.at < 60000;
function current(answer) {
  if (!fresh(answer)) return false;
  const bindings = new Store(join(answer.directory, 'bindings'));
  const record = bindings.read({ session: answer.session });
  if (record?.pending) return false;
  const binding = record?.current ?? record;
  if (!binding) return false;
  const { root, agent, t3 } = binding;
  if (!binding.parent && t3?.request) {
    const route = { t3: String(t3.thread), request: String(t3.request) };
    const latest = (answer.routes && resolveRoute(new Store(answer.routes), route)) ?? resolveRoute(bindings, route);
    if (latest && (latest.session !== binding.session || latest.serving !== binding.serving)) return false;
  }
  const receipt = new Store(binding.owner ? ownerTurns(dirname(answer.directory), binding) : join(answer.directory, 'turns')).read(root);
  const state = receipt?.state ?? receipt?.baseline;
  if (
    !state ||
    (state.people[agent]?.epoch ?? 0) !== (binding.epoch ?? 0) ||
    hash({ ...binding, controlGeneration: state.controlGeneration ?? 0 }) !== answer.owner
  )
    return false;
  return (
    receipt && hash(receipt.binding) === answer.receipt && !receipt.closed && (receipt.state ?? receipt.baseline)?.people[agent]?.active
  );
}

const grantFlag = '--hurry-up-command=';
export function commandArgs(args) {
  const last = args.at(-1);
  if (!last?.startsWith(grantFlag) || !/^[0-9a-f]{48}$/.test(last.slice(grantFlag.length))) return { argv: args };
  return { argv: args.slice(0, -1), grant: last.slice(grantFlag.length) };
}
function authorize(input, grant) {
  const field = ['command', 'cmd', 'CommandLine'].find(k => input[k] !== undefined);
  const value = input[field],
    flag = grantFlag + grant;
  input[field] = Array.isArray(value) ? [...value, flag] : value + ' ' + flag;
}

// Some command hooks can neither update input nor identify the session inside the shell.
// A competing shell could exec its last command and look like a direct child of the host.
// Refuse it at admission while another session holds an uncollected, uncredentialed reply.
export function checkShellOwner(pid, binding) {
  const pending = answers().read({ pid });
  if (!pending) return;
  const owner = hash(binding);
  for (const answer of Object.values(pending)) {
    if (answer.grant || answer.thread || answer.owner === owner) continue;
    check(!current(answer), 'command-conflict', 'Another session has a pending Hurry Up answer. Retry when its command finishes.');
  }
}

// Reserve the output slot before arming. Concurrent sessions sharing a host and working directory
// must never receive each other's answers, even for identical command lines.
export function prepareCommand(pid, cwd, argv, directory, binding, receipt, { input, script, thread, routes }) {
  const store = answers(),
    id = key(cwd, argv);
  const grant = input ? randomBytes(24).toString('hex') : null;
  const scope = {
    directory,
    routes,
    session: binding.session,
    owner: hash(binding),
    receipt: hash(receipt.binding),
    ...(grant ? { grant: hash(grant) } : { script: hash(script.trim()), thread })
  };
  const save = text =>
    store.transaction({ pid }, prior => {
      const pending = Object.fromEntries(Object.entries(prior ?? {}).filter(([, answer]) => fresh(answer)));
      const old = pending[id];
      check(
        !current(old) || (old.owner === scope.owner && old.receipt === scope.receipt),
        'command-conflict',
        'Another session has a pending answer to this command. Retry after that command finishes.'
      );
      pending[id] = { ...scope, text, at: Date.now() };
      return { value: pending };
    });
  save(null);
  return text => {
    // Arming can cross the limit while replaying the current transcript.
    // Publish only the generation that produced this answer.
    scope.owner = hash(binding);
    save(text);
    if (grant) authorize(input, grant);
  };
}
// A command hook may have a shell between the CLI and the host. Accept a direct child or
// the exact approved shell script, never an arbitrary chain of wrapper processes.
function directScript(row) {
  if (!row || !/^-?(?:sh|bash|zsh|dash|ksh|fish)$/.test(basename(row.comm))) return null;
  const script = /^\S+\s+-[a-zA-Z]*c\s+(.+)$/s.exec(row.args)?.[1];
  return script ? hash(script.trim()) : null;
}
const unauthorized = 'Run this standalone command through a verified Hurry Up host hook in the current session.';
const unconfirmed = ' Activation is unconfirmed. Run hurry-up clock or hurry-up status --current before retrying.';
export function takeCommand(argv, grant) {
  const follow = argv[0] === 'arm' ? unconfirmed : '';
  const store = answers(),
    id = key(process.cwd(), argv);
  let script;
  for (let pid = process.ppid, level = 0; pid > 1 && level < (grant ? 8 : 2); level++) {
    if (store.read({ pid })?.[id])
      return store.transaction({ pid }, pending => {
        const old = pending?.[id];
        check(
          old &&
            (grant
              ? old.grant === hash(grant)
              : old.script && (!level || old.script === script) && (!old.thread || old.thread === process.env.CODEX_THREAD_ID)),
          'command-authorization',
          unauthorized + follow
        );
        check(
          current(old) && typeof old.text === 'string',
          'command-expired',
          'This Hurry Up authorization expired. Run the command again through the host.' + follow
        );
        delete pending[id];
        return { value: Object.keys(pending).length ? pending : null, result: old.text };
      });
    const row = processRow(pid);
    if (!grant) {
      script = directScript(row);
      if (!script) break;
    }
    pid = row?.ppid;
  }
  check(false, 'command-authorization', unauthorized + follow);
}
