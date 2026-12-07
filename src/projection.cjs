'use strict';

/**
 * gsd-codearts — artifact projection module.
 *
 * Reads GSD's source commands (<coreRoot>/commands/gsd/*.md), agents
 * (<coreRoot>/agents/gsd-*.md), skills (<coreRoot>/skills/gsd-*), hooks
 * (<coreRoot>/hooks/) and the bundled engine (<coreRoot>/gsd-core/)
 * from the installed @opengsd/gsd-core, applies Claude → CodeArts
 * conversions, and returns an array of { relativePath, content } artifacts
 * ready to be written under ~/.codeartsdoer/.
 *
 * CodeArts is an OpenCode fork: commands are markdown files whose filename is
 * the command name, agents are markdown files with `description` + `mode`, and
 * lifecycle hooks are JS plugin modules under the config root's plugin/ dir.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * Rewrite a Claude-flavoured markdown/JS body for CodeArts.
 * Order matters: slash forms are replaced before bare forms so compound tokens
 * (e.g. `.claude/foo`) are not left half-rewritten.
 */
function convertClaudeToCodeArtsMarkdown(content) {
  let converted = content;
  // Hyphen-normalise /gsd:<commandName> → /gsd-<commandName>
  converted = converted.replace(/\/gsd:([a-z0-9-]+)/gi, (_, commandName) => `/gsd-${commandName}`);
  // Skill paths first (most specific)
  converted = converted.replace(/\.claude\/skills\//g, '.codeartsdoer/skills/');
  converted = converted.replace(/\.\/\.claude\//g, './.codeartsdoer/');
  converted = converted.replace(/\.claude\//g, '.codeartsdoer/');
  // Bare forms (no trailing slash) — after slash forms. Negative lookahead
  // preserves compound tokens such as `.claude-plugin`.
  converted = converted.replace(/\.\/\.claude(?![\w-])/g, './.codeartsdoer');
  converted = converted.replace(/~\/\.claude(?![\w-])/g, '~/.codeartsdoer');
  converted = converted.replace(/\$HOME\/\.claude(?![\w-])/g, '$HOME/.codeartsdoer');
  // Quoted string literal form (JS hook scripts: path.join(homeDir, '.claude'))
  converted = converted.replace(/'\.claude'/g, "'.codeartsdoer'");
  // Env var names. CodeArts' launcher exports KERNEL_CONFIG_DIR; its plugin
  // spawns hooks with CODEARTS_PLUGIN_ROOT injected.
  converted = converted.replace(/\bCLAUDE_CONFIG_DIR\b/g, 'KERNEL_CONFIG_DIR');
  converted = converted.replace(/\bCLAUDE_PLUGIN_ROOT\b/g, 'CODEARTS_PLUGIN_ROOT');
  // CLAUDE.md → AGENTS.md
  converted = converted.replace(/`\.\/CLAUDE\.md`/g, '`AGENTS.md`');
  converted = converted.replace(/\.\/CLAUDE\.md/g, 'AGENTS.md');
  converted = converted.replace(/`CLAUDE\.md`/g, '`AGENTS.md`');
  converted = converted.replace(/\bCLAUDE\.md\b/g, 'AGENTS.md');
  // Branding
  converted = converted.replace(/\bClaude Code\b/g, 'CodeArts');
  return converted;
}

// ── Frontmatter helpers ─────────────────────────────────────────────────────

/** Split a markdown file into { fmRaw, body }; fmRaw is the YAML between the fences. */
function splitFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return { fmRaw: '', body: content };
  return { fmRaw: match[1], body: match[2] };
}

/** Extract the raw (quote-preserving) value of a top-level `field:` line. */
function extractField(fmRaw, fieldName) {
  const re = new RegExp(`^${fieldName}:[ \\t]*(.*)$`, 'm');
  const match = re.exec(fmRaw);
  return match ? match[1].trim() : '';
}

/**
 * Parse the `tools:` frontmatter field. GSD ships two shapes:
 *   tools: Read, Write, Edit
 *   tools:
 *     - Read
 *     - Write
 * Returns an array of raw tool names (possibly empty).
 */
function parseToolsField(fmRaw) {
  const lines = fmRaw.split(/\r?\n/);
  const start = lines.findIndex((line) => /^tools:\s*$/.test(line) || /^tools:\s+\S/.test(line));
  if (start === -1) return [];
  const inline = lines[start].replace(/^tools:\s*/, '').trim();
  if (inline) return inline.split(',').map((t) => t.trim()).filter(Boolean);
  const tools = [];
  for (let i = start + 1; i < lines.length; i++) {
    const item = /^\s+-\s*(.+)$/.exec(lines[i]);
    if (!item) break;
    tools.push(item[1].trim());
  }
  return tools;
}

// Claude tool names → CodeArts tool names. `null` means the tool has no
// CodeArts equivalent and is simply dropped from the allowlist.
const TOOL_NAME_MAP = Object.freeze({
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  Bash: 'bash',
  Glob: 'glob',
  Grep: 'grep',
  Task: 'task',
  Agent: 'task',
  WebFetch: 'webfetch',
  AskUserQuestion: 'question',
  WebSearch: null,
  Skill: null,
});

// The complete CodeArts tool surface documented in cli_0031.md table 5.
const CODEARTS_TOOLS = Object.freeze(['read', 'write', 'edit', 'bash', 'glob', 'grep', 'task', 'webfetch', 'question']);

/**
 * Build the CodeArts `tools:` object from GSD's allowlist.
 * CodeArts applies the object as per-tool overrides, so every documented tool
 * is emitted explicitly (true when allowed, false otherwise) to preserve the
 * allowlist semantics of the Claude source. Unknown/MCP tools are left out;
 * they keep CodeArts' default (allowed).
 */
function buildToolsObject(rawTools) {
  if (rawTools.length === 0) return null;
  const allowed = new Set();
  for (const raw of rawTools) {
    const mapped = TOOL_NAME_MAP[raw];
    if (mapped) allowed.add(mapped);
  }
  return CODEARTS_TOOLS.map((tool) => [tool, allowed.has(tool)]);
}

// ── Projectors ─────────────────────────────────────────────────────────────

/**
 * Project a single agent: CodeArts agent files carry `description`, `mode`,
 * optional `model`/`tools`/`hidden`. GSD's `name`, `color`, `hooks` are not
 * CodeArts agent keys. The filename is the agent name in CodeArts.
 */
function projectAgent(fileName, content) {
  const { fmRaw, body } = splitFrontmatter(content);
  const description = convertClaudeToCodeArtsMarkdown(extractField(fmRaw, 'description'))
    .replace(/^["']|["']$/g, '');
  const tools = buildToolsObject(parseToolsField(fmRaw));
  const lines = ['---', `description: ${description}`, 'mode: subagent', 'hidden: true'];
  if (tools) {
    lines.push('tools:');
    for (const [tool, allowed] of tools) lines.push(`  ${tool}: ${allowed}`);
  }
  lines.push('---');
  const convertedBody = convertClaudeToCodeArtsMarkdown(body.replace(/^\r?\n+/, ''));
  return { relativePath: `agents/${fileName}`, content: `${lines.join('\n')}\n\n${convertedBody}` };
}

/** Project a single skill: keep name + description, convert the body. */
function projectSkill(name, content) {
  const { fmRaw, body } = splitFrontmatter(content);
  const skillName = extractField(fmRaw, 'name').replace(/^["']|["']$/g, '') || name;
  const description = extractField(fmRaw, 'description').replace(/^["']|["']$/g, '');
  const sanitizedFm = `---\nname: ${skillName}\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToCodeArtsMarkdown(body.replace(/^\r?\n+/, ''));
  return { relativePath: `skills/${name}/SKILL.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/**
 * Project a single command. CodeArts derives the slash name from the file path
 * (`commands/<name>.md` → `/<name>`), so files are emitted flat as
 * `gsd-<stem>.md`. Only `description` survives frontmatter sanitisation;
 * CodeArts command bodies support `$ARGUMENTS`.
 */
function projectCommand(stem, content) {
  const { fmRaw, body } = splitFrontmatter(content);
  const description = convertClaudeToCodeArtsMarkdown(extractField(fmRaw, 'description'))
    .replace(/^["']|["']$/g, '');
  const sanitizedFm = `---\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToCodeArtsMarkdown(body.replace(/^\r?\n+/, ''));
  return { relativePath: `commands/gsd-${stem}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/** Iterate coreRoot's agents and skills, project each, and return artifacts. */
function buildProjectedArtifacts({ coreRoot }) {
  const artifacts = [];
  const agentsDir = path.join(coreRoot, 'agents');
  const skillsDir = path.join(coreRoot, 'skills');

  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir).sort()) {
      if (!entry.startsWith('gsd-') || !entry.endsWith('.md')) continue;
      // Skip `.compact.md` variants: they redeclare the same frontmatter name
      // as the full definition and would collide on the same output path.
      if (entry.endsWith('.compact.md')) continue;
      const content = fs.readFileSync(path.join(agentsDir, entry), 'utf8');
      artifacts.push(projectAgent(entry, content));
    }
  }

  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      if (!entry.startsWith('gsd-')) continue;
      const skillFile = path.join(skillsDir, entry, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      artifacts.push(projectSkill(entry, content));
    }
  }

  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a CodeArts command. */
function buildCommandArtifacts({ coreRoot }) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(projectCommand(entry.slice(0, -'.md'.length), content));
  }
  return artifacts;
}

// ── Hook projection ────────────────────────────────────────────────────────

/**
 * Hooks that are not meaningful inside a CodeArts install. This is a product
 * decision, not a portability one: GSD's npm self-update is meaningless here
 * (users update gsd-codearts through npm), and gsd-agent-isolation-guard has a
 * module-top-level require of tsc build artifacts that a config-dir projection
 * cannot satisfy.
 */
const UNSUPPORTED_HOOKS = Object.freeze([
  'gsd-check-update.js',
  'gsd-check-update-worker.js',
  'gsd-agent-isolation-guard.js',
]);

/**
 * Return every portable hook script under hooks/ as artifacts. Unlike a
 * hooks.json-seeded walk, this ships the opt-in scripts the OpenCode-derived
 * plugin bridge invokes (gsd-session-state.sh, gsd-validate-commit.sh,
 * gsd-phase-boundary.sh, gsd-graphify-update.sh) even though they are not
 * registered in hooks.json. The bridge checks existence before every spawn, so
 * a missing optional script degrades quietly; shipping the full set keeps all
 * documented behaviour available.
 */
function buildHookArtifacts({ coreRoot }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  if (!fs.existsSync(hooksDir)) return [];
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        walk(full);
        continue;
      }
      const rel = path.relative(hooksDir, full).split(path.sep).join('/');
      if (UNSUPPORTED_HOOKS.includes(rel)) continue;
      if (!/\.(?:c?js|mjs|sh)$/.test(entry.name)) continue;
      artifacts.push({
        relativePath: `hooks/${rel}`,
        content: convertClaudeToCodeArtsMarkdown(fs.readFileSync(full, 'utf8')),
        // Shell hooks keep the executable bit so the bridge may exec them
        // directly; JS hooks are spawned via the node binary and stay 0644.
        mode: entry.name.endsWith('.sh') ? 0o755 : undefined,
      });
    }
  };
  walk(hooksDir);
  return artifacts;
}

// ── gsd-core runtime projection ────────────────────────────────────────────

/**
 * Runtime marker consumed by gsd-core's `resolveActiveRuntime()`. The engine
 * reads `<pkgRoot>/gsd-core/.gsd-runtime` relative to its own __dirname.
 * `codearts` is not a runtime in gsd-core's shipped capability registry, so
 * dispatch-isolation fails closed to `none` (sequential waves) instead of
 * misresolving to claude/harness-worktree. Never drop this artifact.
 */
const RUNTIME_MARKER_RELATIVE_PATH = 'gsd-core/.gsd-runtime';
const RUNTIME_MARKER_VALUE = 'codearts';

/** The marker as a single artifact, for install. */
function buildRuntimeMarkerArtifact() {
  return {
    relativePath: RUNTIME_MARKER_RELATIVE_PATH,
    content: `${RUNTIME_MARKER_VALUE}\n`,
  };
}

/** Extensions treated as text when bundling the engine; binaries are skipped. */
const GSD_CORE_TEXT_EXTENSIONS = new Set([
  '.md', '.cjs', '.js', '.json', '.sh', '.txt', '.yaml', '.yml', '.cts',
]);

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts. Every projected skill and
 * workflow resolves gsd_run into <configDir>/gsd-core/bin/gsd-tools.cjs, so
 * the engine has to travel with the projection.
 *
 * All text files get the full Claude → CodeArts conversion: sources contain
 * runtime-read references like `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` that must
 * become `KERNEL_CONFIG_DIR` / `.codeartsdoer` for the installed tree to
 * resolve. The extensionless `gsd_run` launcher goes through the same
 * conversion — its `_gsd_homes` candidates must gain the CodeArts config dir —
 * and keeps its executable bit via `mode` (a shebang launcher written 0644
 * would fail with EACCES the moment anything execs it directly).
 */
function buildGsdCoreArtifacts({ coreRoot }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const isLauncher = entry.name === 'gsd_run';
      if (!isLauncher && !GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      artifacts.push({
        relativePath: path.join('gsd-core', path.relative(gsdCoreDir, full)).split(path.sep).join('/'),
        content: convertClaudeToCodeArtsMarkdown(fs.readFileSync(full, 'utf8')),
        mode: isLauncher ? 0o755 : undefined,
      });
    }
  };
  walk(gsdCoreDir);
  return artifacts;
}

// ── Auxiliary runtime scripts ──────────────────────────────────────────────

/**
 * Scripts outside gsd-core/ that gsd-core's own installer copies next to the
 * config root because runtime code requires them at load time:
 *   - scripts/fix-slash-commands.cjs — required at module top level by
 *     gsd-core/bin/lib/command-roster.cjs; without it every gsd-tools
 *     invocation crashes with MODULE_NOT_FOUND (#1223).
 *   - scripts/gen-capability-registry.cjs + scripts/gen-loop-host-contract.cjs
 *     — required lazily by gsd-core/bin/lib/capability-loader.cjs during
 *     overlay composition (#1920).
 *   - scripts/release-notes/conventional-title.cjs — required at module top
 *     level by gsd-core/bin/lib/undo-commit-selection.cjs (the undo command).
 * The scripts/-relative require closure (lib/cli-exit.cjs,
 * lib/exit-code-registry.cjs) ships with them, mirroring the official
 * installer's guarantee that the engine's module graph is complete.
 */
const RUNTIME_SCRIPT_SEEDS = Object.freeze([
  'fix-slash-commands.cjs',
  'gen-capability-registry.cjs',
  'gen-loop-host-contract.cjs',
  'release-notes/conventional-title.cjs',
]);

/** True when `child` lives strictly under `parent`. */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolve a relative require against `fromFile`, tolerating a missing extension. */
function resolveRelativeRequire(fromFile, request) {
  if (!request.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), request);
  for (const candidate of [base, `${base}.cjs`, `${base}.js`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Return the runtime-required scripts plus their in-scripts require closure. */
function buildScriptsArtifacts({ coreRoot }) {
  const scriptsDir = path.join(coreRoot, 'scripts');
  if (!fs.existsSync(scriptsDir)) return [];
  const seen = new Set();
  const queue = [...RUNTIME_SCRIPT_SEEDS];
  const artifacts = [];
  while (queue.length > 0) {
    const rel = queue.shift();
    const abs = path.join(scriptsDir, rel);
    if (seen.has(rel) || !fs.existsSync(abs)) continue;
    seen.add(rel);
    const source = fs.readFileSync(abs, 'utf8');
    artifacts.push({
      relativePath: `scripts/${rel.split(path.sep).join('/')}`,
      content: convertClaudeToCodeArtsMarkdown(source),
    });
    const requireRe = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let match;
    while ((match = requireRe.exec(source)) !== null) {
      const target = resolveRelativeRequire(abs, match[1]);
      if (target && isInside(target, scriptsDir)) {
        queue.push(path.relative(scriptsDir, target));
      }
    }
  }
  return artifacts;
}

/**
 * gsd-core/VERSION is written by gsd-core's installer, not shipped in the npm
 * package. The engine reads it first in `readHostVersion()` /
 * `resolveVersionFrom()`; without it version falls back to the host's
 * package.json (which for CodeArts is the plugin-dependency file, not a GSD
 * version) and every version gate degrades to 0.0.0. Mirror the installer:
 * write the exact package version, no trailing newline.
 */
function buildVersionArtifact({ coreRoot }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8'));
  return {
    relativePath: 'gsd-core/VERSION',
    content: pkg.version,
  };
}

// ── Plugin bridge projection ───────────────────────────────────────────────

const PLUGIN_RELATIVE_PATH = 'plugin/gsd-core.js';

/**
 * Project gsd-core's OpenCode plugin as the CodeArts hook bridge.
 *
 * CodeArts is an OpenCode fork: the plugin API (`@opencode-ai/plugin`), the
 * hook event names (`tool.execute.before` / `tool.execute.after` /
 * `experimental.session.compacting` / `event`) and the config-root layout are
 * the same. gsd-core's plugin is a thin adapter that spawns the existing hook
 * scripts with Claude-shaped stdin payloads, so reusing it keeps every guard
 * and advisory working without a second implementation.
 *
 * Two CodeArts-specific edits are applied:
 *   1. Inject CODEARTS_PLUGIN_ROOT / KERNEL_CONFIG_DIR into the environment so
 *      spawned hook scripts resolve the install root (the source expects
 *      CLAUDE_PLUGIN_ROOT, which the conversion renamed).
 *   2. Drop the gsd-check-update call — GSD's npm self-update is meaningless
 *      inside CodeArts and would add a network call per session.
 */
function buildPluginArtifact({ coreRoot }) {
  const source = path.join(coreRoot, '.opencode', 'plugins', 'gsd-core.js');
  if (!fs.existsSync(source)) return [];
  let content = convertClaudeToCodeArtsMarkdown(fs.readFileSync(source, 'utf8'));
  const envInject = 'process.env.CODEARTS_PLUGIN_ROOT = REPO_ROOT;';
  content = content.replace(
    'const REPO_ROOT = resolveRepoRoot(__dirname);',
    'const REPO_ROOT = resolveRepoRoot(__dirname);\n\n' +
      '// CodeArts: the plugin runs under a Bun-compiled binary; spawned hook scripts\n' +
      '// inherit these so the install root is discoverable without Claude env vars.\n' +
      'process.env.CODEARTS_PLUGIN_ROOT = REPO_ROOT;\n' +
      'process.env.KERNEL_CONFIG_DIR = process.env.KERNEL_CONFIG_DIR || REPO_ROOT;',
  );
  content = content.replace(
    /\n\s*\/\/ gsd-check-update\.js — spawns its own background worker; no stdin\n\s*runHook\("gsd-check-update\.js", \{[\s\S]*?\}\);/,
    '\n        // gsd-check-update skipped: GSD npm self-update has no meaning inside CodeArts.',
  );
  // Both edits are load-bearing. If a gsd-core upgrade moves either anchor, a
  // silent no-op replace would ship a plugin whose hook scripts cannot resolve
  // the install root and whose check-update call points at a script the
  // projection does not ship — fail the install instead.
  if (!content.includes(envInject)) {
    throw new Error('gsd-codearts: plugin env-injection anchor not found in gsd-core source; update the replace pattern');
  }
  if (/runHook\("gsd-check-update\.js"/.test(content)) {
    throw new Error('gsd-codearts: gsd-check-update call not removed from plugin source; update the replace pattern');
  }
  return [{ relativePath: PLUGIN_RELATIVE_PATH, content }];
}

module.exports = Object.freeze({
  convertClaudeToCodeArtsMarkdown,
  splitFrontmatter,
  extractField,
  parseToolsField,
  buildToolsObject,
  projectAgent,
  projectSkill,
  projectCommand,
  buildProjectedArtifacts,
  buildCommandArtifacts,
  buildHookArtifacts,
  buildGsdCoreArtifacts,
  buildScriptsArtifacts,
  buildVersionArtifact,
  buildRuntimeMarkerArtifact,
  buildPluginArtifact,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  PLUGIN_RELATIVE_PATH,
  UNSUPPORTED_HOOKS,
});
