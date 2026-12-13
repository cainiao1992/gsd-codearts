# AGENTS.md — gsd-codearts

Guidance for any AI coding agent working in this repo. Read this before editing.

## What this is

`gsd-codearts` is a GSD **Embeddable Orchestration System (EoS)** package. It is *not* an application — it is a thin CLI that projects GSD's source commands + agents + skills + hooks (from the `@opengsd/gsd-core` npm dependency) into a CodeArts config directory (`~/.codeartsdoer`, or `CODEARTS_CONFIG_DIR`), which is shared by CodeArts CLI and the CodeArts IDE/desktop clients. Claude → CodeArts conversions are applied along the way.

CodeArts is an OpenCode fork: its plugin API (`@opencode-ai/plugin`), hook event names and config-root layout follow the OpenCode contract, while its user-facing config root is `~/.codeartsdoer`.

Six source files, all CommonJS (`.cjs`), zero runtime dependencies, Node 24+ (the version `@opengsd/gsd-core` requires).

## Layout

```
bin/gsd-codearts.cjs   — CLI entry point: install / uninstall / descriptor / doctor; owns manifests and ~/.gsd defaults
src/eos.cjs            — host-integration handshake; declares CodeArts' 9 axes, loads gsd-core SDK
src/engine.cjs         — loads the compiled gsd-core helpers the projection reuses; computes the install path prefix
src/bootstrap.cjs      — pure `gsd_run` bootstrap for CodeArts' per-call shells
src/projection.cjs     — reads gsd-core commands/agents/skills/hooks/engine, applies conversions, emits { relativePath, content } artifacts
src/plugin.cjs         — exposes the OpenCode-derived hook-bridge plugin projection
README.md              — user docs + authoritative § Axis provenance (cites support.huaweicloud.com/usermanual-cli/)
node_modules/@opengsd/gsd-core/ — source read by projection (commands/, agents/, skills/, hooks/, gsd-core/); never edit, it's a dependency
```

## Commands

```bash
npm run lint      # node --check on all 6 source files — run before every commit
npm test          # node --test (projection, features, install and CLI suites)
npm run prepack   # lint + test
./bin/gsd-codearts.cjs doctor                       # verify gsd-core + protocol ≥ 1 + no dangling hook
./bin/gsd-codearts.cjs install --root /tmp/ctest    # traditional install into a throwaway dir
```

No build step. Always `npm run lint` after touching a `.cjs` file.

## Architecture boundaries (do not cross)

- **`bin/` is the only layer that touches the filesystem and the user.** It writes files, prints, parses argv, owns the manifest. `src/` must stay pure and side-effect-free so it stays unit-testable.
- **`src/eos.cjs`** owns the handshake and the 9 `CODEARTS_AXES`. Axis values are negotiated against `@opengsd/gsd-core`'s compiled SDK; every value must trace to a cited source — ADR-1239 for the contract, CodeArts CLI docs for the host's behaviour (see README § Axis provenance). Do not invent axis values. `initialize()` hard-asserts the negotiated profile is `programmatic-cli` — if an axis edit drifts the profile, `install` and `doctor` throw at runtime.
- **`dispatch` sub-fields negotiate independently and fail closed.** ADR-1239 resolves each one with its own floor (`SAFE_DEFAULTS.dispatch`), so an `undocumented` value degrades only itself:
  - `maxDepth: 'undocumented'` → `0` → `shouldFlattenDispatch()` returns `true` → GSD runs plan/execute inline, never dispatching background agents.
  - `nested`/`background`/`backgroundDispatch`: `undocumented` → `false`; `maxConcurrency`: `undocumented` → `1`.
  - `isolation: 'undocumented'` → `none` at negotiation. The `.gsd-runtime` marker exists so the engine's own runtime-registry lookup also fails closed to `none` rather than falling through to `claude`/`harness-worktree`.
- **`src/projection.cjs`** owns all Claude → CodeArts text conversion. Order matters: slash forms are replaced before bare forms so compound tokens (e.g. `.claude-plugin`) are not left half-rewritten. Project instruction files are special-cased before the generic `.claude/` rewrite: CodeArts reads `AGENTS.md` at the **project root** and `~/.codeartsdoer/AGENTS.md` for personal rules, not `.codeartsdoer/AGENTS.md`. `pathPrefix` is computed by gsd-core's own `_computePathPrefix`: `$HOME/.codeartsdoer/` under the default root, an absolute posix path under a custom `--root`. Conversion is covered by `tests/projection.test.cjs` and `tests/features.test.cjs`; extend those suites when changing a rule.
- **`src/projection.cjs` owns hook and engine projection.** Hooks are shipped as the portable set under `hooks/` (minus `UNSUPPORTED_HOOKS`: statusline/context-monitor/cursor/windsurf/self-update). The engine (`gsd-core/`) must always travel with the projection: every projected skill and workflow resolves `gsd_run` into `<configDir>/gsd-core/bin/gsd-tools.cjs`, and every fenced shell block that calls `gsd_run` gets its own definition (`src/bootstrap.cjs`) because CodeArts' Bash tool starts a fresh shell per call.
- **The runtime marker is load-bearing, not decoration.** `gsd-core/.gsd-runtime` containing `codearts` keeps the engine's `resolveActiveRuntime()` chain (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) from falling through to `claude`. **Never drop this artifact.**
- **The projected engine registers `codearts` locally.** gsd-core 1.24.0 ships no `codearts` descriptor. `buildGsdCoreArtifacts` appends a runtime entry to the *projected* `capability-registry.cjs` so `getDirName`, `getGlobalConfigDir`, `getProjectInstructionFile`, `getRuntimeLabel` and the dispatch negotiator work. Never run the blanket `.claude` conversion over the registry — it describes every runtime, and Claude's own descriptor must stay `.claude`.
- **The hook bridge is a projection of gsd-core's OpenCode plugin.** `src/projection.cjs` reads `.opencode/plugins/gsd-core.js`, runs the CodeArts conversion, injects `CODEARTS_PLUGIN_ROOT`/`KERNEL_CONFIG_DIR` plus the install-time `GSD_HOOK_RUNTIME`/`GSD_HOOK_SHELL`, and drops `gsd-check-update` and `gsd-context-monitor` (CodeArts has no statusline). The plugin runs inside a Bun-compiled binary, so `process.execPath` is not a JS runtime — the injected runner is what keeps every guard from silently disabling itself. Do not fork the adapter into a second implementation.
- **Command filenames carry the invocation name.** CodeArts derives the slash name from the path, so commands are emitted flat as `commands/gsd-<stem>.md` (→ `/gsd-<stem>`).
- **Agent frontmatter is sanitised to `description` + `mode: subagent` + `hidden: true` + `tools`.** CodeArts agent files do not accept Claude's `name`, `color` or `hooks`. `tools` is emitted as an explicit object over the documented tool surface (`read/write/edit/bash/glob/grep/task/webfetch/question`) so the Claude allowlist semantics survive.
- **Agent filenames are capped at 20 characters.** CodeArts validates the agent filename stem as 2–20 characters and silently skips a longer file. `AGENT_NAME_ALIASES` in `src/projection.cjs` shortens ten GSD agents and `applyAgentAliases` rewrites every command/skill/workflow/engine reference to the same name; keep both in sync when adding an agent.
- **`.compact.md` agent variants are skipped.** gsd-core ships ~29 `gsd-<name>.compact.md` files that redeclare the same frontmatter `name` as the full definition; projecting both collides on `agents/<name>.md`. They still travel under `gsd-core/agents/` for the engine's own runtime reads.
- **Skills keep `name` + `description` only.** CodeArts requires both and documents no other frontmatter keys.

## Conventions

- **CommonJS only.** Use `require` / `module.exports`; `.cjs` extensions are mandatory (no `"type": "module"`).
- **No runtime deps.** Node built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`). Adding a dependency is a design change — raise it first.
- **Freeze exports:** `module.exports = Object.freeze({ ... })` for `src/*.cjs`.
- **Atomic writes via `atomicWrite`** (temp sibling + rename) — never raw `fs.writeFileSync` to a final path.
- **User-modified files are hash-protected; never overwrite without `--force`.**
- Every source file starts with `'use strict';` and a header comment describing purpose + any provenance constraint.

## Install / root behavior

`install` / `uninstall` resolve the target dir in priority order: `--root` flag → `CODEARTS_CONFIG_DIR` env → existing `KERNEL_CONFIG_DIR` → `~/.codeartsdoer`. Keep this priority when editing `resolveRoot`.

`install` also writes GSD's machine-wide `~/.gsd/defaults.json` (`$GSD_HOME` wins): only `resolve_model_ids: "omit"`, never `runtime: "codearts"` — `codearts` is not a gsd-core registry runtime in an unmodified install, and the engine's descriptor accessors throw on unknown ids. A provenance sidecar (`defaults-provenance.json`, owner `gsd-codearts`) lets uninstall revert only the value this install set.

## Known deferred work

- **EoS registry entry** — `gsd-codearts` is not yet listed in gsd-core's `docs/registries/eos.json`. Adding it is a separate PR in the gsd-core repo with the schema from `docs/registries/README.md`. Until then the projected engine carries a local `codearts` runtime registration (see above).
- **No golden-master parity test yet** — gsd-codebuddy and gsd-zcode diff their output against gsd-core's official `--codebuddy` / `--zcode` installers. gsd-core has no `--codearts` installer, so there is nothing to diff against; `tests/projection.test.cjs` and `tests/features.test.cjs` assert the CodeArts shape directly. Add `tests/parity.test.cjs` once an upstream `codearts` runtime entry lands.
- **Plugin mode is not applicable** — CodeArts' OpenCode-derived loader scans `~/.codeartsdoer/plugin/` (or `plugins/`) and loads every module; there is no marketplace/cache command to install into. The traditional projection plus the hook bridge *is* the plugin surface.
- **No statusline / context warnings** — CodeArts has no statusline hook, so `gsd-statusline.js`, `gsd-update-banner.js` and `gsd-context-monitor.js` are left out and the bridge drops its context-monitor calls. Context-usage warnings are a Claude/CodeBuddy feature, not a CodeArts one.
- **No model pinning by default** — CodeArts agents accept `model: provider/model`, but the host's full model catalog is account-scoped (`codearts models` needs AK/SK) and the local `codearts_cli.json` only carries user-defined providers. Pinning a model the account does not offer would fail dispatch, so the projection leaves agents on the session model and relies on `resolve_model_ids: "omit"`.
- **Plugin-loader version drift** — CodeArts ships a Bun-compiled OpenCode fork. The bridge relies on the plugin Hooks object documented in cli_0018.md; `doctor` cannot detect a future API change. The Node-level smoke test in `tests/features.test.cjs` loads the projected plugin and exercises `tool.execute.before/after` against the real hook scripts.
- **`$ARGUMENTS` is undocumented by CodeArts** — inherited from the OpenCode fork's command renderer. If a future CodeArts release drops the substitution, command arguments will arrive verbatim; verify by running `/gsd-help` in the TUI.
