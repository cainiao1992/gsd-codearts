'use strict';

/**
 * Unit tests for bin/gsd-codearts.cjs argument handling and manifest helpers.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const cli = require('../bin/gsd-codearts.cjs');

test('parseArgs reads command, --root and --force', () => {
  assert.deepEqual(cli.parseArgs(['install', '--root', '/tmp/x', '--force']), {
    command: 'install',
    root: '/tmp/x',
    force: true,
    error: null,
  });
  assert.deepEqual(cli.parseArgs(['install', '--root=/tmp/y']), {
    command: 'install',
    root: '/tmp/y',
    force: false,
    error: null,
  });
  assert.deepEqual(cli.parseArgs(['doctor']), { command: 'doctor', root: null, force: false, error: null });
});

test('parseArgs rejects --root swallowing a following flag or missing value', () => {
  const swallowed = cli.parseArgs(['install', '--root', '--force']);
  assert.match(swallowed.error, /--root expects a directory/);
  assert.equal(swallowed.root, null);

  const missing = cli.parseArgs(['install', '--root']);
  assert.match(missing.error, /--root expects a directory/);
  assert.equal(missing.root, null);

  // The = form carries its own value and is unaffected.
  assert.equal(cli.parseArgs(['install', '--root=/tmp/z']).error, null);
});

test('resolveRoot honours --root first', () => {
  const previous = process.env.CODEARTS_CONFIG_DIR;
  process.env.CODEARTS_CONFIG_DIR = '/env/dir';
  try {
    assert.equal(cli.resolveRoot('/flag/dir'), path.resolve('/flag/dir'));
  } finally {
    if (previous === undefined) delete process.env.CODEARTS_CONFIG_DIR;
    else process.env.CODEARTS_CONFIG_DIR = previous;
  }
});

test('resolveRoot honours CODEARTS_CONFIG_DIR second', () => {
  const previousRoot = process.env.CODEARTS_CONFIG_DIR;
  const previousKernel = process.env.KERNEL_CONFIG_DIR;
  process.env.CODEARTS_CONFIG_DIR = '/env/dir';
  delete process.env.KERNEL_CONFIG_DIR;
  try {
    assert.equal(cli.resolveRoot(null), path.resolve('/env/dir'));
  } finally {
    if (previousRoot === undefined) delete process.env.CODEARTS_CONFIG_DIR;
    else process.env.CODEARTS_CONFIG_DIR = previousRoot;
    if (previousKernel !== undefined) process.env.KERNEL_CONFIG_DIR = previousKernel;
  }
});

test('resolveRoot defaults to ~/.codeartsdoer', () => {
  const previousRoot = process.env.CODEARTS_CONFIG_DIR;
  const previousKernel = process.env.KERNEL_CONFIG_DIR;
  delete process.env.CODEARTS_CONFIG_DIR;
  delete process.env.KERNEL_CONFIG_DIR;
  try {
    assert.equal(cli.resolveRoot(null), path.join(os.homedir(), '.codeartsdoer'));
  } finally {
    if (previousRoot !== undefined) process.env.CODEARTS_CONFIG_DIR = previousRoot;
    if (previousKernel !== undefined) process.env.KERNEL_CONFIG_DIR = previousKernel;
  }
});

test('sha256 is stable and content-sensitive', () => {
  assert.equal(cli.sha256('a'), cli.sha256('a'));
  assert.notEqual(cli.sha256('a'), cli.sha256('b'));
});

test('pluginHookReferences extracts both hook runner forms', () => {
  const refs = cli.pluginHookReferences('runHook("gsd-read-guard.js"); runShellHook("gsd-session-state.sh");');
  assert.deepEqual(refs, ['gsd-read-guard.js', 'gsd-session-state.sh']);
});

test('pruneEmptyDirs removes nested empties but keeps non-empty dirs', () => {
  const fs = require('node:fs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codearts-'));
  const empty = path.join(root, 'a', 'b');
  const kept = path.join(root, 'keep');
  fs.mkdirSync(empty, { recursive: true });
  fs.mkdirSync(kept, { recursive: true });
  fs.writeFileSync(path.join(kept, 'x'), 'x');
  try {
    const pruned = cli.pruneEmptyDirs(root, [path.join(empty, 'f'), path.join(kept, 'f')]);
    assert.equal(pruned, 2);
    assert.equal(fs.existsSync(path.join(root, 'a')), false);
    assert.equal(fs.existsSync(kept), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
