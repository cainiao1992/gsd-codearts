'use strict';

/**
 * gsd-codearts — artifact projection module.
 *
 * Reads GSD's source commands (<coreRoot>/commands/gsd/*.md), agents
 * (<coreRoot>/agents/gsd-*.md), skills (<coreRoot>/skills/gsd-*), hooks
 * (<coreRoot>/hooks/) and the bundled engine (<coreRoot>/gsd-core/) from the
 * installed @opengsd/gsd-core, applies Claude → CodeArts conversions, and
 * returns an array of { relativePath, content } artifacts ready to be written
 * under the CodeArts config root (~/.codeartsdoer by default).
 *
 * CodeArts is an OpenCode fork: commands are markdown files whose filename is
 * the command name, agents are markdown files with `description` + `mode`,
 * skills are `SKILL.md` directories, and lifecycle hooks are JS plugin modules
 * under the config root's plugin/ dir. The hook bridge is gsd-core's own
 * OpenCode plugin, projected with CodeArts' env names and an install-time hook
 * runner so the guards do not depend on a `node` on PATH.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engineLoader = require('./engine.cjs');
const { bootstrapGsdRun } = require('./bootstrap.cjs');

/** Canonical runtime id and config directory name. */
const RUNTIME = 'codearts';
const DIR_NAME = engineLoader.DIR_NAME;

/**
 * CodeArts validates a custom agent's name — the Markdown filename stem — as
 * 2-20 characters, starting with a letter. GSD ships ten agents whose names
 * exceed that; the host silently skips those files. These aliases keep every
 * projected agent file inside the limit while `applyAgentAliases` rewrites
 * every dispatch/reference in the projected text to the short form.
 */
const AGENT_NAME_ALIASES = Object.freeze({
  'gsd-advisor-researcher': 'gsd-advisor-research',
  'gsd-assumptions-analyzer': 'gsd-assumption-anal',
  'gsd-behavior-verifier': 'gsd-behavior-verif',
  'gsd-debug-session-manager': 'gsd-debug-session',
  'gsd-domain-researcher': 'gsd-domain-research',
  'gsd-framework-selector': 'gsd-framework-sel',
  'gsd-integration-checker': 'gsd-integration-chk',
  'gsd-mempalace-curator': 'gsd-mempalace-cur',
  'gsd-project-researcher': 'gsd-project-research',
  'gsd-research-synthesizer': 'gsd-research-synth',
});

/** Escape a literal for a RegExp alternation. */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One alternation, longest first, so a shorter alias never clips a longer name. */
const AGENT_NAME_ALIAS_RE = new RegExp(
  Object.keys(AGENT_NAME_ALIASES).sort((a, b) => b.length - a.length).map(escapeRegex).join('|'),
  'g',
);

/** Rewrite every long GSD agent name in projected text to its CodeArts alias. */
function applyAgentAliases(content) {
  return content.replace(AGENT_NAME_ALIAS_RE, (name) => AGENT_NAME_ALIASES[name]);
}

// ── Text conversion ─────────────────────────────────────────────────────────

/**
 * CodeArts reads the project instruction file at the project root
 * (`<project>/AGENTS.md`), never under `.codeartsdoer/`. The upstream engine
 * path rewrite runs before the Claude → CodeArts conversion and has already
 * turned `./.claude/CLAUDE.md` into `./.codeartsdoer/CLAUDE.md`; this pass puts
 * the file back at the root after the CLAUDE.md → AGENTS.md rename. Personal
 * `~/.codeartsdoer/AGENTS.md` is untouched.
 */
function normalizeProjectInstructionFile(content) {
  let out = content;
  out = out.replace(/\.\/\.codeartsdoer\/AGENTS\.md/g, 'AGENTS.md');
  out = out.replace(
    /(^|[^\w/])\.codeartsdoer\/AGENTS\.md/g,
    (_, lead) => `${lead}AGENTS.md`,
  );
  out = out.replace(/AGENTS\.md or AGENTS\.md if either exists/g, 'AGENTS.md if it exists');
  out = out.replace(/AGENTS\.md or AGENTS\.md/g, 'AGENTS.md');
  return out;
}

/**
 * Rewrite a Claude-flavoured markdown/JS body for CodeArts.
 *
 * `pathPrefix` is what every `~/.claude` / `$HOME/.claude` reference becomes:
 * `$HOME/.codeartsdoer` for the default root, an absolute posix path under a
 * custom `--root`. Bare relative `.claude/` forms use `dirName` so a project
 * reference stays relative.
 *
 * Order matters: slash forms are replaced before bare forms so compound tokens
 * (e.g. `.claude-plugin`) are not left half-rewritten.
 */
function convertClaudeToCodeArtsMarkdown(content, { pathPrefix = '$HOME/.codeartsdoer', dirName = DIR_NAME } = {}) {
  let converted = applyAgentAliases(content);
  const prefix = pathPrefix.replace(/\/$/, '');
  // Keep the reference FORM the source used: an absolute install root replaces
  // both; a $HOME-form root gives a `~`-form and a `$HOME`-form spelling.
  const tildePrefix = prefix.startsWith('$HOME') ? `~${prefix.slice('$HOME'.length)}` : prefix;
  const homePrefix = prefix;
  // Hyphen-normalise /gsd:<commandName> → /gsd-<commandName>
  converted = converted.replace(/\/gsd:([a-z0-9-]+)/gi, (_, commandName) => `/gsd-${commandName}`);
  // Full home forms first — they carry the install root, not just the dir name.
  converted = converted.replace(/~\/\.claude(?![\w-])/g, tildePrefix);
  converted = converted.replace(/\$HOME\/\.claude(?![\w-])/g, homePrefix);
  // CodeArts loads the project instruction file at the PROJECT ROOT
  // (`AGENTS.md`), not under `.codeartsdoer/`; the personal-level AGENTS.md
  // lives at `~/.codeartsdoer/AGENTS.md`. Special-case the file before the
  // generic `.claude/` → `.codeartsdoer/` rewrite, or the root file would be
  // sent to a directory the host never reads.
  converted = converted.replace(
    /(^|[^\w/-])\.\/\.claude\/CLAUDE\.md/g,
    (_, lead) => `${lead}AGENTS.md`,
  );
  converted = converted.replace(
    /(^|[^\w/-])\.claude\/CLAUDE\.md/g,
    (_, lead) => `${lead}AGENTS.md`,
  );
  // Source often says "./CLAUDE.md or ./.claude/CLAUDE.md"; both now name the
  // same root file, so collapse the duplicate pair.
  converted = converted.replace(/AGENTS\.md or AGENTS\.md if either exists/g, 'AGENTS.md if it exists');
  converted = converted.replace(/AGENTS\.md or AGENTS\.md/g, 'AGENTS.md');
  // Relative forms keep their relative shape.
  converted = converted.replace(/\.\/\.claude\//g, `./${dirName}/`);
  converted = converted.replace(/\.claude\/skills\//g, `${dirName}/skills/`);
  converted = converted.replace(/\.claude\//g, `${dirName}/`);
  converted = converted.replace(/\.\/\.claude(?![\w-])/g, `./${dirName}`);
  // Quoted string literal form (JS hook scripts: path.join(homeDir, '.claude'))
  converted = converted.replace(/'\.claude'/g, `'${dirName}'`);
  converted = converted.replace(/"\.claude"/g, `"${dirName}"`);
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
  return normalizeProjectInstructionFile(converted);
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
 * Extract a description, folding YAML block scalars (`description: >` / `|`).
 * GSD's own sources are single-line today, but a third-party agent following
 * the same schema may use the block form; leaving the literal `>` would ship a
 * one-character description.
 */
function extractDescription(fmRaw) {
  const lines = fmRaw.split(/\r?\n/);
  const index = lines.findIndex((line) => /^description:/.test(line));
  if (index === -1) return '';
  const value = lines[index].replace(/^description:\s*/, '').trim();
  if (!/^[>|][+-]?$/.test(value)) return value.replace(/^["']|["']$/g, '');
  const parts = [];
  for (let i = index + 1; i < lines.length; i++) {
    if (!/^\s+/.test(lines[i]) || lines[i].trim() === '') break;
    parts.push(lines[i].trim());
  }
  return parts.join(' ');
}

/** Collapse a possibly multi-line YAML scalar to one line. */
function toSingleLine(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * Render a YAML scalar: bare when it is unambiguous, double-quoted otherwise.
 * Descriptions come from GSD's own frontmatter and may contain a colon or an
 * apostrophe; quoting keeps CodeArts' parser from splitting them.
 */
function yamlScalar(value) {
  const text = toSingleLine(value);
  if (text === '') return "''";
  if (/^[A-Za-z0-9][A-Za-z0-9 .,()/&+'-]*$/.test(text) && !text.includes(': ')) return text;
  return JSON.stringify(text);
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

/** Drop runtime-note blocks written for other hosts (gsd-core's own filter). */
function filterRuntimeNotes(content, ctx) {
  if (!ctx.coreRoot) return content;
  const { conversion } = engineLoader.loadEngine(ctx.coreRoot);
  return conversion.filterRuntimeNotesForTarget(content, RUNTIME);
}

/** The directory that holds `gsd-core/`, as a shell-usable spelling. */
function engineDirOf(pathPrefix) {
  return pathPrefix.replace(/\/$/, '');
}

/**
 * Project a single agent: CodeArts agent files carry `description`, `mode`,
 * optional `model`/`tools`/`hidden`. GSD's `name`, `color`, `hooks` are not
 * CodeArts agent keys. The filename is the agent name in CodeArts.
 */
function projectAgent(fileName, content, ctx = {}) {
  const pathPrefix = ctx.pathPrefix || '$HOME/.codeartsdoer';
  const { fmRaw, body } = splitFrontmatter(content);
  const description = yamlScalar(convertClaudeToCodeArtsMarkdown(extractDescription(fmRaw), { pathPrefix }));
  const tools = buildToolsObject(parseToolsField(fmRaw));
  const lines = ['---', `description: ${description}`, 'mode: subagent', 'hidden: true'];
  if (tools) {
    lines.push('tools:');
    for (const [tool, allowed] of tools) lines.push(`  ${tool}: ${allowed}`);
  }
  lines.push('---');
  let convertedBody = filterRuntimeNotes(body.replace(/^\r?\n+/, ''), ctx);
  convertedBody = convertClaudeToCodeArtsMarkdown(convertedBody, { pathPrefix });
  convertedBody = bootstrapGsdRun(convertedBody, engineDirOf(pathPrefix));
  return { relativePath: `agents/${fileName}`, content: `${lines.join('\n')}\n\n${convertedBody}` };
}

/** Project a single skill: keep name + description, convert the body. */
function projectSkill(name, content, ctx = {}) {
  const pathPrefix = ctx.pathPrefix || '$HOME/.codeartsdoer';
  const { fmRaw, body } = splitFrontmatter(content);
  const skillName = extractField(fmRaw, 'name').replace(/^["']|["']$/g, '') || name;
  const description = yamlScalar(extractDescription(fmRaw).replace(/^["']|["']$/g, ''));
  const sanitizedFm = `---\nname: ${skillName}\ndescription: ${description}\n---`;
  let convertedBody = filterRuntimeNotes(body.replace(/^\r?\n+/, ''), ctx);
  convertedBody = convertClaudeToCodeArtsMarkdown(convertedBody, { pathPrefix });
  convertedBody = bootstrapGsdRun(convertedBody, engineDirOf(pathPrefix));
  return { relativePath: `skills/${name}/SKILL.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/**
 * Project a single command. CodeArts derives the slash name from the file path
 * (`commands/<name>.md` → `/<name>`), so files are emitted flat as
 * `gsd-<stem>.md`. Only `description` survives frontmatter sanitisation;
 * CodeArts command bodies support `$ARGUMENTS`.
 */
function projectCommand(stem, content, ctx = {}) {
  const pathPrefix = ctx.pathPrefix || '$HOME/.codeartsdoer';
  const { fmRaw, body } = splitFrontmatter(content);
  const description = yamlScalar(convertClaudeToCodeArtsMarkdown(extractDescription(fmRaw), { pathPrefix }));
  const sanitizedFm = `---\ndescription: ${description}\n---`;
  let convertedBody = filterRuntimeNotes(body.replace(/^\r?\n+/, ''), ctx);
  convertedBody = convertClaudeToCodeArtsMarkdown(convertedBody, { pathPrefix });
  convertedBody = bootstrapGsdRun(convertedBody, engineDirOf(pathPrefix));
  return { relativePath: `commands/gsd-${stem}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/** Iterate coreRoot's agents and skills, project each, and return artifacts. */
function buildProjectedArtifacts({ coreRoot, pathPrefix = '$HOME/.codeartsdoer' }) {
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
      const stem = entry.slice(0, -'.md'.length);
      const projectedFileName = `${AGENT_NAME_ALIASES[stem] || stem}.md`;
      artifacts.push(projectAgent(projectedFileName, content, { coreRoot, pathPrefix }));
    }
  }

  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      if (!entry.startsWith('gsd-')) continue;
      const skillFile = path.join(skillsDir, entry, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      artifacts.push(projectSkill(entry, content, { coreRoot, pathPrefix }));
    }
  }

  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a CodeArts command. */
function buildCommandArtifacts({ coreRoot, pathPrefix = '$HOME/.codeartsdoer' }) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md') || entry.endsWith('.compact.md')) continue;
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(projectCommand(entry.slice(0, -'.md'.length), content, { coreRoot, pathPrefix }));
  }
  return artifacts;
}

// ── Hook projection ────────────────────────────────────────────────────────

/**
 * Hooks that are not meaningful inside a CodeArts install.
 *
 * Product decisions:
 *   - gsd-check-update*.js: GSD's npm self-update is meaningless here (users
 *     update gsd-codearts through npm) and costs a network call per session.
 *   - gsd-agent-isolation-guard.js: module-top-level require of tsc build
 *     artifacts a config-dir projection cannot satisfy.
 *   - gsd-statusline.js / gsd-update-banner.js: CodeArts has no statusline.
 *   - gsd-context-monitor.js: reads the statusline bridge file CodeArts never
 *     writes; the bridge projection also drops its calls.
 *   - gsd-cursor-*.js / gsd-windsurf-*: host-specific hook scripts.
 */
const UNSUPPORTED_HOOKS = Object.freeze([
  'gsd-check-update.js',
  'gsd-check-update-worker.js',
  'gsd-agent-isolation-guard.js',
  'gsd-context-monitor.js',
  'gsd-statusline.js',
  'gsd-update-banner.js',
  'gsd-cursor-post-tool.js',
  'gsd-cursor-pre-tool.js',
  'gsd-cursor-session-start.js',
  'gsd-cursor-stop.js',
  'gsd-cursor-subagent-start.js',
  'gsd-cursor-subagent-stop.js',
  'gsd-windsurf-pre-command.js',
  'gsd-windsurf-pre-write.js',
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
  const version = JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8')).version;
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
        content: convertClaudeToCodeArtsMarkdown(fs.readFileSync(full, 'utf8'))
          .replace(/\{\{GSD_VERSION\}\}/g, version),
        // Shell hooks keep the executable bit so the bridge may exec them
        // directly; JS hooks are spawned via the node binary and stay 0644.
        mode: entry.name.endsWith('.sh') ? 0o755 : undefined,
      });
    }
  };
  walk(hooksDir);
  return artifacts;
}

/** `hooks/package.json` in CommonJS mode, so .js hook scripts never inherit an ESM root. */
function buildHooksPackageJsonArtifact() {
  return { relativePath: 'hooks/package.json', content: '{"type":"commonjs"}\n' };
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
const RUNTIME_MARKER_VALUE = RUNTIME;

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

/** Extensionless engine files that are text and belong in the bundle. */
const GSD_CORE_BARE_TEXT_FILES = new Set(['bin/gsd_run']);

/**
 * The new-project workflow decides where a new project's conventions go and
 * asks the engine through `project-instruction-file --runtime "$RUNTIME"`.
 * gsd-core's runtime detection has branches for codex/antigravity/opencode/
 * trae only; CodeArts' `~/.codeartsdoer` path falls through to `claude`, which
 * would write `.claude/CLAUDE.md` — a file CodeArts never loads. Pin the query
 * to this runtime (whose unknown-runtime default is `AGENTS.md`).
 */
const NEW_PROJECT_WORKFLOW_PATH = 'gsd-core/workflows/new-project.md';
const DERIVED_RUNTIME_ARG = 'project-instruction-file --runtime "$RUNTIME"';
const CODEARTS_RUNTIME_ARG = `project-instruction-file --runtime ${RUNTIME}`;

/** Resolve the instruction file as this runtime's in the new-project workflow. */
function pinInstructionFileRuntime(artifact) {
  if (artifact.relativePath !== NEW_PROJECT_WORKFLOW_PATH) return artifact;
  let content = artifact.content;
  if (content.includes(DERIVED_RUNTIME_ARG)) content = content.split(DERIVED_RUNTIME_ARG).join(CODEARTS_RUNTIME_ARG);
  content = content.replace(
    /`AGENTS\.md` for codex\/opencode\/kilo\/kimi/g,
    '`AGENTS.md` for codex/opencode/kilo/kimi/codearts',
  );
  // The blanket `.claude` → `.codeartsdoer` conversion also rewrote Claude's
  // own label in the enumeration; put it back, since this workflow describes
  // every runtime, not just this install.
  content = content.replace(/`\.codeartsdoer\/AGENTS\.md` for claude/g, '`.claude/CLAUDE.md` for claude');
  content = content.replace(/`AGENTS\.md` for claude/g, '`.claude/CLAUDE.md` for claude');
  // Teach the workflow's own runtime detector about this install root. The
  // pinned query above already answers correctly, but other uses of $RUNTIME
  // in the same workflow should agree.
  content = content.replace(
    '- Path contains `/.trae/` → `RUNTIME=trae`',
    '- Path contains `/.trae/` → `RUNTIME=trae`\n- Path contains `/.codeartsdoer/` → `RUNTIME=codearts`',
  );
  content = content.replace(
    'elif [ -n "$TRAE_CONFIG_DIR" ]; then RUNTIME="trae"',
    'elif [ -n "$TRAE_CONFIG_DIR" ]; then RUNTIME="trae"\n' +
    'elif [ -n "$CODEARTS_CONFIG_DIR" ] || [ -n "$KERNEL_CONFIG_DIR" ]; then RUNTIME="codearts"',
  );
  return content === artifact.content ? artifact : { ...artifact, content };
}

/**
 * The official installer's transform for one engine markdown file, in order:
 * composeWorkflow (gsd:section markers) → args nonce → spec-tree path rewrite
 * → attribution → non-Claude runtime defaults → CodeArts conversion
 * → gsd_run bootstrap.
 */
function transformEngineMarkdown(content, absolutePath, ctx) {
  const { conversion, fragments, catalog } = engineLoader.loadEngine(ctx.coreRoot);
  let out = content;
  if (catalog.shouldCompose(absolutePath)) {
    out = fragments.composeWorkflow(out, { sourcePath: absolutePath });
  }
  out = conversion.filterRuntimeNotesForTarget(out, RUNTIME);
  out = ctx.engine.argsTerminator.stampInstalledContent(out);
  const rewritePaths = (body) => conversion._rewriteSpecTreeConfigDirForms(body, ctx.pathPrefix, DIR_NAME);
  out = conversion._isRelativePathPrefix(ctx.pathPrefix)
    ? conversion._withShellDefaultsPreserved(out, rewritePaths)
    : rewritePaths(out);
  out = conversion.processAttribution(out, undefined);
  out = conversion._stampNonClaudeRuntimeDefaults(out, RUNTIME);
  out = convertClaudeToCodeArtsMarkdown(out, { pathPrefix: ctx.pathPrefix });
  out = bootstrapGsdRun(out, engineDirOf(ctx.pathPrefix));
  return out;
}

/**
 * gsd-core has no `codearts` runtime descriptor. Registering one in the
 * projected copy keeps every runtime accessor honest — `getDirName`,
 * `getGlobalConfigDir`, `getProjectInstructionFile`, `getRuntimeLabel` and
 * the dispatch-isolation negotiator — instead of throwing UnknownRuntimeError
 * or silently falling back to Claude. The entry is appended at load time, so a
 * gsd-core upgrade that reshapes the registry still degrades to its
 * unknown-runtime path instead of crashing.
 */
const CODEARTS_RUNTIME_REGISTRATION = `
// gsd-codearts: local runtime registration. gsd-core ships no "codearts"
// descriptor; this keeps runtime accessors from treating the host as unknown
// and falling back to Claude's paths.
try {
  if (module.exports && module.exports.runtimes && !module.exports.runtimes.codearts) {
    module.exports.runtimes.codearts = {
      id: 'codearts',
      role: 'runtime',
      version: '1.0.0',
      title: 'CodeArts',
      description: 'Huawei Cloud CodeArts Agent CLI — OpenCode fork; .codeartsdoer config root.',
      tier: 'community',
      requires: [],
      engines: { gsd: '>=1.6.0' },
      runtime: {
        configHome: {
          kind: 'dot-home',
          name: '.codeartsdoer',
          env: ['CODEARTS_CONFIG_DIR', 'KERNEL_CONFIG_DIR'],
        },
        localConfigDir: '.codeartsdoer',
        configFormat: 'settings-json',
        artifactLayout: {
          global: [
            {
              kind: 'commands',
              destSubpath: 'commands',
              prefix: 'gsd-',
              nesting: 'flat',
              recursive: false,
              converter: null,
            },
            {
              kind: 'skills',
              destSubpath: 'skills',
              prefix: 'gsd-',
              nesting: 'flat',
              recursive: true,
              converter: 'convertClaudeCommandToOpencodeSkill',
            },
            {
              kind: 'agents',
              destSubpath: 'agents',
              prefix: 'gsd-',
              nesting: 'flat',
              recursive: false,
              converter: 'convertClaudeToOpencodeFrontmatter',
            },
          ],
          local: [],
        },
        triggerPrecedence: ['skills', 'commands'],
        commandStyle: 'slash-hyphen',
        hooksSurface: 'none',
        extensionEvents: 'opencode',
        sandboxTier: 'none',
        supportTier: 2,
        installSurface: 'settings-json',
        writesSharedSettings: false,
        permissionWriter: null,
        extendedHookEvents: [],
        hostIntegration: {
          embeddingMode: 'imperative',
          commandSurface: 'slash-file',
          dispatch: {
            namedDispatch: true,
            nested: false,
            maxDepth: 0,
            background: false,
            subagentToolkit: 'full',
            backgroundDispatch: false,
            isolation: 'none',
            maxConcurrency: 1,
          },
          modelMode: 'passive',
          hookBus: 'host',
          stateIO: 'filesystem',
          transport: 'mcp',
          runtime: 'bun',
          effortSurface: 'argv',
        },
        hostBehaviors: { projectInstructionFile: 'AGENTS.md', hyphenNameAgentBody: true },
      },
    };
  }
} catch (err) {
  // Registry shape changed; the engine's unknown-runtime fallback still works.
}
`;

/**
 * Patch the two engine modules whose Claude branches the blanket text
 * conversion would otherwise rewrite. The registry injection above makes
 * `codearts` known; these two edits keep `claude` meaning Claude.
 */
function patchEngineRuntime(content, relativePath) {
  if (relativePath === 'bin/lib/model-catalog.cjs') {
    return `${content}\ntry { exports.KNOWN_RUNTIMES.add('codearts'); } catch (err) {}\n`;
  }
  if (relativePath !== 'bin/lib/runtime-name-policy.cjs') return content;
  let out = content;
  out = out.replace("    claude: 'CodeArts',", "    claude: 'Claude Code',");
  out = out.replace(
    "if (canonical === 'claude')\n        return '.codeartsdoer/AGENTS.md';",
    "if (canonical === 'claude')\n        return '.claude/CLAUDE.md';",
  );
  out = out.replace(
    "if (canonical === 'claude')\n        return 'AGENTS.md';",
    "if (canonical === 'claude')\n        return '.claude/CLAUDE.md';",
  );
  out = out.replace("const RUNTIME_LABELS = {\n", "const RUNTIME_LABELS = {\n    codearts: 'CodeArts',\n");
  out = out.replace(
    "const GLOBAL_CONFIG_HOME_FRAGMENTS = {\n",
    "const GLOBAL_CONFIG_HOME_FRAGMENTS = {\n    claude: \"'.claude'\",\n    codearts: \"'.codeartsdoer'\",\n",
  );
  return out;
}

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts. Every projected skill and
 * workflow resolves gsd_run into <configDir>/gsd-core/bin/gsd-tools.cjs, so
 * the engine has to travel with the projection.
 *
 * Markdown gets the full pipeline above. Code and data files get the text
 * conversion only: the engine natively does not know `codearts`, so its own
 * `.claude` fallbacks (getDirName, CLAUDE_CONFIG_DIR, project instruction
 * paths) must point at the CodeArts config dir before the engine is shipped.
 * The extensionless `gsd_run` launcher keeps its executable bit.
 */
function buildGsdCoreArtifacts({ coreRoot, pathPrefix = '$HOME/.codeartsdoer' }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
  const engine = engineLoader.loadEngine(coreRoot);
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(gsdCoreDir, full).split(path.sep).join('/');
      const isLauncher = entry.name === 'gsd_run' && rel === 'bin/gsd_run';
      if (!isLauncher
        && !GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
        && !GSD_CORE_BARE_TEXT_FILES.has(rel)) continue;
      let content = fs.readFileSync(full, 'utf8');
      if (entry.name.endsWith('.md')) {
        content = transformEngineMarkdown(content, full, { coreRoot, pathPrefix, engine });
      } else if (rel === 'bin/lib/capability-registry.cjs') {
        // Never run the blanket `.claude` conversion over the registry: it
        // describes every runtime, and rewriting Claude's own descriptor would
        // make `getDirName('claude')` answer CodeArts' dir. Append our entry only.
        content = `${applyAgentAliases(content)}${CODEARTS_RUNTIME_REGISTRATION}`;
      } else {
        content = convertClaudeToCodeArtsMarkdown(content, { pathPrefix });
        content = patchEngineRuntime(content, rel);
      }
      const artifact = {
        relativePath: path.join('gsd-core', rel).split(path.sep).join('/'),
        content,
        mode: isLauncher ? 0o755 : undefined,
      };
      artifacts.push(pinInstructionFileRuntime(artifact));
    }
  };
  walk(gsdCoreDir);
  return artifacts;
}

/**
 * The command and agent SOURCES, verbatim, under the engine directory.
 *
 * The engine reads its own copies at runtime (command-roster.cjs and init.cjs
 * resolve `gsd-core/commands/gsd/` and `gsd-core/agents/`), and /gsd-surface
 * re-emits an install from them. The official installer ships them unconverted,
 * so nothing here is rewritten or bootstrapped.
 */
function buildEngineSourceArtifacts({ coreRoot }) {
  const artifacts = [];
  for (const [sourceDir, targetDir, fileFilter] of [
    [path.join(coreRoot, 'commands', 'gsd'), 'commands/gsd', (name) => name.endsWith('.md')],
    [path.join(coreRoot, 'agents'), 'agents', (name) => name.startsWith('gsd-') && name.endsWith('.md')],
  ]) {
    if (!fs.existsSync(sourceDir)) continue;
    for (const entry of fs.readdirSync(sourceDir).sort()) {
      if (!fileFilter(entry)) continue;
      let outputEntry = entry;
      if (targetDir === 'agents') {
        const stem = entry.replace(/\.md$/, '');
        const base = stem.replace(/\.compact$/, '');
        const alias = AGENT_NAME_ALIASES[base];
        if (alias) outputEntry = `${alias}${stem.endsWith('.compact') ? '.compact' : ''}.md`;
      }
      artifacts.push({
        relativePath: `gsd-core/${targetDir}/${outputEntry}`,
        content: applyAgentAliases(fs.readFileSync(path.join(sourceDir, entry), 'utf8')),
      });
    }
  }
  return artifacts;
}

// ── Package-root scripts closure ───────────────────────────────────────────

/**
 * Locate the `require(...)` calls in a source file. Each hit records whether the
 * call sits at module top level (no leading whitespace) or inside a block —
 * gsd-core's convention is that dependencies reachable outside hooks/ are
 * wrapped in try/catch, so an indented external require degrades instead of
 * crashing. Commented-out requires are ignored.
 */
function relativeRequires(source) {
  const lines = source.split('\n');
  const calls = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const request = match[1];
    if (!request.startsWith('.')) continue;
    const lineNo = source.slice(0, match.index).split('\n').length;
    const line = lines[lineNo - 1] || '';
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    calls.push({ request, topLevel: !/^\s/.test(line) });
  }
  return calls;
}

/** Resolve a relative require against `fromFile`, tolerating a missing extension. */
function resolveRequire(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.cts`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** True when `child` lives under `parent` (strictly, not equal). */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extract relative require() specifiers from a CommonJS source file, including
 * the `require(path.join(__dirname, '..', ...))` form the engine uses to reach
 * the package root.
 */
function extractRelativeRequires(file) {
  const source = fs.readFileSync(file, 'utf8');
  const refs = relativeRequires(source).map((call) => call.request);
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of stripped.matchAll(/require\(([^;\n]*?__dirname[^;\n]*?)\)/g)) {
    const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((part) => part[1]);
    if (parts.length > 0) refs.push(path.join(...parts));
  }
  return refs;
}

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

/** Ship the package-root scripts/ closure the engine requires at load time. */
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
    for (const ref of extractRelativeRequires(abs)) {
      const target = resolveRequire(abs, ref);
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
 * CodeArts-specific edits:
 *   1. Inject CODEARTS_PLUGIN_ROOT / KERNEL_CONFIG_DIR into the environment so
 *      spawned hook scripts resolve the install root.
 *   2. Inject GSD_HOOK_RUNTIME with the node that ran the install. The plugin
 *      runs inside a Bun-compiled binary, so its `process.execPath` is the
 *      CodeArts binary — the upstream adapter would fall back to `node` from
 *      PATH (absent in a GUI-launched session) and silently disable every
 *      guard.
 *   3. Inject GSD_HOOK_SHELL with the bash the install found (Git Bash on
 *      Windows), for the same reason.
 *   4. Drop gsd-check-update (GSD's npm self-update is meaningless here).
 *   5. Drop gsd-context-monitor calls: they read the statusline bridge file
 *      CodeArts never writes, so each call is a wasted node spawn.
 */
function buildPluginArtifact({ coreRoot, root, nodePath = process.execPath, bashPath = '' }) {
  const source = path.join(coreRoot, '.opencode', 'plugins', 'gsd-core.js');
  if (!fs.existsSync(source)) return [];
  const absoluteRoot = path.resolve(root || path.join(os.homedir(), DIR_NAME)).replace(/\\/g, '/');
  let content = convertClaudeToCodeArtsMarkdown(fs.readFileSync(source, 'utf8'), {
    pathPrefix: absoluteRoot,
  });
  const envInject = 'process.env.CODEARTS_PLUGIN_ROOT = REPO_ROOT;';
  const nodeLiteral = JSON.stringify(nodePath);
  const bashLiteral = JSON.stringify(bashPath || 'bash');
  content = content.replace(
    'const REPO_ROOT = resolveRepoRoot(__dirname);',
    'const REPO_ROOT = resolveRepoRoot(__dirname);\n\n' +
      '// CodeArts: the plugin runs under a Bun-compiled binary; spawned hook scripts\n' +
      '// inherit these so the install root and the install-time runners are known\n' +
      '// without Claude env vars or a `node` on PATH.\n' +
      'process.env.CODEARTS_PLUGIN_ROOT = REPO_ROOT;\n' +
      'process.env.KERNEL_CONFIG_DIR = process.env.KERNEL_CONFIG_DIR || REPO_ROOT;\n' +
      `process.env.GSD_HOOK_RUNTIME = process.env.GSD_HOOK_RUNTIME || ${nodeLiteral};\n` +
      `process.env.GSD_HOOK_SHELL = process.env.GSD_HOOK_SHELL || ${bashLiteral};`,
  );
  content = content.replace(
    /\n\s*\/\/ gsd-check-update\.js — spawns its own background worker; no stdin\n\s*runHook\("gsd-check-update\.js", \{[\s\S]*?\}\);/,
    '\n        // gsd-check-update skipped: GSD npm self-update has no meaning inside CodeArts.',
  );
  // Context-monitor reads /tmp/claude-ctx-*.json written by the Claude
  // statusline. CodeArts has no statusline, so every call is a guaranteed
  // no-op that still pays a Node boot per tool call.
  const contextMonitorBlock = new RegExp(
    '\\n\\s*\\/\\/ gsd-context-monitor\\.js — context usage warnings[\\s\\S]*?' +
    '\\n\\s*if \\(currentSessionId && !contextWarningsDisabled\\(cwd\\)\\) \\{[\\s\\S]*?\\n\\s*\\}\\n',
  );
  content = content.replace(
    contextMonitorBlock,
    '\n      // gsd-context-monitor skipped: CodeArts has no statusline bridge writer.\n',
  );
  content = content.replace(
    /\n\s*const r = runHook\("gsd-context-monitor\.js", payload\);\n\s*handleHookResult\(r, output\);/g,
    '\n      // gsd-context-monitor skipped: CodeArts has no statusline bridge writer.',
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
  if (/runHook\("gsd-context-monitor\.js"/.test(content)) {
    throw new Error(
      'gsd-codearts: gsd-context-monitor calls not removed from plugin source; update the replace pattern',
    );
  }
  return [{ relativePath: PLUGIN_RELATIVE_PATH, content }];
}

// ── Arguments terminator nonce ──────────────────────────────────────────────

/**
 * Arm the per-install typed-text terminator nonce before building artifacts
 * (upstream #5637 hardening: a shipped literal terminator can be forged by the
 * typed text; each install stamps `<TERMINATOR>_<nonce>`).
 *
 * `reuse` is true only for a root under the user's home: a clone/committed
 * tree must never seed a nonce that would be adopted. Reuse keeps a reinstall's
 * bytes identical, so the hash-protected manifest stays quiet.
 */
function withArgsNonce({ coreRoot, root, reuse }, fn) {
  const engine = engineLoader.loadEngine(coreRoot);
  engine.argsTerminator.armArgsNonce(reuse ? root : undefined, reuse === true);
  try {
    return fn();
  } finally {
    engine.argsTerminator.disarmArgsNonce();
  }
}

/** True when `root` is the user's home directory or below it. */
function isUnderHome(root, homedir = os.homedir) {
  const home = typeof homedir === 'function' ? homedir() : homedir;
  const rel = path.relative(path.resolve(home), path.resolve(root));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Should a reinstall reuse the installed args nonce for this root? */
function shouldReuseArgsNonce(root, homedir = os.homedir) {
  return isUnderHome(root, homedir);
}

module.exports = Object.freeze({
  RUNTIME,
  DIR_NAME,
  AGENT_NAME_ALIASES,
  applyAgentAliases,
  normalizeProjectInstructionFile,
  convertClaudeToCodeArtsMarkdown,
  splitFrontmatter,
  extractField,
  extractDescription,
  toSingleLine,
  yamlScalar,
  parseToolsField,
  buildToolsObject,
  projectAgent,
  projectSkill,
  projectCommand,
  buildProjectedArtifacts,
  buildCommandArtifacts,
  buildHookArtifacts,
  buildHooksPackageJsonArtifact,
  buildGsdCoreArtifacts,
  buildEngineSourceArtifacts,
  buildScriptsArtifacts,
  buildVersionArtifact,
  buildRuntimeMarkerArtifact,
  buildPluginArtifact,
  computePathPrefix: engineLoader.computePathPrefix,
  engineDirOf,
  pinInstructionFileRuntime,
  withArgsNonce,
  isUnderHome,
  shouldReuseArgsNonce,
  relativeRequires,
  resolveRequire,
  isInside,
  extractRelativeRequires,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  PLUGIN_RELATIVE_PATH,
  UNSUPPORTED_HOOKS,
  NEW_PROJECT_WORKFLOW_PATH,
});
