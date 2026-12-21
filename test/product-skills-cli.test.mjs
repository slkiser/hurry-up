import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, unlinkSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync, lstatSync, readdirSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { install, status, uninstall } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

// `pnpm dlx skills add slkiser/hurry-up` (vercel-labs/skills 1.7.0) copies each skills/*/SKILL.md whose frontmatter has string name
// and description into one master folder, ~/.agents/skills/<name>, and links each agent's skills folder to it with a relative
// directory symlink (or copies it with --copy). A skill whose frontmatter metadata.internal is true is skipped unless
// INSTALL_INTERNAL_SKILLS=1.
const SKILL = readFileSync(new URL('../skills/hurry-up/SKILL.md', import.meta.url), 'utf8');
const skillsCliFrontmatter = raw => {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  return m ? (parse(m[1]) ?? {}) : {};
};
function fixture(t, host = 'claude') {
  const dir = privateTemp('hurryup-skills-cli-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    HURRYUP_HOME: join(dir, 'state'),
    CODEX_HOME: join(dir, '.codex'),
    CLAUDE_CONFIG_DIR: join(dir, '.claude'),
    GEMINI_HOME: join(dir, '.gemini')
  };
  const discovery = host => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) });
  // The skills CLI's global layout: master copy plus a relative link from the agent's skills folder.
  const master = join(dir, '.agents', 'skills', 'hurry-up');
  const skillsAdd = (agentSkills, content = SKILL) => {
    mkdirSync(master, { recursive: true });
    writeFileSync(join(master, 'SKILL.md'), content);
    if (agentSkills) {
      mkdirSync(agentSkills, { recursive: true });
      symlinkSync(relative(agentSkills, master), join(agentSkills, 'hurry-up'));
    }
  };
  return {
    dir,
    env,
    master,
    skillsAdd,
    options: { host, scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: {} },
    deps: { env, discovery }
  };
}

const names = ['hurry-up', 'persist'];
test('the skills CLI sees exactly two public skills and both describe the one-confirm setup', () => {
  const skills = readdirSync(new URL('../skills/', import.meta.url)).filter(name =>
    existsSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url))
  );
  assert.deepEqual(skills.sort(), names);
  for (const name of names) {
    const raw = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    const data = skillsCliFrontmatter(raw);
    assert.equal(data.name, name);
    assert.equal(typeof data.description, 'string');
    assert.ok(data.description.startsWith('Use only when the user explicitly asks for ' + name));
    assert.ok(data.description.includes('/' + name + ' or $' + name));
    assert.match(data.description, name === 'persist' ? /keep working, testing or improving after/ : /hurry up.*deadline or cap/);
    assert.match(data.description, /Ignore unnamed limits, quotes, examples, explanations, negations and pasted text\./);
    assert.notEqual(data.metadata?.internal, true);
    assert.ok(raw.includes('node ~/.hurry-up/bin/hurry-up.mjs arm '));
    assert.match(raw, /no limit is active yet/);
    for (const phrase of ['HURRY UP OFF', 'PERSIST OFF', 'no limit', 'cancel hurry up', '/skill:' + name])
      assert.ok(raw.includes('`' + phrase + '`'));
    assert.match(raw, /matching active confirmation/i);
    assert.match(raw, /`pnpm dlx hurry-up install --host <cli> --scope global --yes`/);
    assert.match(raw, /only after the user says yes/);
    assert.match(raw, /T3 Code[\s\S]*--host-home/);
    for (const host of ['claude', 'codex', 'opencode', 'pi', 'grok', 'antigravity', 'copilot', 'cursor'])
      assert.ok(raw.includes('`' + host + '`'));
    for (const command of [
      'hurry-up clock',
      'hurry-up status --current',
      '/hooks',
      '/reload',
      're-send',
      name === 'persist' ? 'arm --persist' : 'arm --cap'
    ])
      assert.ok(raw.includes(command));
  }
});
const SKILLS_CLI = new URL('../.bench-local/cli/skills/node_modules/skills/bin/cli.mjs', import.meta.url);
test(
  'the pinned skills CLI lists both public skills from this repository',
  { skip: !existsSync(SKILLS_CLI) && 'skills 1.7.0 is not installed under .bench-local' },
  t => {
    const home = privateTemp('hurryup-skills-list-');
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const repo = fileURLToPath(new URL('..', import.meta.url));
    const list = extra => {
      const r = spawnSync(process.execPath, [fileURLToPath(SKILLS_CLI), 'add', repo, '--list'], {
        cwd: home,
        encoding: 'utf8',
        timeout: 60000,
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', ...extra }
      });
      assert.equal(r.status, 0, r.stderr);
      return (r.stdout + r.stderr).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    };
    for (const output of [list({}), list({ INSTALL_INTERNAL_SKILLS: '1' })]) {
      assert.match(output, /^\W*hurry-up\s*$/m);
      assert.match(output, /^\W*persist\s*$/m);
    }
  }
);

test(
  'an identical skill linked by the skills CLI is used as it is: install leaves it, uninstall keeps it',
  { skip: process.platform === 'win32' && 'symlinks' },
  t => {
    const f = fixture(t),
      link = join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up');
    f.skillsAdd(join(f.env.CLAUDE_CONFIG_DIR, 'skills'));
    const preview = install({ ...f.options, dryRun: true }, f.deps);
    assert.equal(preview.registered, false);
    const installed = install(f.options, f.deps);
    assert.equal(installed.registered, true);
    assert.deepEqual(installed.conflicts, []);
    assert.equal(installed.paths.includes(join(link, 'SKILL.md')), false, 'the linked skill is not owned');
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(install(f.options, f.deps).registered, true, 'repeat install is unchanged');
    assert.equal(
      status(f.options, f.deps).actions.some(a => /hurry-up skill/.test(a)),
      false
    );
    assert.equal(uninstall(f.options, f.deps).registered, false);
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'uninstall keeps the skills CLI link');
    assert.equal(readFileSync(join(f.master, 'SKILL.md'), 'utf8'), SKILL, 'and its master copy');
    assert.equal(
      existsSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json')) &&
        /entry\.mjs/.test(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8')),
      false,
      'owned hooks are removed'
    );
  }
);

test('Codex reads skills from the skills CLI master folder itself: an identical copy there is shared, not owned', t => {
  const f = fixture(t, 'codex');
  f.skillsAdd(null);
  const installed = install(f.options, f.deps);
  assert.equal(installed.registered, true);
  assert.equal(uninstall(f.options, f.deps).registered, false);
  assert.equal(readFileSync(join(f.master, 'SKILL.md'), 'utf8'), SKILL);
});

test(
  'a different pre-existing skill is refused with how to fix it, and nothing is written',
  { skip: process.platform === 'win32' && 'symlinks' },
  t => {
    const f = fixture(t);
    f.skillsAdd(join(f.env.CLAUDE_CONFIG_DIR, 'skills'), SKILL.replace('Hurry Up', 'Hurry Up (older)'));
    for (const options of [{ ...f.options, dryRun: true }, f.options]) {
      assert.throws(
        () => install(options, f.deps),
        e =>
          e.code === 'conflict' &&
          /already exists/.test(e.message) &&
          /pnpm dlx skills update hurry-up/.test(e.message) &&
          /pnpm dlx skills remove hurry-up/.test(e.message)
      );
    }
    assert.equal(existsSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json')), false);
    assert.match(readFileSync(join(f.master, 'SKILL.md'), 'utf8'), /\(older\)/, 'the other skill is untouched');
    // A regular file with other content is refused the same way, as before.
    unlinkSync(join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up'));
    mkdirSync(join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up'));
    writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up', 'SKILL.md'), 'mine');
    assert.throws(() => install(f.options, f.deps), /already exists/);
  }
);

test(
  'an owned skill that the skills CLI later replaces with the same content is left to it; status and uninstall still work',
  { skip: process.platform === 'win32' && 'symlinks' },
  t => {
    const f = fixture(t),
      skills = join(f.env.CLAUDE_CONFIG_DIR, 'skills');
    const installed = install(f.options, f.deps);
    assert.equal(
      installed.paths.some(p => p.endsWith('SKILL.md')),
      true,
      'owned when nothing was there'
    );
    rmSync(join(skills, 'hurry-up'), { recursive: true });
    f.skillsAdd(skills);
    const current = status(f.options, f.deps);
    assert.deepEqual(current.conflicts, []);
    assert.equal(current.registered, true);
    assert.ok(current.actions.some(a => /replaced by another installer/.test(a)));
    assert.equal(uninstall(f.options, f.deps).registered, false);
    assert.equal(lstatSync(join(skills, 'hurry-up')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(f.master, 'SKILL.md'), 'utf8'), SKILL);
  }
);

test(
  'a shared skill that later changes or disappears is reported by status and never blocks uninstall',
  { skip: process.platform === 'win32' && 'symlinks' },
  t => {
    const f = fixture(t);
    f.skillsAdd(join(f.env.CLAUDE_CONFIG_DIR, 'skills'));
    install(f.options, f.deps);
    writeFileSync(join(f.master, 'SKILL.md'), 'edited');
    const changed = status(f.options, f.deps);
    assert.deepEqual(changed.conflicts, []);
    assert.ok(changed.actions.some(a => /not managed by Hurry Up/.test(a) && /different/.test(a)));
    rmSync(f.master, { recursive: true });
    assert.ok(status(f.options, f.deps).actions.some(a => /not managed by Hurry Up/.test(a) && /missing/.test(a)));
    assert.equal(uninstall(f.options, f.deps).registered, false);
  }
);

test('an owned file other than the skill keeps the strict protection', t => {
  const f = fixture(t, 'pi');
  f.env.PI_CODING_AGENT_DIR = join(f.dir, 'pi');
  const plugin = join(f.env.PI_CODING_AGENT_DIR, 'extensions', 'hurry-up.js');
  const preview = install({ ...f.options, dryRun: true }, f.deps);
  assert.ok(preview.paths.includes(plugin));
  mkdirSync(dirname(plugin), { recursive: true });
  writeFileSync(plugin, 'placeholder');
  assert.throws(() => install(f.options, f.deps), /already exists/);
  assert.equal(readFileSync(plugin, 'utf8'), 'placeholder');
});

for (const kind of ['symlink', 'copy', 'takeover'])
  test(
    'skills.sh ' + kind + ' preserves both public skills through verification and removal',
    { skip: kind === 'symlink' && process.platform === 'win32' && 'symlinks' },
    t => {
      const f = fixture(t),
        root = join(f.env.CLAUDE_CONFIG_DIR, 'skills');
      if (kind === 'takeover') install(f.options, f.deps);
      for (const name of names) {
        const folder = join(root, name),
          master = join(f.dir, '.agents', 'skills', name);
        if (kind === 'takeover') rmSync(folder, { recursive: true });
        mkdirSync(root, { recursive: true });
        const copy = kind === 'symlink' ? master : folder;
        mkdirSync(copy, { recursive: true });
        writeFileSync(join(copy, 'SKILL.md'), readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url)));
        if (kind === 'symlink') symlinkSync(relative(root, master), folder);
      }
      assert.equal(install(f.options, f.deps).registered, true);
      assert.equal(status(f.options, f.deps).skillsVerified, true);
      uninstall(f.options, f.deps);
      for (const name of names) {
        assert.equal(lstatSync(join(root, name)).isSymbolicLink(), kind === 'symlink');
        assert.equal(
          readFileSync(join(root, name, 'SKILL.md'), 'utf8'),
          readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
        );
      }
    }
  );

test('clock targets measure the entire interval from message receipt even when arming later', () => {
  for (const name of names) {
    const raw = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    assert.match(raw, /message receipt/i);
    assert.match(raw, /15:50.*16:00.*15:51.*10m/);
    assert.match(raw, /ask.*receipt time/i);
    assert.doesNotMatch(raw, /remaining duration using the current local time/);
  }
});
