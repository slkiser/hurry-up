import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PI_1_0_RELEASE_AGE_EXCEPTION,
  releaseAgeException,
  exceptionYaml,
  checkExceptionUnchanged
} from './acceptance/install-bench-clis.mjs';
import { installBenchClis } from './acceptance/install-bench-clis.mjs';

test('the only release-age exception is the eight maintainer-authorised @earendil-works 1.0.0 packages', () => {
  assert.equal(PI_1_0_RELEASE_AGE_EXCEPTION.length, 8);
  assert.ok(PI_1_0_RELEASE_AGE_EXCEPTION.every(p => /^@earendil-works\/[a-z-]+@1\.0\.0$/.test(p)));
  assert.deepEqual(releaseAgeException(PI_1_0_RELEASE_AGE_EXCEPTION.join(',')), [...PI_1_0_RELEASE_AGE_EXCEPTION].sort());
  assert.equal(releaseAgeException(undefined), null);
  for (const bad of [
    'left-pad@1.0.0',
    '@earendil-works/pi-ai@1.0.1',
    '@earendil-works/pi-ai',
    '',
    '@earendil-works/pi-ai@1.0.0,lodash@4.17.21'
  ])
    assert.throws(() => releaseAgeException(bad || ','), { code: 'RELEASE_AGE_EXCEPTION' }, bad);
});

test('an install whose workspace gained any exclusion beyond the authorised list is detected', () => {
  const allowed = ['@earendil-works/pi-ai@1.0.0'];
  const base = 'nodeLinker: hoisted\nminimumReleaseAgeStrict: true\n';
  assert.equal(checkExceptionUnchanged(base + exceptionYaml(allowed), allowed), true);
  assert.equal(checkExceptionUnchanged(base + exceptionYaml([...allowed, '@evil/pkg@9.9.9']), allowed), false, 'pnpm added a package');
  assert.equal(checkExceptionUnchanged(base, null), true, 'no exception requested, none recorded');
  assert.equal(checkExceptionUnchanged(base + exceptionYaml(allowed), null), false, 'an exclusion appeared without authorisation');
  assert.match(exceptionYaml(allowed), /minimumReleaseAgeExclude:/);
  assert.doesNotMatch(base + exceptionYaml(allowed), /minimumReleaseAgeStrict: false/);
});

test('the exception cannot be applied to any CLI copy other than pi-1.0.0', async () => {
  const exception = [...PI_1_0_RELEASE_AGE_EXCEPTION];
  await assert.rejects(installBenchClis({ root: '/nonexistent-never-created', exception }), { code: 'RELEASE_AGE_EXCEPTION' });
  await assert.rejects(installBenchClis({ root: '/nonexistent-never-created', only: ['pi', 'pi-1.0.0'], exception }), {
    code: 'RELEASE_AGE_EXCEPTION'
  });
});
