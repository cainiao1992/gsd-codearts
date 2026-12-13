'use strict';

/**
 * End-to-end install/uninstall round-trip against a throwaway config dir.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-codearts.cjs');

/** A throwaway home so the shared ~/.gsd defaults are never touched. */
function makeHome(prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
  return home;
}

/** Environment that isolates $HOME and GSD_HOME for one test. */
function envFor(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, GSD_HOME: home };
  delete env.CODEARTS_CONFIG_DIR;
  delete env.KERNEL_CONFIG_DIR;
  return env;
}

/** Run the CLI with an isolated home. */
function run(args, home, options = {}) {
  return execFileSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: envFor(home),
    ...options,
  });
}

test('install writes the projection and uninstall removes it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-install-'));
  const home = makeHome('gsd-codearts-home-');
  try {
    run(['install', '--root', root], home);

    assert.ok(fs.existsSync(path.join(root, 'commands/gsd-help.md')));
    assert.ok(fs.existsSync(path.join(root, 'agents/gsd-executor.md')));
    assert.ok(fs.existsSync(path.join(root, 'skills/gsd-plan-phase/SKILL.md')));
    assert.ok(fs.existsSync(path.join(root, 'plugin/gsd-core.js')));
    assert.ok(fs.existsSync(path.join(root, 'hooks/package.json')));
    assert.ok(fs.existsSync(path.join(root, 'gsd-core/bin/gsd-tools.cjs')));
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/.gsd-runtime'), 'utf8').trim(), 'codearts');

    // The engine's own command/agent source corpus travels with the install.
    assert.ok(fs.existsSync(path.join(root, 'gsd-core/commands/gsd/plan-phase.md')));
    assert.ok(fs.existsSync(path.join(root, 'gsd-core/agents/gsd-executor.md')));

    // gsd-core/VERSION is installer-written in an official install; the engine
    // reads it first for every version gate.
    const expectedVersion = require('../node_modules/@opengsd/gsd-core/package.json').version;
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/VERSION'), 'utf8'), expectedVersion);

    // Regression: command-roster.cjs requires scripts/fix-slash-commands.cjs at
    // load time; a projection without it installs a gsd-tools that cannot start
    // (#1223). Prove the real binary runs from the installed tree.
    assert.ok(fs.existsSync(path.join(root, 'scripts/fix-slash-commands.cjs')));
    const identity = execFileSync(
      process.execPath,
      [path.join(root, 'gsd-core/bin/gsd-tools.cjs'), 'runtime-identity', '--raw'],
      { encoding: 'utf8', env: envFor(home) },
    );
    assert.match(identity, /"packageName":"@opengsd\/gsd-core"/);
    assert.match(identity, new RegExp(`"version":"${expectedVersion.replace(/\./g, '\\.')}"`));

    // The hook bridge carries the install-time runner, not a PATH lookup.
    const plugin = fs.readFileSync(path.join(root, 'plugin/gsd-core.js'), 'utf8');
    assert.match(plugin, /process\.env\.GSD_HOOK_RUNTIME = process\.env\.GSD_HOOK_RUNTIME \|\| "/);

    // Every shell block that calls gsd_run carries its own definition.
    const workflow = fs.readFileSync(path.join(root, 'gsd-core/workflows/plan-phase.md'), 'utf8');
    assert.ok(workflow.includes('gsd_run() { node "$GSD_TOOLS" "$@"; }'));

    const manifest = JSON.parse(fs.readFileSync(path.join(root, '.gsd-codearts-manifest.json'), 'utf8'));
    assert.ok(manifest.files.length > 900);
    assert.equal(manifest.mode, 'traditional');
    assert.ok(manifest.defaults?.resolve_model_ids === 'omit');

    // The defaults sidecar is scoped to this package and removed again.
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.gsd/defaults.json'), 'utf8')).resolve_model_ids, 'omit');

    run(['uninstall', '--root', root], home);
    assert.equal(fs.existsSync(path.join(root, '.gsd-codearts-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'commands')), false);
    assert.equal(fs.existsSync(path.join(root, 'skills')), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd/defaults.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install is idempotent and doctor passes against an isolated root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-idem-'));
  const home = makeHome('gsd-codearts-home-');
  try {
    run(['install', '--root', root], home);
    run(['install', '--root', root], home);
    const output = run(['doctor'], home);
    assert.match(output, /Healthy\./);
    assert.match(output, /profile "programmatic-cli"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install refuses user-modified files without writing anything, --force recovers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-guard-'));
  const home = makeHome('gsd-codearts-home-');
  const probe = path.join(root, 'commands/gsd-help.md');
  const untouched = path.join(root, 'agents/gsd-executor.md');
  try {
    run(['install', '--root', root], home);
    const probeBefore = fs.readFileSync(probe, 'utf8');
    const untouchedBefore = fs.readFileSync(untouched, 'utf8');

    // Simulate a user edit against one projected file.
    fs.writeFileSync(probe, probeBefore.replace('description:', 'description: # user edit\n# old:'));

    // Re-install without --force must fail and leave every file untouched.
    let failed = false;
    try {
      run(['install', '--root', root], home, { stdio: 'pipe' });
    } catch (err) {
      failed = true;
      assert.match(String(err.stderr), /modified since the last install/);
      assert.match(String(err.stderr), /Nothing was written/);
    }
    assert.ok(failed, 'install must exit non-zero when a tracked file was modified');
    assert.equal(fs.readFileSync(probe, 'utf8').includes('# user edit'), true);
    assert.equal(fs.readFileSync(untouched, 'utf8'), untouchedBefore);

    // --force clobbers the edit and restores a consistent manifest.
    run(['install', '--root', root, '--force'], home);
    assert.equal(fs.readFileSync(probe, 'utf8'), probeBefore);
    // A follow-up install without --force succeeds again — the manifest now
    // matches what is on disk.
    run(['install', '--root', root], home);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a reinstall removes files the previous version tracked but no longer ships', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-stale-'));
  const home = makeHome('gsd-codearts-home-');
  const stale = path.join(root, 'commands/gsd-removed-command.md');
  try {
    run(['install', '--root', root], home);
    const manifestPath = path.join(root, '.gsd-codearts-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.writeFileSync(stale, 'stale\n');
    const crypto = require('node:crypto');
    manifest.files.push({
      path: stale,
      sha256: crypto.createHash('sha256').update('stale\n').digest('hex'),
    });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    run(['install', '--root', root], home);
    assert.equal(fs.existsSync(stale), false, 'stale tracked file must be removed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('launcher and shell hooks keep the executable bit after install', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-mode-'));
  const home = makeHome('gsd-codearts-home-');
  try {
    run(['install', '--root', root], home);
    const launcher = fs.statSync(path.join(root, 'gsd-core/bin/gsd_run'));
    assert.equal(launcher.mode & 0o111, 0o111, 'gsd_run must be executable');
    const shellHook = fs.statSync(path.join(root, 'hooks/gsd-session-state.sh'));
    assert.equal(shellHook.mode & 0o111, 0o111, 'shell hooks must be executable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install refuses to overwrite a corrupt ~/.gsd/defaults.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-defaults-'));
  const home = makeHome('gsd-codearts-home-');
  const defaults = path.join(home, '.gsd', 'defaults.json');
  const corrupt = '{"workflow":{"keep":true},}\n';
  try {
    fs.writeFileSync(defaults, corrupt);
    let failed = false;
    try {
      run(['install', '--root', root], home);
    } catch (err) {
      failed = true;
      assert.match(String(err.stderr), /is not valid JSON/);
      assert.match(String(err.stderr), /Nothing was written/);
    }
    assert.ok(failed, 'install must exit non-zero on a corrupt defaults file');
    assert.equal(fs.readFileSync(defaults, 'utf8'), corrupt, 'the corrupt file must not be rewritten');
    assert.equal(fs.existsSync(path.join(root, '.gsd-codearts-manifest.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
