#!/usr/bin/env node
'use strict';

/**
 * gsd-codearts — EoS CLI entry point.
 *
 * Projects GSD commands, agents, skills, hooks and the bundled engine into
 * CodeArts' config dir (~/.codeartsdoer by default), installs the OpenCode-
 * derived hook-bridge plugin, records every written file in a manifest so
 * uninstall is deterministic, and hash-protects user-modified files.
 *
 * CodeArts is an OpenCode fork, so unlike the settings.json-based EoS adapters
 * there is no host config file to wire: the plugin dir is scanned and loaded by
 * the host itself. The install therefore owns only the projected tree plus the
 * small machine-wide GSD defaults the engine needs.
 *
 * Commands: install, uninstall, descriptor, doctor. No external deps.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const eos = require('../src/eos.cjs');
const engineLoader = require('../src/engine.cjs');
const projection = require('../src/projection.cjs');
const plugin = require('../src/plugin.cjs');

const MANIFEST_NAME = '.gsd-codearts-manifest.json';
const GSD_DIR_NAME = '.gsd';
const DEFAULTS_FILE_NAME = 'defaults.json';
const DEFAULTS_PROVENANCE_FILE_NAME = 'defaults-provenance.json';
/** Deliberately not `codearts`: gsd-core's own installer may sign defaults as its runtime. */
const DEFAULTS_OWNER = 'gsd-codearts';
const CONFIG_INDENT = 2;

/** Build the descriptor object from the EoS context. */
function descriptorOf(ctx) {
  return {
    id: 'gsd-codearts',
    protocolVersion: ctx.negotiation.protocolVersion,
    profile: ctx.profile,
    interfacePoints: ['command', 'dispatch', 'model', 'hooks', 'state', 'artifact'],
    axes: ctx.axes,
  };
}

// ── ANSI helpers ────────────────────────────────────────────────────────────
const C = { green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const OK = `${C.green}✓${C.reset}`;
const WARN = `${C.yellow}⚠${C.reset}`;
const FAIL = `${C.red}✗${C.reset}`;

// ── Argument parsing ────────────────────────────────────────────────────────

/**
 * Parse argv into { command, root, force, error }. Unknown flags ignored.
 * `--root` requires a following non-flag value; `--root --force` is a usage
 * error rather than silently installing into a directory named "--force".
 */
function parseArgs(argv) {
  let command = null;
  let root = null;
  let force = false;
  let error = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' || a === '-r') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) {
        error = `--root expects a directory (got: ${value === undefined ? 'nothing' : value})`;
      } else {
        root = value;
      }
    } else if (a.startsWith('--root=')) {
      root = a.slice('--root='.length);
    } else if (a === '--force') force = true;
    else if (!a.startsWith('-') && command === null) command = a;
  }
  return { command, root, force, error };
}

/** Expand a leading `~` in a user-supplied path. */
function expandTilde(value, homedir = os.homedir) {
  return path.resolve(value.replace(/^~(?=$|\/)/, typeof homedir === 'function' ? homedir() : homedir));
}

/**
 * Resolve the target config directory.
 * Priority: --root flag > CODEARTS_CONFIG_DIR env > existing KERNEL_CONFIG_DIR
 * > ~/.codeartsdoer. CodeArts' own launcher exports KERNEL_CONFIG_DIR for the
 * same directory; honour it as a fallback so an install inside a CodeArts-
 * spawned shell lands where CodeArts actually reads.
 */
function resolveRoot(rootFlag, env = process.env, homedir = os.homedir) {
  if (rootFlag) return expandTilde(rootFlag, homedir);
  if (env.CODEARTS_CONFIG_DIR) return expandTilde(env.CODEARTS_CONFIG_DIR, homedir);
  if (env.KERNEL_CONFIG_DIR && fs.existsSync(env.KERNEL_CONFIG_DIR)) return path.resolve(env.KERNEL_CONFIG_DIR);
  return path.join(typeof homedir === 'function' ? homedir() : homedir, '.codeartsdoer');
}

// ── Crypto + IO helpers ─────────────────────────────────────────────────────

/** SHA-256 hex of a UTF-8 string. */
function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Atomic write: temp sibling + rename (crash-safe on POSIX/NTFS). Makes dirs.
 * `mode` (optional) is applied to the temp file before the rename so the
 * executable bit survives the projection of launcher/shell scripts.
 */
function atomicWrite(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  if (mode !== undefined) fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, filePath);
}

/** Write one artifact, preserving its executable bit when it has one. */
function writeArtifact(target, artifact) {
  atomicWrite(target, artifact.content, artifact.mode);
}

// ── Manifest helpers ────────────────────────────────────────────────────────

/**
 * Read the install manifest, or null when absent. A present-but-unreadable
 * manifest throws: silently treating it as absent would either skip change
 * protection or leave orphaned files behind on uninstall.
 */
function readManifest(root) {
  const file = path.join(root, MANIFEST_NAME);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.files)) throw new Error('missing "files" array');
    return parsed;
  } catch (err) {
    throw new Error(`${file} is not a valid gsd-codearts manifest: ${err.message}`);
  }
}

/** Write the manifest atomically, preserving optional install metadata. */
function writeManifest(root, entries, meta = {}) {
  atomicWrite(path.join(root, MANIFEST_NAME), `${JSON.stringify({ ...meta, files: entries }, null, CONFIG_INDENT)}\n`);
}

/** Remove directories left empty after deleting tracked files. */
function pruneEmptyDirs(root, filePaths) {
  const candidates = new Set();
  const rootPrefix = root + path.sep;
  for (const file of filePaths) {
    let dir = path.dirname(file);
    while (dir !== root && dir.startsWith(rootPrefix)) {
      candidates.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let pruned = 0;
  for (const dir of sorted) {
    try {
      fs.rmdirSync(dir);
      pruned++;
    } catch (err) {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
    }
  }
  return pruned;
}

// ── GSD machine-wide defaults ───────────────────────────────────────────────

/** `$GSD_HOME/.gsd/defaults.json`, else `~/.gsd/defaults.json`. */
function gsdDefaultsPath(homedir = os.homedir, env = process.env) {
  const home = typeof homedir === 'function' ? homedir() : homedir;
  return path.join(env.GSD_HOME || home, GSD_DIR_NAME, DEFAULTS_FILE_NAME);
}

/**
 * A JSON object read from disk. Absent counts as `{}`; unreadable/corrupt is
 * `{}` only in the default (tolerant) mode. Callers that rewrite the file must
 * pass `{ strict: true }` so a parse failure cannot silently discard the
 * user's other keys.
 */
function readJsonObject(file, { strict = false } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    if (strict) throw new Error(`${file}: ${err.message}`);
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (strict) throw new Error(`${file} is not valid JSON: ${err.message}`);
    return {};
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  if (strict) throw new Error(`${file} must contain a JSON object`);
  return {};
}

/**
 * Set the one default a non-Claude runtime cannot run without in GSD's
 * machine-wide defaults: `resolve_model_ids: "omit"`. Without it the engine
 * falls through to Claude's tier aliases and hands CodeArts subagents
 * `opus`/`sonnet`, which the host cannot resolve. An explicit `true` opt-in is
 * the user's and stays.
 *
 * The engine's `runtime` key is deliberately not written: `codearts` is not a
 * gsd-core registry runtime, and its descriptor accessors throw on unknown ids.
 * The install marker plus the projected engine's `.claude` → `.codeartsdoer`
 * rewrites carry the identity instead.
 *
 * A sidecar records what this install set so uninstall can revert it without
 * touching a user's own value.
 */
function writeRuntimeDefaults({ env = process.env, homedir = os.homedir } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const defaults = readJsonObject(defaultsPath, { strict: true });
  const setNow = {};
  if (defaults.resolve_model_ids !== true && defaults.resolve_model_ids !== 'omit') {
    defaults.resolve_model_ids = 'omit';
    setNow.resolve_model_ids = true;
  }
  if (Object.keys(setNow).length === 0) return setNow;

  fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
  atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);

  const provenancePath = path.join(path.dirname(defaultsPath), DEFAULTS_PROVENANCE_FILE_NAME);
  const provenance = readJsonObject(provenancePath);
  provenance.version ??= 1;
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  provenance.keys = keys;
  const entry = keys.resolve_model_ids || { setValue: defaults.resolve_model_ids, runtimes: [] };
  entry.setValue = defaults.resolve_model_ids;
  if (!Array.isArray(entry.runtimes)) entry.runtimes = [];
  if (!entry.runtimes.includes(DEFAULTS_OWNER)) entry.runtimes.push(DEFAULTS_OWNER);
  keys.resolve_model_ids = entry;
  atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  return setNow;
}

/** Undo writeRuntimeDefaults; never removes a value the user changed. */
function revertRuntimeDefaults({ env = process.env, homedir = os.homedir } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const gsdDir = path.dirname(defaultsPath);
  const provenancePath = path.join(gsdDir, DEFAULTS_PROVENANCE_FILE_NAME);
  if (!fs.existsSync(provenancePath)) return [];
  const provenance = readJsonObject(provenancePath);
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  const defaults = fs.existsSync(defaultsPath) ? readJsonObject(defaultsPath, { strict: true }) : null;
  const reverted = [];
  for (const [key, entry] of Object.entries(keys)) {
    if (!entry || !Array.isArray(entry.runtimes)) {
      delete keys[key];
      continue;
    }
    entry.runtimes = entry.runtimes.filter((owner) => owner !== DEFAULTS_OWNER);
    if (entry.runtimes.length > 0) continue;
    if (defaults && defaults[key] === entry.setValue) {
      delete defaults[key];
      reverted.push(key);
    }
    delete keys[key];
  }
  if (reverted.length > 0) {
    if (Object.keys(defaults).length === 0) fs.rmSync(defaultsPath, { force: true });
    else atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);
  }
  if (Object.keys(keys).length === 0) fs.rmSync(provenancePath, { force: true });
  else atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  try {
    fs.rmdirSync(gsdDir);
  } catch {
    // Non-empty: something else owns it.
  }
  return reverted;
}

/** Report the defaults an install just set. */
function reportRuntimeDefaults(setNow) {
  for (const key of Object.keys(setNow)) {
    console.log(`${OK} Set ${key}: ${JSON.stringify(readJsonObject(gsdDefaultsPath())[key])} in ${gsdDefaultsPath()}`);
  }
}

// ── Runner resolution ───────────────────────────────────────────────────────

/** The node that ran this install; hooks must not depend on PATH. */
function resolveNodePath() {
  const base = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, '');
  return base === 'node' || base === 'bun' ? process.execPath : 'node';
}

/** The bash that can run GSD's shell hooks (Git Bash on Windows). */
function resolveBashPath(coreRoot) {
  try {
    const { hooksSurface } = engineLoader.loadEngine(coreRoot);
    const resolved = hooksSurface.resolveBashExecutable({ platform: process.platform, env: process.env });
    return resolved || 'bash';
  } catch {
    return 'bash';
  }
}

// ── Projection assembly ────────────────────────────────────────────────────

/** Build every artifact an install writes, in a deterministic order. */
function buildAllArtifacts(coreRoot, { root = path.join(os.homedir(), '.codeartsdoer') } = {}) {
  const pathPrefix = projection.computePathPrefix({ coreRoot, root });
  const artifacts = [
    ...projection.buildProjectedArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildCommandArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildHookArtifacts({ coreRoot }),
    projection.buildHooksPackageJsonArtifact(),
    // The engine ships with the projection: every skill and workflow resolves
    // gsd_run into <configDir>/gsd-core/bin/gsd-tools.cjs.
    ...projection.buildGsdCoreArtifacts({ coreRoot, pathPrefix }),
    // The engine reads its own source corpus at runtime (/gsd-surface).
    ...projection.buildEngineSourceArtifacts({ coreRoot }),
    // gsd-core/VERSION is installer-written in an official install; the engine
    // reads it first for every version gate.
    projection.buildVersionArtifact({ coreRoot }),
    // Load-time requires outside gsd-core/: command-roster.js needs
    // scripts/fix-slash-commands.cjs or every gsd-tools call crashes.
    ...projection.buildScriptsArtifacts({ coreRoot }),
    projection.buildRuntimeMarkerArtifact(),
    ...plugin.buildPluginArtifacts({
      coreRoot,
      root,
      nodePath: resolveNodePath(),
      bashPath: resolveBashPath(coreRoot),
    }),
  ];
  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

/** Hook scripts the bridge plugin spawns, for projection integrity checks. */
function pluginHookReferences(pluginContent) {
  const refs = new Set();
  const re = /run(?:Shell)?Hook\(\s*["']([^"']+)["']/g;
  let match;
  while ((match = re.exec(pluginContent)) !== null) refs.add(match[1]);
  return [...refs].sort();
}

/** Count artifacts under `prefix`; flatOnly excludes subdirectories. */
function countArtifacts(artifacts, prefix, flatOnly = false) {
  return artifacts.filter((a) => (flatOnly
    ? new RegExp(`^${prefix}[^/]+$`).test(a.relativePath)
    : a.relativePath.startsWith(prefix))).length;
}

/** `N noun(s)` with a regular plural. */
function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

// ── Commands ────────────────────────────────────────────────────────────────

/** install — handshake, project, hash-check, atomic-write, manifest. */
function cmdInstall({ root, force }) {
  console.log(`${C.cyan}gsd-codearts install${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const coreRoot = ctx.coreRoot;
  const reuse = projection.shouldReuseArgsNonce(root);
  const artifacts = projection.withArgsNonce({ coreRoot, root, reuse }, () => buildAllArtifacts(coreRoot, { root }));

  let prev = null;
  try {
    prev = readManifest(root);
  } catch (err) {
    if (!force) {
      console.error(`${FAIL} ${err.message}`);
      console.error('    Change protection needs a readable manifest. Re-run with --force to reinstall anyway.');
      return 1;
    }
    console.log(`${WARN} ${err.message}`);
    console.log(`${WARN} Proceeding without change protection (--force).`);
  }
  const prevHash = prev ? new Map(prev.files.map((f) => [f.path, f.sha256])) : new Map();

  // Pass 1 — detect user edits before touching the tree, so a refusal writes nothing.
  const conflicts = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    const oldHash = prevHash.get(target);
    if (oldHash === undefined || !fs.existsSync(target)) continue;
    if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) conflicts.push(art.relativePath);
  }
  if (conflicts.length > 0 && !force) {
    for (const rel of conflicts) console.error(`${FAIL} modified since the last install: ${rel}`);
    console.error(`    Refusing to overwrite ${plural(conflicts.length, 'file')}. Nothing was written.`);
    console.error('    Re-run with --force to clobber the edits.');
    return 1;
  }
  for (const rel of conflicts) console.log(`${WARN} Clobbering user-modified file (--force): ${rel}`);

  let defaultsSet = {};
  try {
    defaultsSet = writeRuntimeDefaults();
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error('    Fix or remove the corrupt file, then re-run install. Nothing was written.');
    return 1;
  }
  reportRuntimeDefaults(defaultsSet);

  // Pass 2 — write the projection.
  const entries = [];
  const produced = new Set();
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    writeArtifact(target, art);
    entries.push({ path: target, sha256: sha256(art.content) });
    produced.add(target);
  }

  // Pass 3 — drop files a previous version tracked that this one no longer ships.
  let removedStale = 0;
  for (const [target, oldHash] of prevHash) {
    if (produced.has(target) || !fs.existsSync(target)) continue;
    try {
      if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) {
        console.log(`${WARN} Keeping user-modified stale file: ${path.relative(root, target)}`);
        continue;
      }
      fs.unlinkSync(target);
      removedStale++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  const count = (prefix, flatOnly = false) => countArtifacts(artifacts, prefix, flatOnly);
  console.log(
    `${OK} Projected ${plural(count('commands/'), 'command')}, ` +
    `${count('skills/')} skills, ${count('agents/')} agents`,
  );
  console.log(
    `${OK} Bundled ${plural(count('hooks/', true), 'hook script')} + ` +
    `${count('hooks/lib/')} lib helpers, ${count('scripts/')} package scripts`,
  );
  console.log(
    `${OK} Bundled gsd-core engine (${count('gsd-core/')} files, ` +
    `runtime marker "${projection.RUNTIME_MARKER_VALUE}")`,
  );
  console.log(`${OK} Installed hook bridge plugin (${projection.PLUGIN_RELATIVE_PATH})`);

  writeManifest(root, entries, {
    mode: 'traditional',
    version: projection.buildVersionArtifact({ coreRoot }).content,
    defaults: defaultsSet.resolve_model_ids ? { resolve_model_ids: 'omit' } : null,
  });
  const staleNote = removedStale ? `, ${removedStale} stale removed` : '';
  console.log(`${OK} Manifest written (${plural(entries.length, 'file')}${staleNote})`);
  console.log(`${OK} Done. Restart CodeArts to pick up the new commands, agents and skills.`);
  return 0;
}

/** uninstall — delete every tracked file (missing is fine) then the manifest. */
function cmdUninstall({ root }) {
  console.log(`${C.cyan}gsd-codearts uninstall${C.reset} → ${root}`);
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error('    Fix or delete the manifest manually, then re-run uninstall.');
    return 1;
  }
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    console.log(`${WARN} No manifest found — nothing to uninstall.`);
    revertRuntimeDefaults();
    return 0;
  }
  let removed = 0;
  for (const entry of manifest.files) {
    try {
      fs.unlinkSync(entry.path);
      removed++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    fs.unlinkSync(path.join(root, MANIFEST_NAME));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  console.log(`${OK} Removed ${plural(removed, 'file')} + manifest.`);

  const pruned = pruneEmptyDirs(root, manifest.files.map((f) => f.path));
  if (pruned > 0) console.log(`${OK} Pruned ${pruned} empty director${pruned === 1 ? 'y' : 'ies'}.`);

  let reverted = [];
  try {
    reverted = revertRuntimeDefaults();
  } catch (err) {
    console.log(`${WARN} Could not revert defaults: ${err.message}`);
  }
  if (reverted.length > 0) {
    console.log(`${OK} Reverted ${reverted.join(', ')} in ${gsdDefaultsPath()} (set by this install)`);
  }
  return 0;
}

/** descriptor — print the EoS descriptor as JSON. */
function cmdDescriptor() {
  const ctx = eos.initialize();
  process.stdout.write(JSON.stringify(descriptorOf(ctx), null, CONFIG_INDENT) + '\n');
  return 0;
}

/** Lines for an installed traditional tree: missing/modified files, runner health. */
function inspectInstalled(root, coreRoot) {
  const lines = [];
  let failed = false;
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    return { lines: [`${FAIL} ${err.message}`], failed: true };
  }
  if (!manifest) {
    lines.push(`${OK} Not installed in ${root} — package checks only. Run: gsd-codearts install`);
    return { lines, failed: false };
  }
  const modified = [];
  const missing = [];
  for (const entry of manifest.files || []) {
    if (!fs.existsSync(entry.path)) missing.push(path.relative(root, entry.path));
    else if (sha256(fs.readFileSync(entry.path, 'utf8')) !== entry.sha256) {
      modified.push(path.relative(root, entry.path));
    }
  }
  for (const rel of modified) lines.push(`${WARN} modified since the last install: ${rel} (a reinstall needs --force)`);
  for (const rel of missing) {
    lines.push(`${FAIL} Missing since the last install: ${rel}`);
    failed = true;
  }
  const modifiedNote = modified.length ? `, ${modified.length} modified` : '';
  const missingNote = missing.length ? `, ${missing.length} missing` : '';
  lines.push(
    `${OK} Manifest: ${plural((manifest.files || []).length - missing.length, 'file')} intact` +
    `${modifiedNote}${missingNote}`,
  );

  const pluginPath = path.join(root, projection.PLUGIN_RELATIVE_PATH);
  if (!fs.existsSync(pluginPath)) {
    lines.push(`${FAIL} Hook bridge missing: ${projection.PLUGIN_RELATIVE_PATH}`);
    failed = true;
  } else {
    const refs = pluginHookReferences(fs.readFileSync(pluginPath, 'utf8'));
    let dangling = 0;
    for (const file of refs) {
      if (!fs.existsSync(path.join(root, 'hooks', file))) {
        lines.push(`${FAIL} Dangling hook: ${projection.PLUGIN_RELATIVE_PATH} → hooks/${file}`);
        dangling++;
        failed = true;
      }
    }
    if (dangling === 0) lines.push(`${OK} Hook bridge: ${plural(refs.length, 'script')} referenced, all present`);
  }
  const hooksPkg = path.join(root, 'hooks', 'package.json');
  if (!fs.existsSync(hooksPkg)) {
    lines.push(`${FAIL} hooks/package.json missing — CJS hooks may load as ESM`);
    failed = true;
  }

  const agentDir = path.join(root, 'agents');
  if (fs.existsSync(agentDir)) {
    for (const entry of fs.readdirSync(agentDir).sort()) {
      if (!entry.startsWith('gsd-') || !entry.endsWith('.md')) continue;
      const stem = entry.slice(0, -'.md'.length);
      if (stem.length < 2 || stem.length > 20) {
        lines.push(`${FAIL} Agent name exceeds CodeArts' 2-20 character limit: ${entry}`);
        failed = true;
      }
    }
  }

  const resolveModelIds = readJsonObject(gsdDefaultsPath()).resolve_model_ids;
  if (resolveModelIds === 'omit') {
    lines.push(`${OK} Defaults: resolve_model_ids is "omit" in ${gsdDefaultsPath()}`);
  } else if (resolveModelIds === true) {
    lines.push(
      `${WARN} Defaults: resolve_model_ids is true — the user's choice; ` +
      'CodeArts subagents may be pinned to model ids the host cannot resolve',
    );
  } else {
    lines.push(
      `${FAIL} Defaults: resolve_model_ids is not "omit" in ${gsdDefaultsPath()} — ` +
      'the engine may hand CodeArts Claude aliases. Re-run install.',
    );
    failed = true;
  }

  const engine = path.join(root, 'gsd-core', 'bin', 'gsd-tools.cjs');
  if (!fs.existsSync(engine)) {
    lines.push(`${FAIL} Engine missing: gsd-core/bin/gsd-tools.cjs`);
    failed = true;
  } else {
    try {
      const { execFileSync } = require('node:child_process');
      const identity = execFileSync(process.execPath, [engine, 'runtime-identity', '--raw'], {
        encoding: 'utf8',
        env: { ...process.env, GSD_RUNTIME: projection.RUNTIME },
        cwd: root,
        timeout: 15000,
      });
      const parsed = JSON.parse(identity);
      lines.push(`${OK} Engine: gsd-tools.cjs runs (${parsed.packageName || 'gsd-core'} ${parsed.version || '?'})`);
    } catch (err) {
      lines.push(`${FAIL} Engine: gsd-tools.cjs cannot run: ${err.message.split('\n')[0]}`);
      failed = true;
    }
  }
  return { lines, failed };
}

/** doctor — handshake, declared dispatch, projection integrity and installed state. */
function cmdDoctor({ root, checkInstalled = false }) {
  console.log(`${C.cyan}gsd-codearts doctor${C.reset} → ${root}`);
  let coreRoot;
  try {
    coreRoot = eos.resolveCoreRoot();
  } catch (err) {
    console.error(`${FAIL} gsd-core not found: ${err.message}`);
    console.error('    Install @opengsd/gsd-core first.');
    return 1;
  }
  console.log(`${OK} gsd-core present: ${coreRoot}`);

  let ctx;
  try {
    ctx = eos.initialize();
  } catch (err) {
    console.error(`${FAIL} Handshake failed: ${err.message}`);
    return 1;
  }
  const proto = ctx.negotiation.protocolVersion;
  if (proto < 1) {
    console.error(`${FAIL} Protocol version ${proto} < 1 — upgrade gsd-core.`);
    return 1;
  }
  console.log(`${OK} Protocol v${proto}, profile "${ctx.profile}"`);

  const d = ctx.negotiation.effective.dispatch || {};
  const flattened = typeof ctx.SDK.shouldFlattenDispatch === 'function'
    ? ctx.SDK.shouldFlattenDispatch(d)
    : true;
  console.log(
    `${OK} Dispatch (declared): ${d.namedDispatch ? 'named' : 'unnamed'}, ` +
    `depth ${d.maxDepth}, background ${d.background ? 'on' : 'off'}, ` +
    `isolation ${d.isolation}, concurrency ${d.maxConcurrency}` +
    (flattened ? ' — GSD runs inline (flattened)' : ' — GSD may dispatch background agents'),
  );
  console.log(
    `${OK} Dispatch (applied by the engine): the projected runtime entry declares ` +
    'isolation none and concurrency 1 — waves run inline',
  );

  const artifacts = projection.withArgsNonce(
    { coreRoot, root, reuse: false },
    () => buildAllArtifacts(coreRoot, { root }),
  );
  const produced = new Set(artifacts.map((a) => a.relativePath));
  const pluginArtifact = artifacts.find((a) => a.relativePath === projection.PLUGIN_RELATIVE_PATH);
  if (!pluginArtifact) {
    console.error(`${FAIL} Hook bridge missing from the projection: ${projection.PLUGIN_RELATIVE_PATH}`);
    return 1;
  }
  const dangling = [];
  if (pluginArtifact) {
    for (const hookFile of pluginHookReferences(pluginArtifact.content)) {
      if (!produced.has(`hooks/${hookFile}`)) dangling.push(hookFile);
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`${FAIL} Dangling hook: ${item}`);
    console.error(
      '    The bridge plugin references scripts the projection did not emit. This is a bug in src/projection.cjs.',
    );
    return 1;
  }
  console.log(`${OK} Hook bridge references only projected scripts`);

  const engineEntry = path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs');
  if (!fs.existsSync(engineEntry)) {
    console.error(`${FAIL} gsd-core engine missing: ${engineEntry}`);
    return 1;
  }
  console.log(`${OK} Engine: gsd-tools.cjs present, runtime marker "${projection.RUNTIME_MARKER_VALUE}"`);

  const versionEntry = path.join(coreRoot, 'gsd-core', 'VERSION');
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8')).version;
  const versionArtifact = artifacts.find((a) => a.relativePath === 'gsd-core/VERSION');
  if (!versionArtifact || versionArtifact.content !== expectedVersion) {
    console.error(`${FAIL} Projection VERSION mismatch (expected ${expectedVersion})`);
    return 1;
  }
  if (fs.existsSync(versionEntry) && fs.readFileSync(versionEntry, 'utf8').trim() !== expectedVersion) {
    console.error(`${FAIL} Installed VERSION does not match gsd-core ${expectedVersion}: ${versionEntry}`);
    return 1;
  }
  console.log(`${OK} Version: gsd-core ${expectedVersion}`);

  const scriptEntry = path.join(coreRoot, 'scripts', 'fix-slash-commands.cjs');
  if (!fs.existsSync(scriptEntry)) {
    console.error(`${FAIL} Load-time script missing from gsd-core package: ${scriptEntry}`);
    return 1;
  }
  if (!produced.has('scripts/fix-slash-commands.cjs')) {
    console.error(`${FAIL} Projection omits scripts/fix-slash-commands.cjs — gsd-tools would crash`);
    return 1;
  }
  console.log(`${OK} Runtime scripts: load-time module graph complete`);

  const longAgents = artifacts
    .filter((artifact) => artifact.relativePath.startsWith('agents/'))
    .map((artifact) => artifact.relativePath.slice('agents/'.length, -'.md'.length))
    .filter((stem) => stem.length < 2 || stem.length > 20);
  if (longAgents.length > 0) {
    for (const stem of longAgents) {
      console.error(`${FAIL} Agent name exceeds CodeArts' 2-20 character limit: ${stem}`);
    }
    return 1;
  }

  const count = (prefix, flatOnly = false) => countArtifacts(artifacts, prefix, flatOnly);
  console.log(
    `${OK} Projection: ${count('agents/')} agents, ${count('skills/')} skills, ` +
    `${count('commands/')} commands, ${count('hooks/', true)} hooks ` +
    `(+${count('hooks/lib/')} lib helpers), ${count('scripts/')} scripts, ${count('plugin/')} plugin`,
  );

  if (checkInstalled) {
    const state = inspectInstalled(root, coreRoot);
    for (const line of state.lines) console.log(line);
    if (state.failed) {
      console.log(`${FAIL} Unhealthy.`);
      return 1;
    }
  }
  console.log(`${OK} Healthy.`);
  return 0;
}

// ── Usage + dispatch ────────────────────────────────────────────────────────

function printUsage() {
  console.log(`gsd-codearts — GSD integration for Huawei Cloud CodeArts Agent CLI.

Usage:
  gsd-codearts install [--root <dir>] [--force]
  gsd-codearts uninstall [--root <dir>]
  gsd-codearts descriptor
  gsd-codearts doctor [--root <dir>]

Options:
  --root <dir>     CodeArts config dir (default: ~/.codeartsdoer).
  --force          Overwrite files modified since the last install.

Environment:
  CODEARTS_CONFIG_DIR   Overrides the config dir.
  KERNEL_CONFIG_DIR     Honoured as a fallback (CodeArts launcher sets it).`);
}

/** Entry point: parse argv, dispatch, exit with the command's code. */
function main() {
  const { command, root, force, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.error(`${FAIL} ${error}`);
    printUsage();
    return 2;
  }
  switch (command) {
    case 'install': return cmdInstall({ root: resolveRoot(root), force });
    case 'uninstall': return cmdUninstall({ root: resolveRoot(root) });
    case 'descriptor': return cmdDescriptor();
    case 'doctor': {
      const resolved = resolveRoot(root);
      const checkInstalled = root !== null || fs.existsSync(path.join(resolved, MANIFEST_NAME));
      return cmdDoctor({ root: resolved, checkInstalled });
    }
    default:
      printUsage();
      return command === null ? 0 : 2;
  }
}

if (require.main === module) {
  const code = main();
  process.exit(typeof code === 'number' ? code : 0);
}

module.exports = {
  parseArgs,
  expandTilde,
  resolveRoot,
  sha256,
  atomicWrite,
  writeArtifact,
  readManifest,
  writeManifest,
  pruneEmptyDirs,
  gsdDefaultsPath,
  readJsonObject,
  writeRuntimeDefaults,
  revertRuntimeDefaults,
  resolveNodePath,
  resolveBashPath,
  buildAllArtifacts,
  pluginHookReferences,
  inspectInstalled,
  main,
};
