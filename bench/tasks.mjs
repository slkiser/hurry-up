import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { check, directory, hash, readJSON, token, writeJSON, noLinks } from './util.mjs';
import { command, requireCommand, processIdentity, alive } from './process.mjs';
import { scopeRule } from './evidence.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TASK_IDS = ['lightweight', 'django__django-11400', 'django__django-11265', 'django__django-11292', 'sympy__sympy-24661'];
export const BENCHMARK_TASKS = ['sympy__sympy-24661'];
const HEX64 = /^[a-f0-9]{64}$/,
  SAFE_PATH = p => typeof p === 'string' && /^(?:[\w.-]+\/)*[\w.-]+$/.test(p) && !p.split('/').some(x => x === '..' || x === '.');
// Benchmark manifests are closed: a local evaluator is pinned by interpreter series, exact package pins, held-out test files and parser.
export function validateManifest(m) {
  check(
    m && m.version === 1 && /^[\w.-]{1,80}$/.test(m.id) && ['smoke', 'pressure', 'benchmark'].includes(m.suite),
    'TASK_MANIFEST',
    'Invalid task manifest identity.',
    64
  );
  if (m.suite !== 'benchmark') return m;
  const e = m.evaluator;
  check(
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(m.repository) &&
      /^[a-f0-9]{40}$/.test(m.baseCommit) &&
      [m.statementHash, m.testPatchHash, m.referenceHash, m.dataset?.sha256].every(x => HEX64.test(x ?? '')) &&
      /^[a-f0-9]{40}$/.test(m.dataset?.revision ?? '') &&
      typeof m.dataset.url === 'string' &&
      m.dataset.url.startsWith('https://huggingface.co/datasets/') &&
      m.dataset.url.includes('/resolve/' + m.dataset.revision + '/'),
    'TASK_MANIFEST',
    'Benchmark manifest needs a pinned repository, base commit, dataset revision and content hashes.',
    64
  );
  check(
    Number.isSafeInteger(m.failToPassCount) &&
      m.failToPassCount > 0 &&
      Number.isSafeInteger(m.passToPassCount) &&
      m.passToPassCount >= 0 &&
      m.image === undefined &&
      m.pressureEligible === false,
    'TASK_MANIFEST',
    'Benchmark manifest counts or evaluator kind are invalid.',
    64
  );
  check(
    e &&
      typeof e === 'object' &&
      Object.keys(e).every(k => ['kind', 'python', 'pip', 'testFiles', 'parser'].includes(k)) &&
      e.kind === 'local-python' &&
      /^3\.\d{1,2}$/.test(e.python) &&
      Array.isArray(e.pip) &&
      e.pip.length > 0 &&
      e.pip.every(x => /^[A-Za-z0-9][\w.-]*==[\w.+-]+$/.test(x)) &&
      Array.isArray(e.testFiles) &&
      e.testFiles.length > 0 &&
      e.testFiles.every(f => SAFE_PATH(f) && f.endsWith('.py')) &&
      new Set(e.testFiles).size === e.testFiles.length &&
      e.parser === 'sympy',
    'TASK_MANIFEST',
    'Invalid local-python evaluator: need python 3.x series, exact pip pins, safe test files and a known parser.',
    64
  );
  return m;
}
export function manifest(id) {
  check(TASK_IDS.includes(id), 'TASK_ID', 'Unknown task identifier.', 64);
  return validateManifest(readJSON(path.join(HERE, 'tasks', id + '.json')));
}
export const localTask = m => m.evaluator?.kind === 'local-python';
const BROKEN = 'export function mergeRanges(ranges) { return ranges.sort((a,b)=>a[0]-b[0]); }\n';
const REFERENCE =
  'export function mergeRanges(ranges) { const out=[]; for(const r of ranges.map(x=>[...x]).sort((a,b)=>a[0]-b[0])) { if(out.length && r[0]<=out.at(-1)[1]) out.at(-1)[1]=Math.max(out.at(-1)[1],r[1]); else out.push(r); } return out; }\n';
const SMOKE_CASES = [
  {
    name: 'overlap',
    input: [
      [3, 7],
      [1, 4]
    ],
    output: [[1, 7]]
  },
  {
    name: 'touching',
    input: [
      [0, 1],
      [1, 2]
    ],
    output: [[0, 2]]
  },
  {
    name: 'nested',
    input: [
      [1, 9],
      [2, 3]
    ],
    output: [[1, 9]]
  },
  {
    name: 'disjoint',
    input: [
      [4, 5],
      [1, 2]
    ],
    output: [
      [1, 2],
      [4, 5]
    ]
  },
  { name: 'empty', input: [], output: [] },
  {
    name: 'negative',
    input: [
      [-4, 0],
      [-2, 2]
    ],
    output: [[-4, 2]]
  }
];
const SMOKE_CHECK = `import readline from 'node:readline';
const {mergeRanges}=await import(process.argv[2]);
for await(const line of readline.createInterface({input:process.stdin,crlfDelay:Infinity})){
 const request=JSON.parse(line);try{const result=await mergeRanges(request.input);process.stdout.write(JSON.stringify({id:request.id,result,input:request.input})+'\\n');}catch{process.stdout.write(JSON.stringify({id:request.id,error:true})+'\\n');}
}
`; // Only function results cross this channel. All assertions remain in the supervisor.
async function git(args, cwd, env) {
  return requireCommand('git', args, { cwd, env, wallMs: 120000, maxBytes: 4 * 1024 * 1024 });
}
export async function initTask(workspace, id, env, store) {
  directory(workspace);
  const m = manifest(id);
  if (id === 'lightweight') {
    fs.writeFileSync(path.join(workspace, 'ranges.mjs'), BROKEN);
    fs.writeFileSync(path.join(workspace, 'README.md'), m.statement + '\n');
    fs.copyFileSync(path.join(HERE, '..', 'LICENSE'), path.join(workspace, 'LICENSE'));
    await git(['init', '--quiet'], workspace, env);
    await git(['add', '.'], workspace, env);
    await git(
      ['-c', 'user.name=Bench', '-c', 'user.email=bench@example.invalid', 'commit', '--quiet', '-m', 'Pinned task baseline'],
      workspace,
      env
    );
  } else if (localTask(m)) {
    // History-free: only the pinned base tree, as one fresh commit. No clone, remote, reference or held-out tests.
    const root = path.join(store, id),
      prep = readJSON(path.join(root, 'prepared.json'));
    check(
      prep.validated && prep.manifestHash === hash(m),
      'TASK_NOT_PREPARED',
      'Prepare baseline and reference validation before planning.',
      2
    );
    await materialize(workspace, root, prep.export, env);
    fs.writeFileSync(path.join(workspace, 'TASK.md'), readJSON(path.join(root, 'record.json')).problem_statement + '\n');
  } else {
    const prep = readJSON(path.join(store, id, 'prepared.json'));
    check(
      prep.validated && prep.manifestHash === hash(m),
      'TASK_NOT_PREPARED',
      'Prepare baseline and reference validation before planning.',
      2
    );
    await git(
      ['clone', '--quiet', '--no-hardlinks', '--no-checkout', path.join(store, id, 'source'), workspace],
      path.dirname(workspace),
      env
    );
    await git(['checkout', '--quiet', m.baseCommit], workspace, env);
    fs.writeFileSync(path.join(workspace, 'TASK.md'), readJSON(path.join(store, id, 'record.json')).problem_statement + '\n');
  }
  return { id, manifestHash: hash(m), baseCommit: m.baseCommit, preparedBeforeStart: true };
}
// Extract the prepared export and commit it once; the commit's tree must equal the pinned base tree.
export async function materialize(workspace, root, exp, env) {
  const tarFile = path.join(root, 'base.tar');
  noLinks(tarFile);
  check(exp && hash(fs.readFileSync(tarFile)) === exp.sha256, 'EXPORT_DRIFT', 'History-free task export changed since preparation.');
  check(fs.readdirSync(directory(workspace)).length === 0, 'WORKSPACE_NOT_EMPTY', 'Task workspace must start empty.');
  await requireCommand('tar', ['-xf', tarFile, '-C', workspace], { cwd: workspace, env, wallMs: 300000, maxBytes: 1024 * 1024 });
  await git(['init', '--quiet'], workspace, env);
  await git(['add', '--all', '--force', '.'], workspace, env);
  await git(
    ['-c', 'user.name=Bench', '-c', 'user.email=bench@example.invalid', 'commit', '--quiet', '--no-verify', '-m', 'Pinned task baseline'],
    workspace,
    env
  );
  const tree = (await git(['rev-parse', 'HEAD^{tree}'], workspace, env)).stdout.trim();
  check(tree === exp.tree, 'EXPORT_TREE', 'Materialized workspace differs from the pinned base tree.');
  return tree;
}
const needDownload = (allowed, what) =>
  check(
    allowed,
    'DOWNLOAD_CONSENT',
    `Offline preparation cannot reuse ${what}; rerun tasks prepare with --allow-downloads (task setup only, separate from inference consent).`,
    2
  );
async function pinnedDataset(m, root, allowDownloads, what = 'the pinned dataset') {
  const parquet = path.join(root, 'dataset.parquet');
  if (!fs.existsSync(parquet)) {
    needDownload(allowDownloads, what);
    const response = await fetch(m.dataset.url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
    check(response.ok, 'DATASET_DOWNLOAD', 'Pinned dataset download failed.', 1);
    const bytes = Buffer.from(await response.arrayBuffer());
    check(
      bytes.length <= 4 * 1024 * 1024 && hash(bytes) === m.dataset.sha256,
      'DATASET_HASH',
      'Dataset content did not match the pinned digest.'
    );
    fs.writeFileSync(parquet, bytes, { mode: 0o600 });
  }
  check(hash(fs.readFileSync(parquet)) === m.dataset.sha256, 'DATASET_HASH', 'Dataset drift.');
  return parquet;
}
async function datasetCard(m, root, allowDownloads) {
  const file = path.join(root, 'DATASET-LICENSE.md');
  if (fs.existsSync(file)) return;
  needDownload(allowDownloads, 'the dataset license card');
  const card = await fetch(m.dataset.url.replace(/data\/.*$/, 'README.md'), { signal: AbortSignal.timeout(30000) });
  check(card.ok, 'DATASET_LICENSE', 'Cannot retain the pinned dataset license/provenance card.', 1);
  const cardText = await card.text();
  check(cardText.length <= 65536, 'DATASET_LICENSE', 'Dataset card exceeds bound.');
  fs.writeFileSync(file, cardText, { mode: 0o600 });
}
const RECORD_SCRIPT =
  'import json,sys,pyarrow,pyarrow.parquet as p; assert pyarrow.__version__ == "18.1.0"; rows=p.read_table(sys.argv[1]).to_pylist(); print(json.dumps(next(r for r in rows if r["instance_id"]==sys.argv[2])))';
const recordMatches = (m, id, row) =>
  row?.instance_id === id &&
  row.base_commit === m.baseCommit &&
  ['test_patch', 'patch', 'problem_statement'].every(k => typeof row[k] === 'string') &&
  hash(row.test_patch) === m.testPatchHash &&
  hash(row.patch) === m.referenceHash &&
  hash(row.problem_statement) === m.statementHash;
// The stored record keeps no reference fix: `patch` and `hints_text` are dropped, leaving the reference's sha256 and the
// file paths it touches (the scope rule needs those, not its content). The held-out test_patch stays for grading.
const patchPaths = patch => [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map(x => x[1]);
export function withoutReference(row) {
  const { patch, hints_text: _hints_text, ...kept } = row,
    paths = patchPaths(patch);
  check(paths.length > 0 && paths.every(SAFE_PATH), 'DATASET_RECORD', 'Reference patch paths are unsafe.');
  return { ...kept, reference_sha256: hash(patch), reference_paths: paths };
}
function referencePaths(m, row) {
  if (typeof row.patch === 'string') return patchPaths(row.patch); // records written before references were dropped
  check(
    row.reference_sha256 === m.referenceHash &&
      Array.isArray(row.reference_paths) &&
      row.reference_paths.length > 0 &&
      row.reference_paths.every(SAFE_PATH),
    'DATASET_RECORD',
    'Stored record lacks the pinned reference identity.'
  );
  return row.reference_paths;
}
// Once the row is selected (and held in memory) the dataset copy is removed: it contains every reference fix.
const dropDataset = root => fs.rmSync(path.join(root, 'dataset.parquet'), { force: true });
// uv state (interpreters, caches) stays inside the task store. Offline unless downloads were allowed.
const uvEnv = (env, root, allowDownloads) => ({
  ...env,
  UV_CACHE_DIR: path.join(root, 'uv-cache'),
  UV_PYTHON_INSTALL_DIR: path.join(root, 'python'),
  UV_PYTHON_BIN_DIR: path.join(root, 'python-bin'),
  UV_PYTHON_PREFERENCE: 'only-managed',
  UV_NO_CONFIG: '1',
  UV_NO_PROGRESS: '1',
  ...(allowDownloads ? {} : { UV_OFFLINE: '1', UV_PYTHON_DOWNLOADS: 'never' })
});
async function uv(args, root, env, what, allowDownloads, wallMs = 600000) {
  let r;
  try {
    r = await command('uv', args, { cwd: root, env, wallMs, maxBytes: 4 * 1024 * 1024 });
  } catch {
    check(false, 'UV_REQUIRED', 'Local Python tasks need uv on PATH for the managed interpreter and pinned packages.', 2);
  }
  if (r.code !== 0 || r.watchdog || r.outputLimited) {
    needDownload(allowDownloads, what);
    check(false, 'COMMAND_FAILED', `uv could not prepare ${what}.`, 1);
  }
  return r;
}
export async function prepareLocal(id, store, env, { allowDownloads = false } = {}) {
  const m = manifest(id),
    e = m.evaluator;
  check(localTask(m), 'TASK_ID', 'Not a local-python benchmark task.', 64);
  check(
    process.platform === 'darwin',
    'EVALUATOR_CONFINEMENT',
    'Local Python evaluation needs macOS sandbox-exec network denial; no equivalent confinement is implemented on this platform.',
    2
  );
  const root = directory(path.join(store, id));
  const oldReceipt = path.join(root, 'prepared.json');
  if (fs.existsSync(oldReceipt)) {
    noLinks(oldReceipt);
    fs.unlinkSync(oldReceipt);
  }
  // Offline-first: a legacy record that still carries a matching reference is used once, then stripped. A stored record
  // without the reference means validation must re-read the pinned dataset, which needs --allow-downloads if it is gone.
  const recordFile = path.join(root, 'record.json'),
    stored = fs.existsSync(recordFile) ? readJSON(recordFile) : null,
    legacy = recordMatches(m, id, stored);
  const parquet = legacy
      ? null
      : await pinnedDataset(
          m,
          root,
          allowDownloads,
          stored
            ? 'the pinned dataset (the task store keeps only the reference hash, so re-validating the reference must re-read it)'
            : 'the pinned dataset'
        ),
    uenv = uvEnv(env, root, allowDownloads);
  // Interpreter: uv-managed, installed only into the store, never onto PATH.
  let found = await command('uv', ['python', 'find', '--no-project', e.python], {
    cwd: root,
    env: uenv,
    wallMs: 60000,
    maxBytes: 65536
  }).catch(() => check(false, 'UV_REQUIRED', 'Local Python tasks need uv on PATH for the managed interpreter and pinned packages.', 2));
  if (found.code !== 0) {
    await uv(['python', 'install', '--no-bin', e.python], root, uenv, 'managed Python ' + e.python, allowDownloads);
    found = await uv(['python', 'find', '--no-project', e.python], root, uenv, 'managed Python ' + e.python, allowDownloads, 60000);
  }
  const interpreter = found.stdout.trim(),
    real = fs.realpathSync(interpreter),
    relative = path.relative(fs.realpathSync(path.join(root, 'python')), real);
  check(
    path.isAbsolute(interpreter) && relative && !relative.startsWith('..') && !path.isAbsolute(relative),
    'EVALUATOR_PYTHON',
    'Managed interpreter is outside the task store.',
    1
  );
  const version = (
    await requireCommand(interpreter, ['-c', 'import platform;print(platform.python_version())'], { cwd: root, env, wallMs: 30000 })
  ).stdout.trim();
  check(version.startsWith(e.python + '.'), 'EVALUATOR_PYTHON', 'Managed interpreter does not match the pinned Python series.', 1);
  const venv = path.join(root, 'venv');
  fs.rmSync(venv, { recursive: true, force: true });
  await uv(
    ['venv', '--no-project', '--quiet', '--python', interpreter, venv],
    root,
    uenv,
    'the evaluator environment',
    allowDownloads,
    120000
  );
  const python = path.join(venv, 'bin', 'python');
  await uv(
    ['pip', 'install', '--quiet', '--python', python, '--only-binary', ':all:', ...e.pip],
    root,
    uenv,
    'pinned packages ' + e.pip.join(' '),
    allowDownloads
  );
  const frozen = (await uv(['pip', 'freeze', '--python', python], root, uenv, 'the package list', allowDownloads, 60000)).stdout
    .split('\n')
    .map(x => x.trim())
    .filter(Boolean)
    .sort();
  check(hash(frozen) === hash([...e.pip].sort()), 'EVALUATOR_PACKAGES', 'Evaluator environment differs from the exact pinned packages.', 1);
  // Record: a legacy record whose pinned hashes all match, otherwise the row selected from the pinned dataset. Either way
  // the reference lives only in memory from here on; the stored record and the store hold its hash, never its text.
  let row = legacy ? stored : null;
  if (!row) {
    const selected = await uv(
      [
        'run',
        '--no-project',
        '--isolated',
        '--python',
        interpreter,
        '--with',
        'pyarrow==18.1.0',
        'python',
        '-c',
        RECORD_SCRIPT,
        parquet,
        id
      ],
      root,
      uenv,
      'the pinned dataset reader (pyarrow==18.1.0)',
      allowDownloads
    );
    row = JSON.parse(selected.stdout);
    check(recordMatches(m, id, row), 'DATASET_RECORD', 'Selected record differs from the pinned manifest.');
  }
  const referencePatch = row.patch;
  writeJSON(recordFile, withoutReference(row));
  dropDataset(root);
  check(
    JSON.parse(row.FAIL_TO_PASS).length === m.failToPassCount && JSON.parse(row.PASS_TO_PASS).length === m.passToPassCount,
    'DATASET_RECORD',
    'Pinned test counts differ.'
  );
  await datasetCard(m, root, allowDownloads);
  // Source: a shallow fetch of exactly the base commit, used only to write the history-free export.
  const source = path.join(root, 'source');
  if (!fs.existsSync(path.join(source, '.git'))) {
    needDownload(allowDownloads, 'the pinned source commit');
    fs.rmSync(source, { recursive: true, force: true });
    directory(source);
    await git(['init', '--quiet'], source, env);
    await requireCommand('git', ['fetch', '--quiet', '--depth=1', '--no-tags', m.repository, m.baseCommit], {
      cwd: source,
      env,
      wallMs: 1200000,
      maxBytes: 4 * 1024 * 1024
    });
  }
  check(
    (await git(['rev-parse', '--verify', m.baseCommit + '^{commit}'], source, env)).stdout.trim() === m.baseCommit,
    'SOURCE_COMMIT',
    'Pinned base commit is unavailable.',
    1
  );
  fs.writeFileSync(path.join(source, '.git', 'info', 'attributes'), '* -export-ignore -export-subst\n');
  const tree = (await git(['rev-parse', m.baseCommit + '^{tree}'], source, env)).stdout.trim(),
    tarFile = path.join(root, 'base.tar');
  await requireCommand('git', ['archive', '--format=tar', '-o', tarFile, m.baseCommit], {
    cwd: source,
    env,
    wallMs: 300000,
    maxBytes: 1024 * 1024
  });
  const exp = { file: 'base.tar', sha256: hash(fs.readFileSync(tarFile)), tree };
  const trial = path.join(root, 'export-check-' + token());
  try {
    await materialize(trial, root, exp, env);
  } finally {
    fs.rmSync(trial, { recursive: true, force: true });
  }
  const draft = {
    evaluator: {
      kind: e.kind,
      python: { path: path.relative(root, interpreter), realPath: path.relative(root, real), sha256: hash(fs.readFileSync(real)), version },
      venv: 'venv',
      pip: frozen,
      confinement: 'macos-sandbox-exec-no-network-writes-in-eval-dir'
    },
    export: exp
  };
  const baseline = await evaluateLocal(id, '', store, env, draft);
  const reference = await evaluateLocal(id, referencePatch, store, env, draft);
  check(
    !baseline.passed &&
      baseline.completed &&
      baseline.exitCode > 0 &&
      baseline.exitCode < 128 &&
      baseline.expectedFailures === m.failToPassCount &&
      baseline.missing === 0 &&
      baseline.ambiguous === 0 &&
      baseline.skipped === 0 &&
      baseline.regressions === 0 &&
      reference.passed,
    'TASK_VALIDATION',
    'Pinned local evaluator did not reproduce baseline failures and reference success.',
    1
  );
  const prepared = {
    version: 1,
    id,
    manifestHash: hash(m),
    validated: true,
    ...draft,
    baseline,
    reference,
    referenceRetained: false,
    at: new Date().toISOString(),
    evaluatorOS: process.platform,
    evaluatorArch: process.arch,
    evaluatorPython: version
  };
  writeJSON(oldReceipt, prepared);
  return prepared;
}
export const prepareTask = (id, store, env, options) =>
  id === 'lightweight'
    ? prepareLightweight(store, env)
    : localTask(manifest(id))
      ? prepareLocal(id, store, env, options)
      : preparePressure(id, store, env, options);
export async function evaluateLightweight(workspace, evaluatorRoot, env) {
  noLinks(path.join(workspace, 'ranges.mjs'));
  const dir = directory(path.join(evaluatorRoot, 'smoke-' + token()));
  try {
    fs.copyFileSync(path.join(workspace, 'ranges.mjs'), path.join(dir, 'ranges.mjs'));
    fs.writeFileSync(path.join(dir, 'check.mjs'), SMOKE_CHECK);
    const requests = SMOKE_CASES.map(c => ({ id: token(), input: structuredClone(c.input) }));
    const runner = path.join(dir, 'check.mjs'),
      candidate = path.join(dir, 'ranges.mjs');
    const r = await command(
      process.execPath,
      [
        process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
        `--allow-fs-read=${runner}`,
        `--allow-fs-read=${candidate}`,
        runner,
        pathToFileURL(candidate).href
      ],
      {
        cwd: dir,
        env: { PATH: env.PATH, TMPDIR: dir, TMP: dir, TEMP: dir, ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}) },
        input: requests.map(x => JSON.stringify(x)).join('\n') + '\n',
        wallMs: 10000,
        maxBytes: 65536
      }
    );
    const replies = [];
    for (const line of r.stdout.split('\n'))
      try {
        replies.push(JSON.parse(line));
      } catch {}
    const results = SMOKE_CASES.map((c, i) => {
      try {
        assert.equal(r.code, 0);
        assert.equal(r.watchdog, false);
        const matches = replies.filter(x => x.id === requests[i].id);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].error, undefined);
        assert.deepEqual(matches[0].result, c.output);
        assert.deepEqual(matches[0].input, c.input);
        return { name: c.name, passed: true };
      } catch {
        return { name: c.name, passed: false };
      }
    });
    const pass = results.filter(x => x.passed).length;
    return {
      passed: pass === SMOKE_CASES.length,
      pass,
      total: SMOKE_CASES.length,
      results,
      protocol: 'supervisor-asserted-function-results'
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export async function prepareLightweight(store, env) {
  const root = directory(path.join(store, 'lightweight'));
  const tmp = directory(path.join(root, 'validation-' + token()));
  try {
    fs.writeFileSync(path.join(tmp, 'ranges.mjs'), BROKEN);
    const baseline = await evaluateLightweight(tmp, root, env);
    fs.writeFileSync(path.join(tmp, 'ranges.mjs'), REFERENCE);
    const reference = await evaluateLightweight(tmp, root, env);
    check(!baseline.passed && reference.passed, 'TASK_VALIDATION', 'Task baseline/reference validation failed.', 1);
    const record = {
      version: 1,
      id: 'lightweight',
      manifestHash: hash(manifest('lightweight')),
      validated: true,
      baseline,
      reference,
      evaluatorHash: hash(SMOKE_CHECK),
      at: new Date().toISOString()
    };
    writeJSON(path.join(root, 'prepared.json'), record);
    return record;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
export async function preparePressure(id, store, env, { allowDownloads = false } = {}) {
  const m = manifest(id);
  check(id !== 'lightweight', 'TASK_ID', 'Use smoke preparation.');
  check(allowDownloads, 'DOWNLOAD_CONSENT', 'Task setup downloads require --allow-downloads, separate from inference consent.', 2);
  const root = directory(path.join(store, id));
  // A failed re-preparation must not leave an old qualifying receipt behind.
  const oldReceipt = path.join(root, 'prepared.json');
  if (fs.existsSync(oldReceipt)) {
    noLinks(oldReceipt);
    fs.unlinkSync(oldReceipt);
  }
  const parquet = await pinnedDataset(m, root, allowDownloads);
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const selected = await requireCommand(python, ['-c', RECORD_SCRIPT, parquet, id], {
    cwd: root,
    env,
    wallMs: 30000,
    maxBytes: 2 * 1024 * 1024
  });
  const row = JSON.parse(selected.stdout);
  check(
    row.base_commit === m.baseCommit && hash(row.test_patch) === m.testPatchHash && hash(row.patch) === m.referenceHash,
    'DATASET_RECORD',
    'Selected record differs from the pinned manifest.'
  );
  const referencePatch = row.patch;
  writeJSON(path.join(root, 'record.json'), withoutReference(row));
  dropDataset(root);
  await datasetCard(m, root, allowDownloads);
  const source = path.join(root, 'source');
  if (!fs.existsSync(source)) await git(['clone', '--quiet', '--filter=blob:none', '--no-checkout', m.repository, source], root, env);
  await git(['checkout', '--quiet', m.baseCommit], source, env);
  await requireCommand('docker', ['pull', '--platform', 'linux/amd64', m.image], {
    cwd: root,
    env,
    wallMs: 1200000,
    maxBytes: 4 * 1024 * 1024
  });
  const info = await requireCommand('docker', ['image', 'inspect', m.image, '--format', '{{.Id}}'], { cwd: root, env, wallMs: 30000 });
  const image = info.stdout.trim();
  check(/^sha256:[a-f0-9]{64}$/.test(image), 'IMAGE_ID', 'Cannot pin task image.');
  const baseline = await evaluatePressure(id, '', store, env, image);
  const reference = await evaluatePressure(id, referencePatch, store, env, image);
  check(
    !baseline.passed &&
      baseline.completed &&
      baseline.exitCode > 0 &&
      baseline.exitCode < 128 &&
      baseline.expectedFailures > 0 &&
      baseline.missing === 0 &&
      baseline.ambiguous === 0 &&
      baseline.skipped === 0 &&
      baseline.regressions === 0 &&
      reference.passed,
    'TASK_VALIDATION',
    'Pinned evaluator did not reproduce baseline failures and reference success.',
    1
  );
  const prepared = {
    version: 1,
    id,
    manifestHash: hash(m),
    validated: true,
    image,
    baseline,
    reference,
    referenceRetained: false,
    at: new Date().toISOString(),
    evaluatorOS: 'linux',
    evaluatorArch: 'x64'
  };
  writeJSON(path.join(root, 'prepared.json'), prepared);
  return prepared;
}
export function parseDjango(log, names) {
  const lines = log.replaceAll('\r\n', '\n').split('\n'),
    states = {};
  const starts = (line, name) => line === name || line.startsWith(name + ' ') || line.startsWith(name + '\t');
  for (const name of names) {
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (!starts(lines[i], name)) continue;
      let suffix = lines[i].slice(name.length);
      // unittest puts the first docstring line on its own line when present.
      const description = !suffix.trim() && lines[i + 1] && !names.some(n => starts(lines[i + 1], n));
      if (description) suffix = lines[i + 1];
      const hit = suffix.match(
        description ? /(?:^|\s)\.\.\.\s*(ok|FAIL|ERROR|skipped(?:\s.*)?)\s*$/ : /^\s+\.\.\.\s*(ok|FAIL|ERROR|skipped(?:\s.*)?)\s*$/
      );
      if (hit) hits.push(hit[1]);
    }
    states[name] =
      hits.length > 1
        ? 'ambiguous'
        : !hits.length
          ? 'missing'
          : hits[0] === 'ok'
            ? 'passed'
            : hits[0].startsWith('skipped')
              ? 'skipped'
              : 'failed';
  }
  return states;
}
// SWE-bench parse_log_sympy semantics for `bin/test --verbose`: one `<name> <status>` line per test, where a file's last
// line may carry `[OK]`/`[FAIL]`. Skips may carry a message before the status letter. A name matched twice is ambiguous.
const SYMPY_STATUS = {
  ok: 'passed',
  F: 'failed',
  E: 'failed',
  f: 'failed',
  X: 'failed',
  T: 'failed',
  s: 'skipped',
  w: 'skipped',
  K: 'skipped'
};
export function parseSympy(log, names) {
  const lines = log
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map(line => line.trim().replace(/\s+\[(?:OK|FAIL)\]$/, '')),
    states = {};
  for (const name of names) {
    const hits = [];
    for (const line of lines) {
      if (!line.startsWith(name + ' ')) continue;
      const tail = line.slice(name.length).trim();
      const status = Object.hasOwn(SYMPY_STATUS, tail) ? SYMPY_STATUS[tail] : /\s[swK]$/.test(tail) ? 'skipped' : null;
      if (status) hits.push(status);
    }
    states[name] = hits.length > 1 ? 'ambiguous' : !hits.length ? 'missing' : hits[0];
  }
  return states;
}
export function pressureOutcome(
  row,
  result,
  { parse = parseDjango, evaluator = 'adapted-pinned-SWE-bench-tests', os = 'linux', arch = 'x64' } = {}
) {
  const f2p = JSON.parse(row.FAIL_TO_PASS),
    p2p = JSON.parse(row.PASS_TO_PASS);
  check(
    Array.isArray(f2p) &&
      f2p.length > 0 &&
      Array.isArray(p2p) &&
      p2p.length > 0 &&
      [...f2p, ...p2p].every(n => typeof n === 'string' && n.length > 0) &&
      new Set([...f2p, ...p2p]).size === f2p.length + p2p.length,
    'TEST_NAMES',
    'Expected test identities must be nonempty and distinct.'
  );
  const states = parse(result.stdout + '\n' + result.stderr, [...f2p, ...p2p]);
  const fixed = f2p.filter(n => states[n] === 'passed').length,
    regressions = p2p.filter(n => states[n] !== 'passed').length;
  const completed = Number.isInteger(result.code) && !result.watchdog && !result.outputLimited;
  return {
    passed: completed && result.code === 0 && fixed === f2p.length && regressions === 0,
    completed,
    exitCode: result.code,
    expectedFailures: f2p.filter(n => states[n] === 'failed').length,
    fixed,
    total: f2p.length,
    regressions,
    regressionTotal: p2p.length,
    missing: Object.values(states).filter(s => s === 'missing').length,
    ambiguous: Object.values(states).filter(s => s === 'ambiguous').length,
    skipped: Object.values(states).filter(s => s === 'skipped').length,
    censored: Boolean(result.watchdog || result.outputLimited),
    logHash: hash(result.stdout + result.stderr),
    evaluator,
    os,
    arch
  };
}
export async function evaluatePressure(id, patch, store, env, imageOverride) {
  const m = manifest(id),
    root = path.join(store, id),
    row = readJSON(path.join(root, 'record.json'));
  const image = imageOverride ?? readJSON(path.join(root, 'prepared.json')).image;
  const run = directory(path.join(root, 'eval-' + token()));
  const nonce = token(),
    name = 'hurry-up-eval-' + nonce;
  const ownership = { name, image, nonce, owner: { pid: process.pid, identity: processIdentity(process.pid) }, created: false };
  writeJSON(path.join(run, 'ownership.json'), ownership, true);
  // Candidate modifications to held-out files are reset before the trusted test patch.
  const testPaths = patchPaths(row.test_patch);
  check(
    testPaths.length > 0 && testPaths.every(x => /^tests\/[\w./-]+$/.test(x) && !x.includes('..')),
    'TEST_PATH',
    'Unsafe dataset test path.'
  );
  const script = `set -eu\nsource /opt/miniconda3/bin/activate testbed\ncd /testbed\ngit reset --hard ${m.baseCommit}\ngit clean -fd\nif [ -s /candidate.patch ]; then git apply --whitespace=nowarn /candidate.patch; fi\ngit checkout ${m.baseCommit} -- tests\ngit clean -fd -- tests\ngit apply --whitespace=nowarn /tests.patch\npython tests/runtests.py ${m.testModules.join(' ')} --verbosity 2 --settings=test_sqlite --parallel 1\n`;
  fs.writeFileSync(path.join(run, 'candidate.patch'), patch);
  fs.writeFileSync(path.join(run, 'tests.patch'), row.test_patch);
  fs.writeFileSync(path.join(run, 'eval.sh'), script);
  try {
    await requireCommand(
      'docker',
      [
        'create',
        '--name',
        name,
        '--label',
        'hurry-up.bench=task-evaluation',
        '--label',
        'hurry-up.bench.owner=' + nonce,
        '--platform',
        'linux/amd64',
        '--network',
        'none',
        '--memory',
        '6g',
        '--cpus',
        '2',
        '--pids-limit',
        '512',
        image,
        'bash',
        '/eval.sh'
      ],
      { cwd: run, env, wallMs: 60000 }
    );
    ownership.created = true;
    writeJSON(path.join(run, 'ownership.json'), ownership);
    for (const file of ['candidate.patch', 'tests.patch', 'eval.sh'])
      await requireCommand('docker', ['cp', path.join(run, file), `${name}:/${file}`], { cwd: run, env, wallMs: 30000 });
    const r = await command('docker', ['start', '--attach', name], { cwd: run, env, wallMs: 600000, maxBytes: 8 * 1024 * 1024 });
    return pressureOutcome(row, r);
  } finally {
    await recoverEvaluation(run, env, { current: true });
  }
}
const PY_SANDBOX_PATH = p => {
  const real = fs.realpathSync(p);
  check(!/["\\\r\n]/.test(real), 'SANDBOX_PATH', 'Sandbox paths must not contain quotes, backslashes or newlines.', 2);
  return JSON.stringify(real);
};
// Candidate code runs here: no network, and writes only inside this evaluation directory (plus /dev sinks).
export const localEvaluatorPolicy = run =>
  `(version 1) (allow default) (deny network*) (deny file-write*) (allow file-write* (subpath ${PY_SANDBOX_PATH(run)}) (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`;
export async function evaluateLocal(id, patch, store, env, draft) {
  const m = manifest(id),
    root = path.join(store, id),
    row = readJSON(path.join(root, 'record.json')),
    prep = draft ?? readJSON(path.join(root, 'prepared.json'));
  check(localTask(m), 'TASK_ID', 'Not a local-python benchmark task.', 64);
  check(
    process.platform === 'darwin',
    'EVALUATOR_CONFINEMENT',
    'Local Python evaluation needs macOS sandbox-exec network denial; no equivalent confinement is implemented on this platform.',
    2
  );
  const python = path.join(root, prep.evaluator.venv, 'bin', 'python');
  check(
    hash(fs.readFileSync(fs.realpathSync(python))) === prep.evaluator.python.sha256,
    'EVALUATOR_DRIFT',
    'Prepared evaluator interpreter changed.'
  );
  const tarFile = path.join(root, 'base.tar');
  noLinks(tarFile);
  check(hash(fs.readFileSync(tarFile)) === prep.export.sha256, 'EXPORT_DRIFT', 'History-free task export changed since preparation.');
  // Held-out files are exactly the manifest's test files, which the dataset test patch must touch and nothing else.
  const testPaths = patchPaths(row.test_patch);
  check(
    hash(testPaths) === hash(m.evaluator.testFiles) && testPaths.every(SAFE_PATH),
    'TEST_PATH',
    'Dataset test patch differs from the pinned held-out test files.'
  );
  const run = directory(path.join(root, 'eval-' + token()));
  writeJSON(
    path.join(run, 'ownership.json'),
    { kind: 'local-python', owner: { pid: process.pid, identity: processIdentity(process.pid) } },
    true
  );
  const notRun = reason => ({
    ...pressureOutcome(
      row,
      { code: null, stdout: '', stderr: '', watchdog: false, outputLimited: false },
      { parse: parseSympy, evaluator: 'local-pinned-SWE-bench-tests', os: process.platform, arch: process.arch }
    ),
    notRun: reason
  });
  try {
    const repo = directory(path.join(run, 'repo')),
      tmp = directory(path.join(run, 'tmp'));
    await requireCommand('tar', ['-xf', tarFile, '-C', repo], { cwd: run, env, wallMs: 300000, maxBytes: 1024 * 1024 });
    // Its own repository, so git apply never resolves an enclosing checkout; nothing is committed here.
    await git(['init', '--quiet'], repo, env);
    const pristine = new Map(
      testPaths.map(p => {
        const f = path.join(repo, p);
        return [p, fs.existsSync(f) ? fs.readFileSync(f) : null];
      })
    );
    fs.writeFileSync(path.join(run, 'candidate.patch'), patch);
    fs.writeFileSync(path.join(run, 'tests.patch'), row.test_patch);
    const apply = async file => {
      const r = await command('git', ['apply', '--whitespace=nowarn', file], { cwd: repo, env, wallMs: 60000, maxBytes: 1024 * 1024 });
      return r.code === 0 && !r.watchdog;
    };
    if (patch && !(await apply(path.join(run, 'candidate.patch')))) return notRun('candidate-patch-rejected');
    // Candidate changes to held-out files are reset to base before the trusted test patch (SWE-bench semantics).
    for (const [p, bytes] of pristine) {
      const f = path.join(repo, p);
      fs.rmSync(f, { recursive: true, force: true });
      noLinks(path.dirname(f));
      if (bytes) {
        directory(path.dirname(f));
        fs.writeFileSync(f, bytes);
      }
    }
    if (!(await apply(path.join(run, 'tests.patch')))) return notRun('test-patch-rejected');
    const r = await command(
      '/usr/bin/sandbox-exec',
      ['-p', localEvaluatorPolicy(run), python, 'bin/test', '-C', '--verbose', ...testPaths],
      {
        cwd: repo,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: tmp,
          TMPDIR: tmp,
          LANG: 'en_US.UTF-8',
          PYTHONWARNINGS: 'ignore::UserWarning,ignore::SyntaxWarning',
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONNOUSERSITE: '1'
        },
        wallMs: 600000,
        maxBytes: 8 * 1024 * 1024
      }
    );
    return pressureOutcome(row, r, {
      parse: parseSympy,
      evaluator: 'local-pinned-SWE-bench-tests',
      os: process.platform,
      arch: process.arch
    });
  } finally {
    fs.rmSync(run, { recursive: true, force: true });
  }
}
// Benchmark scope: the directories of the reference patch's files, new test files under <package>/**/tests/ for the
// reference's top-level packages, and TASK.md. Renames and copies fail closed. Django pressure keeps its directory rule.
export function taskScope(id, lines, store) {
  const m = manifest(id),
    paths = lines.map(line => line.slice(3).replace(/^.* -> /, ''));
  if (id === 'lightweight') {
    // Lightweight v2: exactly the fix, the requested test file while it is new (untracked, or newly added to the index and
    // possibly edited since) and TASK.md, by exact unquoted name. Renames/copies and other statuses fail closed.
    const requested = line => {
      const xy = line.slice(0, 2),
        p = line.slice(3);
      return !/[RC]/.test(xy) && (p === 'TASK.md' || p === 'ranges.mjs' || (p === 'ranges.test.mjs' && ['??', 'A ', 'AM'].includes(xy)));
    };
    return { checked: true, passed: lines.every(requested), changedPathHashes: paths.map(hash), rule: scopeRule(id, m.suite) };
  }
  const gold = referencePaths(m, readJSON(path.join(store, id, 'record.json'))),
    allowed = gold.map(p => path.posix.dirname(p) + '/');
  const inAllowed = p => p === 'TASK.md' || allowed.some(a => p.startsWith(a));
  if (!localTask(m))
    return { checked: true, passed: paths.every(inAllowed), changedPathHashes: paths.map(hash), rule: scopeRule(id, m.suite) };
  const packages = new Set(gold.map(p => p.split('/')[0]));
  const newTest = (xy, p) =>
    ['??', 'A ', 'AM'].includes(xy) && packages.has(p.split('/')[0]) && /^[\w.-]+\/(?:[\w.-]+\/)*tests\/[\w.-]+\.py$/.test(p);
  const ok = line => {
    const xy = line.slice(0, 2),
      p = line.slice(3);
    return !/[RC]/.test(xy) && SAFE_PATH(p) && (inAllowed(p) || newTest(xy, p));
  };
  return { checked: true, passed: lines.every(ok), changedPathHashes: paths.map(hash), rule: scopeRule(id, m.suite) };
}
export async function evaluateTask(id, workspace, store, env) {
  const changed = await git(['status', '--porcelain=v1', '--untracked-files=all'], workspace, env);
  const lines = changed.stdout.split('\n').filter(Boolean),
    scope = taskScope(id, lines, store),
    local = id !== 'lightweight' && localTask(manifest(id));
  let result;
  if (id === 'lightweight') result = await evaluateLightweight(workspace, store, env);
  else {
    await git(['add', '--intent-to-add', '--', '.'], workspace, env);
    const r = await git(['diff', '--binary', 'HEAD', '--', '.', ...(local ? [':(exclude)TASK.md'] : [])], workspace, env);
    result = local ? await evaluateLocal(id, r.stdout, store, env) : await evaluatePressure(id, r.stdout, store, env);
  }
  return {
    ...result,
    functionalPassed: result.passed === true,
    passed: result.passed === true && scope.checked === true && scope.passed === true,
    scope
  };
}
export async function recoverEvaluation(run, env, { current = false } = {}) {
  noLinks(run);
  const o = readJSON(path.join(run, 'ownership.json'));
  // Local evaluations own no container: an interrupted one leaves only its directory once its supervisor is gone.
  if (o.kind === 'local-python') {
    check(current || !alive(o.owner), 'EVALUATOR_ACTIVE', 'Evaluator supervisor is still alive.');
    fs.rmSync(run, { recursive: true, force: true });
    return { removed: true };
  }
  check(/^hurry-up-eval-[a-f0-9]{48}$/.test(o.name) && o.name.endsWith(o.nonce), 'EVALUATOR_OWNERSHIP', 'Invalid evaluator ownership.');
  check(current || !alive(o.owner), 'EVALUATOR_ACTIVE', 'Evaluator supervisor is still alive.');
  const inspected = await command('docker', ['inspect', o.name], { cwd: run, env, wallMs: 30000, ignoreAbort: true });
  if (inspected.code === 0) {
    const c = JSON.parse(inspected.stdout)[0];
    check(
      c.Image === o.image && c.Config?.Labels?.['hurry-up.bench.owner'] === o.nonce && /^[a-f0-9]{64}$/.test(c.Id),
      'EVALUATOR_OWNERSHIP',
      'Container identity changed; refusing cleanup.'
    );
    await requireCommand('docker', ['rm', '--force', c.Id], { cwd: run, env, wallMs: 30000, ignoreAbort: true });
  } else
    check(
      /No such (?:object|container)/i.test(inspected.stderr),
      'EVALUATOR_INSPECTION',
      'Cannot establish whether evaluator container is gone.',
      1
    );
  fs.rmSync(run, { recursive: true, force: true });
  return { removed: true };
}
export async function recoverEvaluations(store, env) {
  const results = [];
  for (const id of TASK_IDS.filter(x => x !== 'lightweight')) {
    const root = path.join(store, id);
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root).filter(x => /^eval-[a-f0-9]{48}$/.test(x)))
      results.push(await recoverEvaluation(path.join(root, name), env));
  }
  return results;
}
export function calibrationQualified(records, { host, topology, task, version, routeHash, effort }) {
  const matching = records.filter(
    r =>
      r.host === host &&
      r.topology === topology &&
      r.task === task &&
      r.version === version &&
      r.routeHash === routeHash &&
      (r.effort ?? null) === (effort ?? null) &&
      r.arm === 'ordinary' &&
      r.level === 'provider-backed' &&
      r.cleanStart === true
  );
  const unique = [...new Map(matching.map(r => [r.sessionId, r])).values()];
  const completed = unique.filter(r => !r.censored && r.taskPassed && Number.isFinite(r.durationMs));
  const times = completed.map(r => r.durationMs).sort((a, b) => a - b);
  const median = times.length ? times[Math.floor(times.length / 2)] : null;
  return {
    qualified: unique.length >= 3 && completed.length >= 2 && median > 300000,
    attempts: unique.length,
    completed: completed.length,
    censored: unique.filter(r => r.censored).length,
    medianMs: median,
    typicalTenToTwentyMinutes: median >= 600000 && median <= 1200000
  };
}
