'use strict';

/**
 * Unit tests for src/projection.cjs — the Claude → CodeArts conversion layer.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const p = require('../src/projection.cjs');

test('convertClaudeToCodeArtsMarkdown rewrites command namespace', () => {
  assert.equal(p.convertClaudeToCodeArtsMarkdown('Run /gsd:plan-phase 3'), 'Run /gsd-plan-phase 3');
  assert.equal(p.convertClaudeToCodeArtsMarkdown('/gsd:execute-phase --auto'), '/gsd-execute-phase --auto');
});

test('convertClaudeToCodeArtsMarkdown rewrites config paths and env vars', () => {
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('See @~/.claude/gsd-core/references/x.md'),
    'See @~/.codeartsdoer/gsd-core/references/x.md',
  );
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('${CLAUDE_CONFIG_DIR:-$HOME/.claude}/gsd-core'),
    '${KERNEL_CONFIG_DIR:-$HOME/.codeartsdoer}/gsd-core',
  );
  assert.equal(
    p.convertClaudeToCodeArtsMarkdown('process.env.CLAUDE_PLUGIN_ROOT'),
    'process.env.CODEARTS_PLUGIN_ROOT',
  );
  assert.equal(p.convertClaudeToCodeArtsMarkdown('.claude/skills/foo'), '.codeartsdoer/skills/foo');
});

test('convertClaudeToCodeArtsMarkdown rewrites CLAUDE.md and branding', () => {
  assert.equal(p.convertClaudeToCodeArtsMarkdown('Read `CLAUDE.md` first'), 'Read `AGENTS.md` first');
  assert.equal(p.convertClaudeToCodeArtsMarkdown('Claude Code runtime'), 'CodeArts runtime');
});

test('convertClaudeToCodeArtsMarkdown does not touch compound tokens', () => {
  assert.equal(p.convertClaudeToCodeArtsMarkdown('.claude-plugin/plugin.json'), '.claude-plugin/plugin.json');
});

test('splitFrontmatter separates YAML frontmatter from body', () => {
  const { fmRaw, body } = p.splitFrontmatter('---\nname: x\ndescription: y\n---\n\nBody\n');
  assert.equal(fmRaw, 'name: x\ndescription: y');
  assert.equal(body, '\nBody\n');
});

test('parseToolsField handles the comma form', () => {
  const tools = p.parseToolsField('name: a\ntools: Read, Write, Edit, Bash\ncolor: red');
  assert.deepEqual(tools, ['Read', 'Write', 'Edit', 'Bash']);
});

test('parseToolsField handles the YAML list form', () => {
  const tools = p.parseToolsField('name: a\ntools:\n  - Read\n  - Write\ncolor: red');
  assert.deepEqual(tools, ['Read', 'Write']);
});

test('parseToolsField returns [] when absent or empty', () => {
  assert.deepEqual(p.parseToolsField('name: a\ndescription: b'), []);
  assert.deepEqual(p.parseToolsField('tools:\ncolor: red'), []);
});

test('buildToolsObject emits every documented CodeArts tool explicitly', () => {
  const tools = p.buildToolsObject(['Read', 'Write', 'Bash', 'Task']);
  assert.deepEqual(tools, [
    ['read', true],
    ['write', true],
    ['edit', false],
    ['bash', true],
    ['glob', false],
    ['grep', false],
    ['task', true],
    ['webfetch', false],
    ['question', false],
  ]);
});

test('buildToolsObject returns null when the source has no allowlist', () => {
  assert.equal(p.buildToolsObject([]), null);
});

test('projectCommand emits a flat gsd-<stem>.md command with sanitized frontmatter', () => {
  const artifact = p.projectCommand('plan-phase', [
    '---',
    'name: gsd:plan-phase',
    'description: Create detailed phase plan',
    'argument-hint: "[phase]"',
    'allowed-tools:',
    '  - Read',
    '---',
    '',
    '<arguments>$ARGUMENTS</arguments>',
    'See @~/.claude/gsd-core/workflows/plan-phase.md',
  ].join('\n'));
  assert.equal(artifact.relativePath, 'commands/gsd-plan-phase.md');
  assert.match(artifact.content, /^---\ndescription: Create detailed phase plan\n---/);
  assert.match(artifact.content, /\$ARGUMENTS/);
  assert.match(artifact.content, /@~\/\.codeartsdoer\/gsd-core\/workflows\/plan-phase\.md/);
  assert.doesNotMatch(artifact.content, /allowed-tools|argument-hint|name: gsd:/);
});

test('projectAgent emits a subagent with a tools object', () => {
  const artifact = p.projectAgent('gsd-executor.md', [
    '---',
    'name: gsd-executor',
    'description: Executes GSD plans',
    'tools: Read, Write, Edit, Bash, Glob, Grep',
    'color: yellow',
    '---',
    '',
    'Body',
  ].join('\n'));
  assert.equal(artifact.relativePath, 'agents/gsd-executor.md');
  assert.match(artifact.content, /^---\ndescription: Executes GSD plans\nmode: subagent\nhidden: true\ntools:/);
  assert.match(artifact.content, /  read: true/);
  assert.match(artifact.content, /  edit: true/);
  assert.match(artifact.content, /  task: false/);
  assert.doesNotMatch(artifact.content, /color: yellow|name: gsd-executor/);
});

test('projectSkill keeps name and description only', () => {
  const artifact = p.projectSkill('gsd-plan-phase', [
    '---',
    'name: gsd-plan-phase',
    'description: "Create detailed phase plan"',
    'argument-hint: "[phase]"',
    '---',
    '',
    'Body @~/.claude/gsd-core/workflows/plan-phase.md',
  ].join('\n'));
  assert.equal(artifact.relativePath, 'skills/gsd-plan-phase/SKILL.md');
  assert.match(artifact.content, /^---\nname: gsd-plan-phase\ndescription: Create detailed phase plan\n---/);
  assert.doesNotMatch(artifact.content, /argument-hint/);
  assert.match(artifact.content, /@~\/\.codeartsdoer\/gsd-core/);
});

test('buildPluginArtifact injects CodeArts env and drops check-update', async () => {
  const path = require('node:path');
  const eos = require('../src/eos.cjs');
  const [artifact] = p.buildPluginArtifact({ coreRoot: eos.resolveCoreRoot() });
  assert.equal(artifact.relativePath, 'plugin/gsd-core.js');
  assert.match(artifact.content, /process\.env\.CODEARTS_PLUGIN_ROOT = REPO_ROOT;/);
  assert.doesNotMatch(artifact.content, /runHook\("gsd-check-update\.js"/);
  assert.doesNotMatch(artifact.content, /CLAUDE_PLUGIN_ROOT/);
  assert.ok(path.isAbsolute(eos.resolveCoreRoot()));
});

test('buildScriptsArtifacts ships the load-time module graph outside gsd-core/', () => {
  const eos = require('../src/eos.cjs');
  const artifacts = p.buildScriptsArtifacts({ coreRoot: eos.resolveCoreRoot() });
  const paths = artifacts.map((a) => a.relativePath).sort();
  assert.deepEqual(paths, [
    'scripts/fix-slash-commands.cjs',
    'scripts/gen-capability-registry.cjs',
    'scripts/gen-loop-host-contract.cjs',
    'scripts/lib/cli-exit.cjs',
    'scripts/lib/exit-code-registry.cjs',
    'scripts/release-notes/conventional-title.cjs',
  ]);
  // command-roster.cjs requires this at module load; without it every
  // gsd-tools invocation dies with MODULE_NOT_FOUND (#1223).
  const fix = artifacts.find((a) => a.relativePath === 'scripts/fix-slash-commands.cjs');
  assert.match(fix.content, /^'use strict';/);
});

test('buildVersionArtifact writes the gsd-core package version without newline', () => {
  const eos = require('../src/eos.cjs');
  const artifact = p.buildVersionArtifact({ coreRoot: eos.resolveCoreRoot() });
  const pkg = require('../node_modules/@opengsd/gsd-core/package.json');
  assert.equal(artifact.relativePath, 'gsd-core/VERSION');
  assert.equal(artifact.content, pkg.version);
  assert.doesNotMatch(artifact.content, /\n$/);
});
