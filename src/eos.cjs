'use strict';

/**
 * gsd-codearts — EoS core module.
 *
 * Declares Huawei Cloud CodeArts Agent CLI's host-integration axes (sourced
 * from support.huaweicloud.com/usermanual-cli/), runs the GSD
 * host-integration handshake against the installed @opengsd/gsd-core, and
 * exposes the declarative adapter that install/uninstall consume.
 *
 * Every axis value traces to a cited CodeArts CLI doc — see README § Axis
 * provenance. CodeArts is an OpenCode fork; its plugin API, event bus and
 * config-root layout follow the OpenCode contract, while its user-facing
 * config root is ~/.codeartsdoer.
 */

const path = require('node:path');

// CodeArts' nine negotiated axes. Values are documentation-sourced:
//   embeddingMode  imperative    — cli_0018.md: JS/TS plugin module exporting a
//                                  function that returns a Hooks object
//   commandSurface slash-file    — cli_0010.md: commands/<name>.md, filename is
//                                  the command name
//   dispatch       documented where cli_0031.md states it; everything else is
//                  the explicit `undocumented` sentinel (fail-closed), never a guess
//   modelMode      passive       — cli_0031.md: agent frontmatter `model` only
//   hookBus        host          — cli_0018.md: host fires lifecycle events into plugins
//   stateIO        filesystem    — .planning/ + local file IO
//   transport      mcp           — cli_0035.md: `codearts mcp` manage MCP servers
//   runtime        bun           — CodeArts CLI ships as a Bun-compiled binary
//   effortSurface  argv          — cli_0034.md: `codearts run --variant`
const CODEARTS_AXES = Object.freeze({
  embeddingMode: 'imperative',
  commandSurface: 'slash-file',
  dispatch: Object.freeze({
    namedDispatch: true,
    // cli_0031.md documents custom subagents (@agent, mode: subagent) but is
    // silent on nesting, background execution and concurrency. `undocumented`
    // is the ADR-1239 sentinel; negotiation fail-closes each sub-field to its
    // safe default (nested:false, maxDepth:0 → flatten, background:false,
    // maxConcurrency:1).
    nested: 'undocumented',
    maxDepth: 'undocumented',
    background: 'undocumented',
    // cli_0031.md: subagent `tools` controls tool permissions; omitted means
    // the full tool set is inherited.
    subagentToolkit: 'full',
    backgroundDispatch: 'undocumented',
    // No worktree/isolation primitive is documented for CodeArts.
    isolation: 'undocumented',
    maxConcurrency: 'undocumented',
  }),
  modelMode: 'passive',
  hookBus: 'host',
  stateIO: 'filesystem',
  transport: 'mcp',
  runtime: 'bun',
  effortSurface: 'argv',
});

let cached;

/** Resolve the installed @opengsd/gsd-core root directory. */
function resolveCoreRoot() {
  return path.dirname(require.resolve('@opengsd/gsd-core/package.json'));
}

/** Load the Host-Integration SDK from gsd-core's compiled lib. */
function loadSdk(coreRoot = resolveCoreRoot()) {
  return require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'host-integration-sdk.cjs'));
}

/** Initialise the EoS: handshake, negotiate, freeze adapters. Cached. */
function initialize() {
  if (cached) return cached;
  const coreRoot = resolveCoreRoot();
  const SDK = loadSdk(coreRoot);
  const request = SDK.buildHandshakeRequest({
    protocolVersion: SDK.PROTOCOL_VERSION,
    axes: CODEARTS_AXES,
  });
  const negotiation = SDK.handleHandshakeRequest(request);
  const profile = SDK.profileOf(negotiation.effective);
  if (profile !== 'programmatic-cli') {
    throw new Error(`gsd-codearts: expected programmatic-cli profile, got ${JSON.stringify(profile)}`);
  }
  if (negotiation.protocolVersion < 1) {
    throw new Error(`gsd-codearts: unsupported protocol version ${JSON.stringify(negotiation.protocolVersion)}`);
  }

  cached = Object.freeze({
    SDK,
    coreRoot,
    cliPath: path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    axes: CODEARTS_AXES,
    request,
    negotiation,
    profile,
    adapter: SDK.createImperativeAdapter({ runtime: 'codearts' }),
  });
  return cached;
}

module.exports = Object.freeze({ CODEARTS_AXES, resolveCoreRoot, loadSdk, initialize });
