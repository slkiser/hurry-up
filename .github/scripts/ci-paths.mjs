// @ts-check
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const docs = new Set(['README.md', 'CHANGELOG.md', '.github/CONTRIBUTING.md', '.github/SECURITY.md', 'LICENSE']);

/** @param {string} path */
export function isDocsOnlyPath(path) {
  if (docs.has(path)) return true;
  if (!path.startsWith('docs/') || /[<>:"\\|?*]/.test(path) || [...path].some(char => char < ' ')) return false;
  return path.split('/').every(part => part !== '' && !/[. ]$/.test(part));
}

/** @param {string} output Git --name-status --no-renames -z records. */
export function parseNameStatusZ(output) {
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) return [];
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    // Deleting even an allowlisted file can break packaging.
    if (!['A', 'M'].includes(fields[i]) || !fields[i + 1]) return [];
    paths.push(fields[i + 1]);
  }
  return paths;
}

/** @param {string[]} paths @param {Buffer} [license] */
export function classifyDocsOnly(paths, license) {
  if (!paths.length || !paths.every(isDocsOnlyPath)) return false;
  return !paths.includes('LICENSE') || (!!license && license.length > 0);
}

/** @param {NodeJS.ProcessEnv} env */
export function diffRange({ EVENT_NAME, REF_TYPE, BASE, HEAD, BEFORE, AFTER, FULL_WINDOWS }) {
  const push = EVENT_NAME === 'push' && REF_TYPE === 'branch';
  if (!push && !(EVENT_NAME === 'pull_request' && FULL_WINDOWS === 'false')) return null;
  const [from, to] = push ? [BEFORE, AFTER] : [BASE, HEAD];
  if (![from, to].every(sha => sha && /^[a-f0-9]{40}$/i.test(sha) && !/^0+$/.test(sha))) return null;
  return push ? `${from}..${to}` : `${from}...${to}`;
}

/** @param {NodeJS.ProcessEnv} env */
export function docsOnly(env, cwd = process.cwd(), gitEnv = process.env) {
  const range = diffRange(env);
  if (!range) return false;
  if (env.EVENT_NAME === 'push' && spawnSync('git', ['cat-file', '-e', `${env.BEFORE}^{commit}`], { cwd, env: gitEnv }).status !== 0)
    return false;
  const diff = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', range, '--'], { cwd, env: gitEnv, encoding: 'utf8' });
  if (diff.status !== 0 || diff.error) return false;
  const paths = parseNameStatusZ(diff.stdout);
  try {
    return classifyDocsOnly(paths, paths.includes('LICENSE') ? readFileSync(join(cwd, 'LICENSE')) : undefined);
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const output = `docs_only=${docsOnly(process.env)}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
  else process.stdout.write(output);
}
