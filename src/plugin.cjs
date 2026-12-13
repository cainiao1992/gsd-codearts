'use strict';

/**
 * gsd-codearts — plugin projection module.
 *
 * The CodeArts host integration ships its lifecycle guards as an OpenCode-
 * derived plugin module (`plugin/gsd-core.js`), because CodeArts' plugin loader
 * consumes the same Hooks object shape as OpenCode. The adapter itself is
 * maintained in gsd-core's `.opencode/plugins/gsd-core.js`; this module only
 * exposes the projection entry point so install/doctor share one code path.
 */

const projection = require('./projection.cjs');

/** Build the plugin artifact for install/doctor. */
function buildPluginArtifacts({ coreRoot, root, nodePath, bashPath }) {
  return projection.buildPluginArtifact({ coreRoot, root, nodePath, bashPath });
}

module.exports = Object.freeze({
  buildPluginArtifacts,
  PLUGIN_RELATIVE_PATH: projection.PLUGIN_RELATIVE_PATH,
});
