import { emptyTokens } from './common.mjs';
import { hash } from '../src/value.mjs';

// The npm package a running OpenCode binary belongs to: 1.x opencode-ai runs its platform package's binary
// (opencode-darwin-arm64/bin/opencode); 2.x @opencode/cli copies the binary of @opencode/cli-<platform>-<arch> into its own bin.
// Other installs report no version here.
export const OPENCODE_PACKAGES = Object.freeze([
  /^opencode-(?:darwin|linux|windows)-/,
  'opencode-ai',
  '@opencode/cli',
  /^@opencode\/cli-(?:darwin|linux|windows)-/
]);
// Both majors report a step's usage per bucket: input without cache reads and writes, output without reasoning.
export const nativeTokens = t => ({
  ...emptyTokens(),
  input: t?.input,
  output: t?.output,
  reasoning: t?.reasoning,
  cache_read: t?.cache?.read,
  cache_write: t?.cache?.write
});
export const BLOCKED = 'HURRYUP: Additional model work is blocked by the requested constraints.';
// Both majors record usage a provider did not report as zero (1.x Session.getUsage, 2.x SessionUsage.tokens): a response with no
// counted token reported none, which is no evidence that it cost nothing.
export const reportedTokens = t => [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write].some(n => n > 0);
// A request whose usage was not reported is estimated from its input (priced at served, the model the host names for it, when
// given); if no estimate is possible, or served is null (that model is not known yet), it stops counting as in flight and its cost
// stays unknown.
export async function unreported(c, binding, activity, inputChars, identity, served) {
  if (served !== null) await c.approximate(binding, { activity, inputChars, served });
  if (c.runtime.accounting(binding.root)?.inflight[activity] === binding.agent)
    c.event(binding, { id: `abandoned:${hash([identity, activity])}`, type: 'attempt-end', activity });
}
export const NO_TOKENS = Object.freeze({ input: 0, output: 0, reasoning: 0, cache: Object.freeze({ read: 0, write: 0 }) });
// A pre-tool hook hands text to the model only by throwing, which OpenCode records as the call's error result.
export function refuseTool(c, binding, r, event) {
  const due = c.runtime.effects(binding.root).filter(e => e.kind === 'steer' && e.status === 'pending' && e.agent === binding.agent);
  const text = due.map(e => e.text).join('\n') || c.refusal(binding, r, 'HURRYUP: Stop new work and return the available result.');
  c.handedOff(
    binding,
    due.map(e => e.id),
    event
  );
  throw new Error(`${text.startsWith('HURRYUP:') ? '' : 'HURRYUP: '}${text}\nThis tool call was not run.`);
}
