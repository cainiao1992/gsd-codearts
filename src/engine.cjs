'use strict';

/**
 * gsd-codearts — upstream engine module loader.
 *
 * Loads the compiled gsd-core helpers the projection reuses (artifact
 * conversion, hook surface, workflow fragments, command roster, args
 * terminator) from the installed @opengsd/gsd-core. Reading the dependency's
 * source is the whole point of an EoS projection; this module never writes.
 *
 * CodeArts is an OpenCode fork but is not in gsd-core's runtime registry, so
 * the projection reuses the OpenCode-family conversions and layers the
 * CodeArts-specific shapes (`.codeartsdoer`, `commands/`, `tools:`) on top.
 */

const path = require('node:path');

/** Canonical CodeArts config directory name. */
const DIR_NAME = '.codeartsdoer';

const cache = new Map();

/**
 * Load the upstream modules once per coreRoot.
 *
 * `descriptor` is null: gsd-core ships no `codearts` runtime entry. Callers
 * must treat that as the documented fail-closed state, not an install error.
 */
function loadEngine(coreRoot) {
  if (cache.has(coreRoot)) return cache.get(coreRoot);
  const lib = path.join(coreRoot, 'gsd-core', 'bin', 'lib');
  const engine = Object.freeze({
    conversion: require(path.join(lib, 'runtime-artifact-conversion.cjs')),
    hooksSurface: require(path.join(lib, 'runtime-hooks-surface.cjs')),
    fragments: require(path.join(lib, 'workflow-fragments.cjs')),
    catalog: require(path.join(lib, 'mcp-catalog.cjs')),
    roster: require(path.join(lib, 'command-roster.cjs')),
    argsTerminator: require(path.join(lib, 'args-terminator.cjs')),
  });
  cache.set(coreRoot, engine);
  return engine;
}

/**
 * Compute the path prefix every `~/.claude/`-style reference becomes, through
 * gsd-core's own `computePathPrefix` (single owner of the $HOME/absolute
 * spelling). CodeArts always installs into its config root, never a project
 * tree, so `isGlobal` is always true.
 */
function computePathPrefix({ coreRoot, root, platform = process.platform, homedir }) {
  const { conversion } = loadEngine(coreRoot);
  const home = typeof homedir === 'function'
    ? homedir()
    : (homedir || require('node:os').homedir());
  // 1.26.0 promoted computePathPrefix to a public export (ADR-4909) and dropped the old name.
  const compute = conversion.computePathPrefix || conversion._computePathPrefix;
  return compute({
    isGlobal: true,
    isOpencode: false,
    isWindowsHost: platform === 'win32',
    resolvedTarget: path.resolve(root).replace(/\\/g, '/'),
    homeDir: home.replace(/\\/g, '/'),
    localDirName: DIR_NAME,
  });
}

module.exports = Object.freeze({ DIR_NAME, loadEngine, computePathPrefix });
