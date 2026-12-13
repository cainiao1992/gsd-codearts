'use strict';

/**
 * Unit tests for the CodeArts-specific projection features layered on top of
 * the OpenCode-family conversions: per-block gsd_run bootstrap, install-root
 * path prefixes, the engine source corpus, and the hook-bridge runner.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');
const { bootstrapGsdRun } = require('../src/bootstrap.cjs');

const CORE = eos.resolveCoreRoot();

test('bootstrapGsdRun defines gsd_run in every shell block that calls it', () => {
  const input = [
    '```bash',
    'gsd_run query config-get workflow.use_worktrees',
    '```',
    '',
    '```python',
    'gsd_run = 1',
    '```',
  ].join('\n');
  const output = bootstrapGsdRun(input, '$HOME/.codeartsdoer');
  assert.equal(
    output,
    [
      '```bash',
      'GSD_TOOLS="$HOME/.codeartsdoer/gsd-core/bin/gsd-tools.cjs"; gsd_run() { node "$GSD_TOOLS" "$@"; }',
      'gsd_run query config-get workflow.use_worktrees',
      '```',
      '',
      '```python',
      'gsd_run = 1',
      '```',
    ].join('\n'),
  );
});

test('bootstrapGsdRun leaves blocks that already define gsd_run alone', () => {
  const input = ['```bash', 'gsd_run() { echo hi; }', 'gsd_run x', '```'].join('\n');
  assert.equal(bootstrapGsdRun(input, '$HOME/.codeartsdoer'), input);
});

test('bootstrapGsdRun is idempotent', () => {
  const input = ['```bash', 'gsd_run x', '```'].join('\n');
  const once = bootstrapGsdRun(input, '$HOME/.codeartsdoer');
  assert.equal(bootstrapGsdRun(once, '$HOME/.codeartsdoer'), once);
});

test('computePathPrefix uses the $HOME form under the default root', () => {
  const home = '/Users/tester';
  const prefix = p.computePathPrefix({ coreRoot: CORE, root: `${home}/.codeartsdoer`, homedir: () => home });
  assert.equal(prefix, '$HOME/.codeartsdoer/');
});

test('computePathPrefix bakes an absolute prefix for a custom root', () => {
  const prefix = p.computePathPrefix({ coreRoot: CORE, root: '/tmp/ctest', homedir: () => '/Users/tester' });
  assert.equal(prefix, '/tmp/ctest/');
});

test('projectCommand rewrites includes to the actual install root and bootstraps gsd_run', () => {
  const artifact = p.projectCommand('plan-phase', [
    '---',
    'description: Create detailed phase plan',
    '---',
    '',
    '@~/.claude/gsd-core/workflows/plan-phase.md',
    '',
    '```bash',
    'gsd_run query config-get workflow.use_worktrees',
    '```',
  ].join('\n'), { pathPrefix: '/tmp/ctest/' });
  assert.match(artifact.content, /@\/tmp\/ctest\/gsd-core\/workflows\/plan-phase\.md/);
  assert.match(artifact.content, /GSD_TOOLS="\/tmp\/ctest\/gsd-core\/bin\/gsd-tools\.cjs"/);
});

test('yamlScalar quotes descriptions that would break the YAML line', () => {
  assert.equal(p.yamlScalar('Plain description'), 'Plain description');
  assert.equal(p.yamlScalar('Has: a colon'), '"Has: a colon"');
  assert.equal(p.yamlScalar("Has an apostrophe's value"), "Has an apostrophe's value");
});

test('projectAgent collapses a multi-line description into one YAML scalar', () => {
  const artifact = p.projectAgent('gsd-x.md', [
    '---',
    'name: gsd-x',
    'description: >',
    '  First line',
    '  second line',
    'tools: Read, Bash',
    '---',
    '',
    'Body',
  ].join('\n'));
  assert.match(artifact.content, /^---\ndescription: First line second line\nmode: subagent/);
});

test('buildEngineSourceArtifacts ships the command and agent corpus verbatim', () => {
  const artifacts = p.buildEngineSourceArtifacts({ coreRoot: CORE });
  const paths = new Set(artifacts.map((a) => a.relativePath));
  assert.ok(paths.has('gsd-core/commands/gsd/plan-phase.md'));
  assert.ok(paths.has('gsd-core/agents/gsd-executor.md'));
  const source = artifacts.find((a) => a.relativePath === 'gsd-core/agents/gsd-executor.md');
  assert.match(source.content, /name: gsd-executor/);
});

test('pinInstructionFileRuntime pins new-project to the CodeArts runtime', () => {
  const artifact = p.pinInstructionFileRuntime({
    relativePath: p.NEW_PROJECT_WORKFLOW_PATH,
    content: 'ask: project-instruction-file --runtime "$RUNTIME"\n`AGENTS.md` for codex/opencode/kilo/kimi',
  });
  assert.match(artifact.content, /project-instruction-file --runtime codearts/);
  assert.match(artifact.content, /codex\/opencode\/kilo\/kimi\/codearts/);
});

test('buildPluginArtifact wires the install-time hook runner and drops context-monitor calls', () => {
  const [artifact] = p.buildPluginArtifact({
    coreRoot: CORE,
    root: '/tmp/ctest',
    nodePath: '/opt/node/bin/node',
    bashPath: '/bin/bash',
  });
  assert.equal(artifact.relativePath, 'plugin/gsd-core.js');
  assert.match(
    artifact.content,
    /process\.env\.GSD_HOOK_RUNTIME = process\.env\.GSD_HOOK_RUNTIME \|\| "\/opt\/node\/bin\/node"/,
  );
  assert.match(
    artifact.content,
    /process\.env\.GSD_HOOK_SHELL = process\.env\.GSD_HOOK_SHELL \|\| "\/bin\/bash"/,
  );
  assert.doesNotMatch(artifact.content, /runHook\("gsd-context-monitor\.js"/);
  assert.doesNotMatch(artifact.content, /runHook\("gsd-check-update\.js"/);
});

test('buildHooksPackageJsonArtifact keeps hooks in CommonJS mode', () => {
  assert.deepEqual(p.buildHooksPackageJsonArtifact(), {
    relativePath: 'hooks/package.json',
    content: '{"type":"commonjs"}\n',
  });
});

test('shouldReuseArgsNonce is true only for a root under the home directory', () => {
  assert.equal(p.shouldReuseArgsNonce('/Users/tester/.codeartsdoer', () => '/Users/tester'), true);
  assert.equal(p.shouldReuseArgsNonce('/tmp/ctest', () => '/Users/tester'), false);
});

test('the bundled engine registers codearts without rewriting Claude\'s descriptor', () => {
  const artifacts = p.buildGsdCoreArtifacts({ coreRoot: CORE });
  const registry = artifacts.find((a) => a.relativePath === 'gsd-core/bin/lib/capability-registry.cjs');
  assert.match(registry.content, /module\.exports\.runtimes\.codearts = \{/);
  assert.match(registry.content, /localConfigDir: '\.codeartsdoer'/);
  assert.match(registry.content, /"localConfigDir": "\.claude"/);
  const policy = artifacts.find((a) => a.relativePath === 'gsd-core/bin/lib/runtime-name-policy.cjs');
  assert.match(policy.content, /codearts: 'CodeArts'/);
  assert.match(policy.content, /claude: 'Claude Code'/);
  assert.match(policy.content, /return '\.claude\/CLAUDE\.md'/);
});

test('the projected plugin loads as a Hooks object', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const [artifact] = p.buildPluginArtifact({ coreRoot: CORE, root: os.tmpdir() });
  const file = path.join(os.tmpdir(), `gsd-codearts-plugin-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(file, artifact.content);
  try {
    const mod = require(file);
    const factory = mod.server || mod.default || mod;
    const hooks = await factory({ directory: os.tmpdir() });
    assert.equal(typeof hooks['tool.execute.before'], 'function');
    assert.equal(typeof hooks['tool.execute.after'], 'function');
    assert.equal(typeof hooks.event, 'function');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('every projected agent filename fits CodeArts\' 2-20 character limit', () => {
  const artifacts = p.buildProjectedArtifacts({ coreRoot: CORE });
  const agents = artifacts.filter((artifact) => artifact.relativePath.startsWith('agents/'));
  assert.ok(agents.length > 0);
  for (const artifact of agents) {
    const stem = artifact.relativePath.slice('agents/'.length, -'.md'.length);
    assert.ok(stem.length >= 2 && stem.length <= 20, `${stem} is ${stem.length} characters`);
    assert.match(stem, /^[A-Za-z][A-Za-z0-9_-]*$/);
  }
});

test('agent aliases keep every reference consistent', () => {
  assert.equal(
    p.applyAgentAliases('spawn gsd-advisor-researcher and gsd-integration-checker'),
    'spawn gsd-advisor-research and gsd-integration-chk',
  );
  for (const [longName, shortName] of Object.entries(p.AGENT_NAME_ALIASES)) {
    assert.ok(shortName.length <= 20, `${shortName} is ${shortName.length} characters`);
    assert.doesNotMatch(p.applyAgentAliases(longName), new RegExp(`\\b${longName}\\b`));
  }
});

test('CodeArts project instructions resolve to AGENTS.md at the project root', () => {
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('Read ./.claude/CLAUDE.md'),
    'Read AGENTS.md',
  );
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('Read ~/.claude/CLAUDE.md'),
    'Read ~/.codeartsdoer/AGENTS.md',
  );
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('"claude_md_path": "./.claude/CLAUDE.md"'),
    '"claude_md_path": "AGENTS.md"',
  );
});

test('the bundled config defaults point claude_md_path at AGENTS.md, not .codeartsdoer/AGENTS.md', () => {
  const artifacts = p.buildGsdCoreArtifacts({ coreRoot: CORE });
  for (const rel of ['gsd-core/bin/shared/config-defaults.manifest.json', 'gsd-core/templates/config.json']) {
    const artifact = artifacts.find((item) => item.relativePath === rel);
    assert.match(artifact.content, /"claude_md_path": "AGENTS\.md"/);
    assert.doesNotMatch(artifact.content, /\.codeartsdoer\/AGENTS\.md/);
  }
});

test('the new-project workflow keeps Claude\'s own instruction filename', () => {
  const artifact = p.pinInstructionFileRuntime({
    relativePath: p.NEW_PROJECT_WORKFLOW_PATH,
    content: '`AGENTS.md` for codex/opencode/kilo/kimi, `.claude/CLAUDE.md` for claude',
  });
  assert.match(artifact.content, /`AGENTS\.md` for codex\/opencode\/kilo\/kimi\/codearts/);
  assert.match(artifact.content, /`\.claude\/CLAUDE\.md` for claude/);
});

test('quoted and block-scalar descriptions project exactly once', () => {
  const quoted = p.projectCommand('x', [
    '---',
    'description: "Has: a colon"',
    '---',
    'Body',
  ].join('\n'));
  assert.equal(quoted.content.split('\n')[1], 'description: "Has: a colon"');

  const folded = p.projectAgent('gsd-x.md', [
    '---',
    'description: >-',
    '  First line',
    '  second line',
    '---',
    'Body',
  ].join('\n'));
  assert.equal(folded.content.split('\n')[1], 'description: First line second line');
});

test('engine workflows keep project instructions at the project root', () => {
  const artifacts = p.buildGsdCoreArtifacts({ coreRoot: CORE });
  for (const rel of ['gsd-core/workflows/quick.md', 'gsd-core/workflows/plan-phase.md']) {
    const artifact = artifacts.find((item) => item.relativePath === rel);
    assert.doesNotMatch(artifact.content, /\.codeartsdoer\/AGENTS\.md/);
    assert.match(artifact.content, /AGENTS\.md/);
  }
});
