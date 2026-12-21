import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { unpackArchive } from '../../bench/package.mjs';
import { codeFingerprint } from './fingerprint.mjs';
import { ignoredLocal } from '../../bench/util.mjs';

// Private reference contents and derived search terms stay in process memory.
// Only counts, hashes and affected repository-relative filenames are reported.
export function checkPrivacy(reference) {
  const repo = path.resolve(import.meta.dirname, '../..');
  assert.ok(reference && path.isAbsolute(reference), 'Supply one explicit external reference file.');
  // A reference may live outside the checkout or in its git-ignored references/ folder, which this scan never reads.
  const inside = path.resolve(reference).startsWith(repo + path.sep),
    local = path.relative(repo, path.resolve(reference)).split(path.sep)[0] === 'references' && ignoredLocal(repo, 'references');
  assert.ok(!inside || local, 'Reference must remain outside the destination repository or in its ignored references/ folder.');
  const observedAt = new Date().toISOString(),
    codeHash = codeFingerprint(repo);
  const raw = fs.readFileSync(reference, 'utf8');
  assert.ok(Buffer.byteLength(raw) < 2 * 1024 * 1024, 'Reference exceeds scan bound.');
  const start = raw.search(/(?:^|\n)#+[^\n]*(?:private|appendix)/i);
  assert.ok(start >= 0, 'Private reference section was not identified.');
  const appendix = raw.slice(start),
    publicPart = raw.slice(0, start);
  const candidates = [...appendix.matchAll(/https?:\/\/[^\s<>"'`)]+/g)].flatMap(m => {
    try {
      const u = new URL(m[0]);
      return [u.hostname, m[0]];
    } catch {
      return [];
    }
  });
  for (const m of appendix.matchAll(/`([^`\n]{8,200})`/g))
    if (/^[A-Za-z0-9_.-]+$/.test(m[1]) && (m[1].includes('.') || /^[A-Z][A-Z0-9_]+$/.test(m[1]))) candidates.push(m[1]);
  const terms = [...new Set(candidates.filter(s => s.length >= 8 && !publicPart.includes(s)))];
  assert.ok(terms.length > 0, 'No private transport candidates were identified.');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance privacy ü '))),
    identity = fs.lstatSync(root);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const run = (command, args) => {
    const p = spawnSync(command, args, {
      cwd: repo,
      env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0' },
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024
    });
    assert.equal(p.status, 0, 'Bounded local scan command failed.');
    return p.stdout;
  };
  const rules = [
    /(?:BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/,
    /\b(?:sk-[A-Za-z0-9_-]{24,}|ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{24,})/,
    /\bAKIA[A-Z0-9]{16}\b/,
    /\bBearer\s+[A-Za-z0-9._~+/=-]{32,}/
  ];
  function scan(base, names) {
    const files = [],
      hits = [],
      skipped = [];
    for (const name of [...new Set(names)].sort()) {
      const file = path.resolve(base, name);
      assert.ok(file.startsWith(base + path.sep));
      if (!fs.existsSync(file)) continue;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) {
        skipped.push(name);
        continue;
      }
      const bytes = fs.readFileSync(file),
        text = bytes.toString('utf8');
      files.push([name, digest(bytes)]);
      if (terms.some(term => text.includes(term)) || rules.some(rule => rule.test(text))) hits.push(name);
    }
    return { files: files.length, contentHash: digest(JSON.stringify(files)), hits, skipped };
  }
  try {
    const tree = scan(repo, run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
    run('pnpm', ['pack', '--config.ignore-scripts=true', '--pack-destination', root]);
    const names = fs.readdirSync(root).filter(n => n.endsWith('.tgz'));
    assert.equal(names.length, 1);
    const archive = unpackArchive(path.join(root, names[0]), path.join(root, 'archive'));
    const packed = scan(
      path.join(root, 'archive'),
      archive.files.map(n => n.replace(/^package\//, ''))
    );
    const finishedCodeHash = codeFingerprint(repo);
    return {
      version: 1,
      observedAt,
      codeHash,
      finishedCodeHash,
      stableContent: codeHash === finishedCodeHash,
      scope: 'tracked and nonignored destination regular files plus actual packed archive; no filesystem-wide scan',
      privateReferenceHash: digest(raw),
      privateCandidates: terms.length,
      archiveHash: archive.sha256,
      tree,
      archive: packed,
      passed: codeHash === finishedCodeHash && !tree.hits.length && !packed.hits.length && !tree.skipped.length && !packed.skipped.length,
      inferenceRequests: 0
    };
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(current.dev, identity.dev);
    assert.equal(current.ino, identity.ino);
    assert.equal(current.isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkPrivacy(process.argv[2]);
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ passed: false, error: 'Bounded privacy scan failed; no reference content emitted.' }));
    process.exitCode = 1;
  }
}
