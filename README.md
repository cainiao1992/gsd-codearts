# GSD for CodeArts

`gsd-codearts` is an Embeddable Orchestration System (EoS) that projects [GSD](https://github.com/open-gsd/gsd-core) — the spec-driven development system — into [Huawei Cloud CodeArts Agent CLI](https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0001.md). It is built against the GSD Host-Integration Interface (ADR-1239) and projects GSD's commands, agents, skills, hooks and engine into the CodeArts config directory (`~/.codeartsdoer`, or `CODEARTS_CONFIG_DIR`).

Running `gsd-codearts install` makes GSD's spec-driven workflows (spec authoring, planning, task decomposition, code review) available in CodeArts as `/gsd-*` slash commands, `@gsd-*` subagents, skills, and lifecycle hooks.

## Quick start

```bash
npx -y github:cainiao1992/gsd-codearts install
```

```bash
npx -y github:cainiao1992/gsd-codearts uninstall
npx -y github:cainiao1992/gsd-codearts doctor
```

## Install

```bash
npm install --global github:cainiao1992/gsd-codearts
gsd-codearts install
```

The default target is `~/.codeartsdoer`. Override it with `--root` or `CODEARTS_CONFIG_DIR`:

```bash
gsd-codearts install --root /custom/codearts-config
CODEARTS_CONFIG_DIR=/custom/codearts-config gsd-codearts install
```

`KERNEL_CONFIG_DIR` (exported by the CodeArts launcher) is honoured as a fallback when it points at an existing directory.

To remove every file this package projected (tracked via the install manifest):

```bash
gsd-codearts uninstall
```

## Commands

| Command | Description |
|---|---|
| `gsd-codearts install` | Project GSD commands + agents + skills + hooks into the CodeArts config directory, bundle the `gsd-core/` engine with its `codearts` runtime marker, install the hook-bridge plugin, and write the install manifest. |
| `gsd-codearts uninstall` | Remove every file recorded in the manifest; leaves anything GSD didn't project untouched. |
| `gsd-codearts descriptor` | Print the EoS descriptor (the 9 host-integration axis values) as JSON. |
| `gsd-codearts doctor` | Verify gsd-core is present, run the handshake, report projection counts, and fail if the bridge plugin references a script the projection does not ship. |

## Projection layout

```
~/.codeartsdoer/
├── commands/gsd-<name>.md        # /gsd-<name> slash commands
├── agents/gsd-<name>.md          # @gsd-<name> subagents (mode: subagent, hidden)
├── skills/gsd-<name>/SKILL.md    # skills
├── hooks/                        # GSD hook scripts + hooks/lib helpers
├── scripts/                      # load-time requires outside gsd-core/ (#1223/#1920)
├── plugin/gsd-core.js            # OpenCode-derived hook bridge
├── gsd-core/                     # engine (bin/gsd-tools.cjs, workflows, references, ...)
│   └── .gsd-runtime              # runtime marker: "codearts"
└── .gsd-codearts-manifest.json   # install manifest
```

## Axis provenance

CodeArts is an OpenCode fork: its plugin API, hook event names and config-root layout follow the OpenCode contract, while its user-facing config root is `~/.codeartsdoer` and its product surface is documented at `support.huaweicloud.com/usermanual-cli/`. Every axis value below traces to one of those documents or to the shipped binary.

| Axis | Value | Source | Evidence |
|---|---|---|---|
| embeddingMode | imperative | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0018.md | "插件是一个JavaScript/TypeScript模块，通过导出插件函数来工作。每个函数接收一个上下文对象，并返回对应的Hook对象" |
| commandSurface | slash-file | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0010.md | "用户可在commands目录下自定义Markdown文件，以此定义自定义命令，文件名称即命令名称" |
| dispatch.namedDispatch | true | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0031.md | "自定义子智能体…存储在~/.codeartsdoer/agents"；"您可以通过在消息中@子智能体来手动调用" |
| dispatch.nested | undocumented | cli_0031.md | No nesting statement; ADR-1239 fail-closes the sentinel to `false` |
| dispatch.maxDepth | undocumented | cli_0031.md | No numeric depth documented; fail-closes to `0` (GSD flattens) |
| dispatch.background | undocumented | cli_0031.md | No background execution statement; fail-closes to `false` |
| dispatch.subagentToolkit | full | cli_0031.md | "tools … 控制智能体可使用的工具权限 … 您也可以使用\"*\"匹配所有工具" |
| dispatch.backgroundDispatch | undocumented | cli_0031.md | No statement on background children; fail-closes to `false` |
| dispatch.isolation | undocumented | cli_0031.md | No worktree/isolation primitive documented; fail-closes to `none` |
| dispatch.maxConcurrency | undocumented | cli_0031.md | No numeric concurrency ceiling documented; fail-closes to `1` |
| modelMode | passive | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0031.md | "model: provider/model … 如果参照此格式配置模型，将覆盖默认模型" — per-agent config only, no programmatic model API |
| hookBus | host | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0018.md | "在工具执行、消息处理、权限控制等关键节点注入自定义逻辑…当对应事件触发时，插件的自定义函数将被调用" |
| stateIO | filesystem | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0018.md | Hook plugins read/write local files; GSD state lives in `.planning/` |
| transport | mcp | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0035.md | "码道CLI可依托模型上下文协议（MCP）与MCP服务器通信" |
| runtime | bun | CodeArts CLI binary (`strings` shows Bun v1.3.14 / `$bunfs`) | Plugins execute inside the host's embedded Bun runtime |
| effortSurface | argv | https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0034.md | `codearts run --variant` — "设置模型思考强度" |

Negotiated profile: **programmatic-cli** (imperative + slash-file).

## Sources consulted

- https://support.huaweicloud.com/codeartsagent/llms.txt — documentation index
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0010.md — custom commands
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0014.md — slash commands
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0018.md — hooks
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0019.md — skills
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0031.md — agents
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0034.md — CLI commands
- https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0035.md — MCP
- https://github.com/open-gsd/gsd-core/blob/next/docs/registries/README.md — EoS entry schema
- https://github.com/open-gsd/gsd-core/blob/next/docs/adr/1239-gsd-embeddable-orchestration-engine.md — host-integration contract
- gsd-core `.opencode/plugins/gsd-core.js` — the OpenCode-derived hook bridge reused here

## Known limitations

- **GSD runs flattened on CodeArts** — `dispatch.maxDepth` is `undocumented` because CodeArts states no numeric nesting cap, and ADR-1239 fail-closes that sentinel to `0`, so `dispatch-should-flatten` returns `true`. Plan and execute phases run inline instead of dispatching background agents. This is deliberate fail-closed behaviour, not a projection gap.
- **dispatch.isolation resolves to none** — CodeArts documents no worktree/isolation primitive. The engine resolves isolation from its own runtime registry (`registry.runtimes[runtimeId]`), which has no `codearts` entry; the `.gsd-runtime` marker keeps that lookup fail-closed at `none` instead of falling through to `claude`/`harness-worktree`.
- **The hook bridge is OpenCode-derived** — CodeArts is an OpenCode fork and consumes the same plugin Hooks object, so gsd-core's `.opencode/plugins/gsd-core.js` works as-is after path/env conversion. CodeArts' plugin loader is not documented at the OpenCode source level; if a CodeArts update changes the plugin API, re-run `gsd-codearts doctor` and the Node-level smoke check in `tests/projection.test.cjs`.
- **`$ARGUMENTS` substitution is inherited from OpenCode** — CodeArts documents command templates but not the placeholder; the fork's command renderer substitutes `$ARGUMENTS` before sending the prompt. GSD command bodies are projected verbatim.
- **`gsd-check-update` is skipped by design** — GSD's npm self-update is meaningless inside CodeArts and would add a network call per session. The bridge drops the call; the two scripts are not shipped.
- **Two hook dependencies degrade to fallbacks** — `gsd-context-monitor.js` and `gsd-worktree-path-guard.js` optionally require `../gsd-core/bin/*` inside `try/catch`. Outside a source build those requires fail: the former falls back from the GSD runtime clock to `new Date()`, the latter keeps an identity `readOnlyGitEnv`. Safety guards are unaffected.
- **The plugin's namespace converter degrades to a no-op** — the bridge loads `scripts/fix-slash-commands.cjs` (projected), but its `COMMANDS_DIR` points at `commands/gsd/`, while CodeArts uses the flat `commands/gsd-*.md` layout. The command-name registry is therefore empty and the runtime transform no-ops. The projection already rewrites those spellings statically, so nothing is lost.
- **Runtime scripts outside `gsd-core/` are projected** — `scripts/fix-slash-commands.cjs` is a top-level require of `gsd-core/bin/lib/command-roster.cjs`; a projection without it installs a `gsd-tools` that crashes on every invocation with `MODULE_NOT_FOUND` (#1223). `gen-capability-registry.cjs` + `gen-loop-host-contract.cjs` and their `lib/` closure are copied for the same class of reason (#1920), as is `release-notes/conventional-title.cjs` (top-level require of `undo-commit-selection.cjs`). `doctor` fails if the load-time module graph is incomplete.

## How it works

1. Depends on `@opengsd/gsd-core` (installed automatically as a regular npm dependency).
2. Reads GSD's source commands, agents, skills, hooks and engine from the gsd-core package.
3. Applies CodeArts-specific conversions: `/gsd:` → `/gsd-`, `.claude` → `.codeartsdoer`, `CLAUDE_CONFIG_DIR` → `KERNEL_CONFIG_DIR`, `CLAUDE.md` → `AGENTS.md`, and frontmatter sanitisation for CodeArts' command/agent/skill schemas.
4. Writes projected files to `~/.codeartsdoer/commands/`, `agents/`, `skills/`, `hooks/`, `gsd-core/` and `plugin/`.
5. Copies gsd-core's OpenCode plugin as the hook bridge and injects `CODEARTS_PLUGIN_ROOT` / `KERNEL_CONFIG_DIR` so spawned hook scripts resolve the install root.
6. Writes `~/.codeartsdoer/gsd-core/.gsd-runtime` containing `codearts`, plus `gsd-core/VERSION` (installer-written in an official install; the engine's primary version source).
7. Tracks installed files in `.gsd-codearts-manifest.json` for clean uninstall. Engine runtime state under `~/.codeartsdoer/.gsd/` (e.g. the dispatch-isolation sentinel) is written by the engine during use and is deliberately left alone.

## Automated gsd-core upgrades

`.github/workflows/upgrade-gsd-core.yml` runs daily at 09:00 UTC (and on demand via `workflow_dispatch`). It compares the pinned `@opengsd/gsd-core` dependency against the latest npm release; when a new version exists it upgrades the dependency, bumps the package patch version, runs `npm run lint`, `npm test` and `gsd-codearts doctor`, then commits, tags and creates a GitHub Release. `release.yml` creates a Release for tags pushed outside the automation (for example a manual `git push origin v0.2.0`).

## License

Apache-2.0
