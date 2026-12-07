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
 * Commands: install, uninstall, descriptor, doctor. No external deps.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const eos = require('../src/eos.cjs');
const projection = require('../src/projection.cjs');
const plugin = require('../src/plugin.cjs');

const MANIFEST_NAME = '.gsd-codearts-manifest.json';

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

/**
 * Resolve the target config directory.
 * Priority: --root flag > CODEARTS_CONFIG_DIR env > ~/.codeartsdoer.
 * CodeArts' own launcher exports KERNEL_CONFIG_DIR for the same directory; we
 * honour it as a fallback so an install inside a CodeArts-spawned shell lands
 * where CodeArts actually reads.
 */
function resolveRoot(rootFlag) {
  if (rootFlag) return path.resolve(rootFlag.replace(/^~(?=$|\/)/, os.homedir()));
  if (process.env.CODEARTS_CONFIG_DIR) {
    return path.resolve(process.env.CODEARTS_CONFIG_DIR.replace(/^~(?=$|\/)/, os.homedir()));
  }
  if (process.env.KERNEL_CONFIG_DIR && fs.existsSync(process.env.KERNEL_CONFIG_DIR)) {
    return path.resolve(process.env.KERNEL_CONFIG_DIR);
  }
  return path.join(os.homedir(), '.codeartsdoer');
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

// ── Manifest helpers ────────────────────────────────────────────────────────

/** Read manifest { files: [{ path, sha256 }] }, or null if absent/unparseable. */
function readManifest(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8'));
    return { files: Array.isArray(parsed.files) ? parsed.files : [] };
  } catch {
    return null;
  }
}

/** Write manifest atomically. */
function writeManifest(root, entries) {
  atomicWrite(path.join(root, MANIFEST_NAME), JSON.stringify({ files: entries }, null, 2) + '\n');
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

// ── Projection assembly ────────────────────────────────────────────────────

/** Build every artifact an install writes, in a deterministic order. */
function buildAllArtifacts(coreRoot) {
  return [
    ...projection.buildProjectedArtifacts({ coreRoot }),
    ...projection.buildCommandArtifacts({ coreRoot }),
    ...projection.buildHookArtifacts({ coreRoot }),
    // The engine ships with the projection: every skill and workflow resolves
    // gsd_run into <configDir>/gsd-core/bin/gsd-tools.cjs.
    ...projection.buildGsdCoreArtifacts({ coreRoot }),
    // gsd-core/VERSION is installer-written in an official install; the engine
    // reads it first for every version gate.
    projection.buildVersionArtifact({ coreRoot }),
    // Load-time requires outside gsd-core/: command-roster.js needs
    // scripts/fix-slash-commands.cjs or every gsd-tools call crashes.
    ...projection.buildScriptsArtifacts({ coreRoot }),
    projection.buildRuntimeMarkerArtifact(),
    ...plugin.buildPluginArtifacts({ coreRoot }),
  ];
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

// ── Commands ────────────────────────────────────────────────────────────────

/** install — handshake, project, atomic-write, manifest. */
function cmdInstall({ root, force }) {
  console.log(`${C.cyan}gsd-codearts install${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion} (core: ${ctx.coreRoot})`);

  const artifacts = buildAllArtifacts(ctx.coreRoot);
  const prev = readManifest(root);
  const prevHash = prev ? new Map(prev.files.map((f) => [f.path, f.sha256])) : new Map();

  // Phase 1 — validate every artifact before writing any of them. Bailing out
  // mid-loop would leave a partially updated tree whose hashes no longer match
  // the stale manifest, and the next install would misreport gsd-codearts's own
  // writes as user modifications.
  const userModified = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    const oldHash = prevHash.get(target);
    if (oldHash !== undefined && fs.existsSync(target)
        && sha256(fs.readFileSync(target, 'utf8')) !== oldHash) {
      userModified.push(art.relativePath);
    }
  }
  if (userModified.length > 0 && !force) {
    console.error(`${FAIL} ${userModified.length} file(s) modified since the last install — refusing to overwrite:`);
    for (const rel of userModified) console.error(`    ${rel}`);
    console.error(`    Nothing was written. Re-run with --force to clobber.`);
    return 1;
  }

  // Phase 2 — write everything, then the manifest.
  const entries = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    if (userModified.includes(art.relativePath)) {
      console.log(`${WARN} Clobbering user-modified file (--force): ${art.relativePath}`);
    }
    atomicWrite(target, art.content, art.mode);
    entries.push({ path: target, sha256: sha256(art.content) });
  }

  const count = (prefix, flatOnly = false) => countArtifacts(artifacts, prefix, flatOnly);
  const agentCount = count('agents/');
  const skillCount = count('skills/');
  const commandCount = count('commands/');
  const hookCount = count('hooks/', true);
  const hookLibCount = count('hooks/lib/');
  const engineCount = artifacts.filter(
    (a) => a.relativePath.startsWith('gsd-core/') && a.relativePath !== projection.RUNTIME_MARKER_RELATIVE_PATH,
  ).length;
  const pluginCount = count('plugin/');
  const scriptCount = count('scripts/');

  if (agentCount) console.log(`${OK} Projected ${agentCount} agent${agentCount === 1 ? '' : 's'}`);
  if (skillCount) console.log(`${OK} Projected ${skillCount} skill${skillCount === 1 ? '' : 's'}`);
  if (commandCount) console.log(`${OK} Projected ${commandCount} command${commandCount === 1 ? '' : 's'}`);
  if (hookCount) console.log(`${OK} Projected ${hookCount} hook scripts + ${hookLibCount} lib helpers`);
  if (engineCount) console.log(`${OK} Bundled gsd-core engine (${engineCount} files, runtime marker "${projection.RUNTIME_MARKER_VALUE}")`);
  if (scriptCount) console.log(`${OK} Projected ${scriptCount} runtime script${scriptCount === 1 ? '' : 's'} (load-time requires)`);
  if (pluginCount) console.log(`${OK} Installed hook bridge plugin (${projection.PLUGIN_RELATIVE_PATH})`);

  writeManifest(root, entries);
  console.log(`${OK} Manifest written (${entries.length} files)`);
  console.log(`${OK} Done. Restart CodeArts to pick up the new commands, agents and skills.`);
  return 0;
}

/** uninstall — delete every tracked file (missing is fine) then the manifest. */
function cmdUninstall({ root }) {
  console.log(`${C.cyan}gsd-codearts uninstall${C.reset} → ${root}`);
  const manifest = readManifest(root);
  if (!manifest || manifest.files.length === 0) {
    console.log(`${WARN} No manifest found — nothing to uninstall.`);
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
  console.log(`${OK} Removed ${removed} file${removed === 1 ? '' : 's'} + manifest.`);

  const pruned = pruneEmptyDirs(root, manifest.files.map((f) => f.path));
  if (pruned > 0) console.log(`${OK} Pruned ${pruned} empty director${pruned === 1 ? 'y' : 'ies'}.`);
  return 0;
}

/** descriptor — print the EoS descriptor as JSON. */
function cmdDescriptor() {
  const ctx = eos.initialize();
  process.stdout.write(JSON.stringify(descriptorOf(ctx), null, 2) + '\n');
  return 0;
}

/** doctor — verify core, handshake, projection integrity and installed files. */
function cmdDoctor() {
  console.log(`${C.cyan}gsd-codearts doctor${C.reset}`);
  let coreRoot;
  try {
    coreRoot = eos.resolveCoreRoot();
  } catch (err) {
    console.error(`${FAIL} gsd-core not found: ${err.message}`);
    console.error(`    Install @opengsd/gsd-core first.`);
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
    `${OK} Dispatch (negotiated): ${d.namedDispatch ? 'named' : 'unnamed'}, ` +
    `depth ${d.maxDepth}, background ${d.background ? 'on' : 'off'}, ` +
    `isolation ${d.isolation}, concurrency ${d.maxConcurrency}` +
    (flattened ? ' — GSD runs inline (flattened)' : ' — GSD may dispatch background agents'),
  );

  const artifacts = buildAllArtifacts(coreRoot);
  const produced = new Set(artifacts.map((a) => a.relativePath));
  const pluginArtifact = artifacts.find((a) => a.relativePath === projection.PLUGIN_RELATIVE_PATH);
  const dangling = [];
  if (pluginArtifact) {
    for (const hookFile of pluginHookReferences(pluginArtifact.content)) {
      if (!produced.has(`hooks/${hookFile}`)) dangling.push(hookFile);
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`${FAIL} Dangling hook: ${item}`);
    console.error(`    The bridge plugin references scripts the projection did not emit.`);
    return 1;
  }
  console.log(`${OK} Hook bridge references only projected scripts`);

  const engineEntry = path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs');
  if (!fs.existsSync(engineEntry)) {
    console.error(`${FAIL} gsd-core engine missing: ${engineEntry}`);
    return 1;
  }
  console.log(`${OK} Engine: gsd-tools.cjs present, runtime marker "${projection.RUNTIME_MARKER_VALUE}"`);

  // gsd-core/VERSION is read first by readHostVersion()/resolveVersionFrom();
  // without it every version gate degrades to 0.0.0.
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

  // gsd-tools's module graph reaches outside gsd-core/: command-roster.cjs
  // requires scripts/fix-slash-commands.cjs at load time (#1223). A projection
  // that drops it installs a gsd-tools that cannot start.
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

  const count = (prefix, flatOnly = false) => countArtifacts(artifacts, prefix, flatOnly);
  console.log(
    `${OK} Projection: ${count('agents/')} agents, ${count('skills/')} skills, ` +
    `${count('commands/')} commands, ${count('hooks/', true)} hooks ` +
    `(+${count('hooks/lib/')} lib helpers), ${count('scripts/')} scripts, ${count('plugin/')} plugin`,
  );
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
  gsd-codearts doctor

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
    case 'doctor': return cmdDoctor();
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
  resolveRoot,
  sha256,
  atomicWrite,
  readManifest,
  writeManifest,
  pruneEmptyDirs,
  buildAllArtifacts,
  pluginHookReferences,
  main,
};
