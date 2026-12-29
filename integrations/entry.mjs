#!/usr/bin/env node
import { hookFailure, foreignHost, inactiveTool } from './command-hook.mjs';
import { read, setDeadline, HOOK_BUDGET_MS, OUT_OF_TIME } from '../src/store.mjs';
import { check, hash, GuardError } from '../src/value.mjs';

// Hosts with a custom hook envelope provide both the normal response and the failure response.
let adapter;

// The host stops waiting after its hook time limit (store.mjs HOOK_BUDGET_MS). This process answers before then whatever
// happens: every wait is cut to the deadline, and if work is still pending at it (a download, say), the answer is a refusal.
// HURRYUP_HOOK_BUDGET_MS can only shorten the budget (tests).
const shorter = Number(process.env.HURRYUP_HOOK_BUDGET_MS),
  budget = shorter > 0 ? Math.min(shorter, HOOK_BUDGET_MS) : HOOK_BUDGET_MS;
setDeadline(budget);
let input,
  install,
  answered = false;
function failure(error) {
  return adapter?.hookFailure(input, error) ?? hookFailure(input, error);
}
// Older Antigravity releases deny even {}. Across releases, allow with empty stdout and deny explicitly.
function answer(result) {
  answered = true;
  const text = install?.host === 'antigravity' && result && !Object.keys(result).length ? '' : JSON.stringify(result) + '\n';
  return new Promise((resolve, reject) => process.stdout.write(text, error => (error ? reject(error) : resolve())));
}
// An unreadable hook payload has no event-specific denial schema. Exit 2 is the native blocking path; stderr is model-safe.
function invalid(text = 'Invalid host input. Stop additional work.') {
  if (!input) {
    process.stderr.write(`HURRYUP: ${text}\n`);
    process.exitCode = 2;
  }
}
const watchdog = setTimeout(
  () => {
    if (answered) return;
    answer(failure(new GuardError('deadline', OUT_OF_TIME)))
      .catch(() => {
        process.exitCode = 1;
      })
      .finally(() => {
        invalid(OUT_OF_TIME);
        process.exit();
      });
  },
  Math.max(0, budget - performance.now())
);
watchdog.unref();
try {
  // The Codex bootstrap pins the immutable configuration selected at startup.
  // Direct registrations still supply the config file as the first argument.
  const config = read(process.argv[2]);
  const expected = new URL(import.meta.url).searchParams.get('configHash');
  if (expected) check(config !== null && hash(config) === expected, 'integrity', 'The selected hook configuration changed.');
  install = JSON.parse(config);
  if (install?.host === 'grok' || install?.host === 'cursor') adapter = await import('./grok.mjs');
  if (install?.host === 'antigravity') adapter = await import('./antigravity.mjs');
  if (install?.host === 'copilot') adapter = await import('./copilot.mjs');
  const limit = 2 * 1024 * 1024;
  let size = 0,
    chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= limit, 'input-size', 'The host event exceeded its safe size.');
    chunks.push(chunk);
  }
  input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  // Antigravity's hook input does not name its event: the installed command does (installer/recipes.mjs).
  if (
    install?.host === 'antigravity' &&
    input &&
    typeof input === 'object' &&
    /^(?:PreInvocation|PreToolUse|Stop)$/.test(process.argv[3] ?? '')
  )
    input.hook_event_name = process.argv[3];
  // Copilot CLI's camelCase payloads omit hookEventName; Cursor's command also names its event as a fallback.
  if (
    install?.host === 'copilot' &&
    input &&
    typeof input === 'object' &&
    !input.hookEventName &&
    !input.hook_event_name &&
    /^(?:sessionStart|sessionEnd|userPromptSubmitted|preToolUse|postToolUse|postToolUseFailure|subagentStart|subagentStop|agentStop|stop)$/.test(
      process.argv[3] ?? ''
    )
  )
    input.hookEventName = process.argv[3];
  if (
    install?.host === 'cursor' &&
    input &&
    typeof input === 'object' &&
    !input.hook_event_name &&
    !input.hookEventName &&
    /^(?:sessionStart|sessionEnd|beforeSubmitPrompt|preToolUse|beforeShellExecution|beforeMCPExecution|postToolUse|postToolUseFailure|subagentStart|subagentStop|stop)$/.test(
      process.argv[3] ?? ''
    )
  )
    input.hook_event_name = process.argv[3];
  const result = inactiveTool(install, input);
  if (result) await answer(result);
  else await handleHook();
} catch (error) {
  if (!answered) {
    answer(failure(error)).catch(() => {
      process.exitCode = 1;
    });
    invalid();
  }
}
clearTimeout(watchdog);

async function handleHook() {
  const { hook, foreignNote, grokInstalled } = await import('./hooks.mjs');
  // A command hook that another CLI ran (Grok Build runs Claude Code's and Cursor's hooks): allow everything and record
  // nothing. Any foreign envelope counts, with or without Claude's snake_case aliases. A limit request there gets one note for
  // the user (never the model) when Hurry Up is not installed for that CLI.
  if (['claude', 'codex'].includes(install?.host) && foreignHost(input)) {
    const note = foreignNote(install, input);
    if (!answered) await answer(note ? { systemMessage: note } : {});
  } else if (install?.host === 'cursor' && foreignHost(input) === 'grok' && grokInstalled(install, input?.cwd ?? null)) {
    if (!answered) await answer({});
  } else {
    const { Controller } = await import('./common.mjs');
    const controller = new Controller(install);
    // On platforms without process inspection the direct host parent is the only available scope.
    controller.commandPid = process.ppid;
    const handle = adapter?.handle ?? hook;
    const result = await handle(controller, input);
    if (!answered) {
      await answer(result);
      try {
        controller.handoff();
      } catch {
        process.exitCode = 1;
      }
    }
  }
}
