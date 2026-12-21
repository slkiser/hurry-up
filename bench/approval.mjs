import fs from 'node:fs';
import path from 'node:path';
import { directory, check, noLinks, token, readJSON, writeJSON } from './util.mjs';
import { alive, processIdentity } from './process.mjs';

export function claimApproval(stateDirectory, digest) {
  check(/^[a-f0-9]{64}$/.test(digest), 'APPROVAL_DIGEST', 'Invalid approval digest.');
  const parent = directory(path.join(stateDirectory, 'approvals')),
    lock = path.join(parent, digest + '.claim');
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (e) {
    if (e.code === 'EEXIST') check(false, 'APPROVAL_LOCKED', 'Another runner owns this approval, or its abandoned claim needs recovery.');
    throw e;
  }
  const owner = { pid: process.pid, identity: processIdentity(process.pid), nonce: token() };
  check(owner.identity, 'OWNER_IDENTITY', 'Cannot establish approval owner identity.');
  writeJSON(path.join(lock, 'owner.json'), owner, true);
  return {
    owner,
    release() {
      noLinks(lock);
      const current = readJSON(path.join(lock, 'owner.json'));
      check(current.nonce === owner.nonce && current.identity === owner.identity, 'APPROVAL_OWNER', 'Approval claim ownership changed.');
      fs.unlinkSync(path.join(lock, 'owner.json'));
      fs.rmdirSync(lock);
    }
  };
}
export function recoverApproval(stateDirectory, digest) {
  const lock = path.join(stateDirectory, 'approvals', digest + '.claim');
  if (!fs.existsSync(lock)) return;
  noLinks(lock);
  const owner = readJSON(path.join(lock, 'owner.json'));
  check(!alive(owner), 'APPROVAL_ACTIVE', 'Approval owner is still alive.');
  const identity = processIdentity(owner.pid);
  if (!identity) {
    try {
      process.kill(owner.pid, 0);
      check(false, 'APPROVAL_IDENTITY', 'Cannot prove approval owner is gone.');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
  }
  fs.unlinkSync(path.join(lock, 'owner.json'));
  fs.rmdirSync(lock);
}
