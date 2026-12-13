'use strict';

/**
 * gsd-codearts — `gsd_run` bootstrap for CodeArts' per-call shells.
 *
 * CodeArts (like the OpenCode host it forks) gives every Bash tool call a fresh
 * shell: a function defined in one call is gone in the next one. GSD's
 * workflows and agents define `gsd_run` in their first code block and then call
 * it bare in later blocks, so without a per-block definition every later block
 * fails with "command not found". There is no CLAUDE_ENV_FILE here for
 * upstream's gsd-path-export hook to export a path through either.
 *
 * This module is pure: it rewrites Markdown text only.
 */

/** An opening fence: indentation, marker run, then the info string. */
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
/** Fence info strings whose body is shell. An untagged fence counts as shell. */
const SHELL_FENCE_LANGUAGES = new Set(['', 'bash', 'sh', 'shell', 'zsh']);
/** `gsd_run` as a word: `gsd_run_foo` and `_gsd_run` are other identifiers. */
const GSD_RUN_CALL_RE = /(?<![\w-])gsd_run(?![\w-])/;
/** The engine shim and this bootstrap both define the function this way. */
const GSD_RUN_DEFINITION_RE = /gsd_run\s*\(\)\s*\{/;

/**
 * Make every fenced shell block that calls `gsd_run` define it first.
 *
 * @param {string} content Markdown with fenced code blocks
 * @param {string} engineDir Directory that holds `gsd-core/` — a shell-usable
 *   spelling (`$HOME/.codeartsdoer`, an absolute path, or a plugin cache)
 * @returns {string}
 */
function bootstrapGsdRun(content, engineDir) {
  if (!engineDir) return content;
  const tools = `${engineDir.replace(/\/$/, '')}/gsd-core/bin/gsd-tools.cjs`;
  const bootstrap = `GSD_TOOLS="${tools}"; gsd_run() { node "$GSD_TOOLS" "$@"; }`;
  const lines = content.split('\n');
  const out = [];
  let fence = null;

  const flush = (closingLine) => {
    const { openLine, indent, lang, body } = fence;
    fence = null;
    out.push(openLine);
    const text = body.join('\n');
    if (SHELL_FENCE_LANGUAGES.has(lang) && GSD_RUN_CALL_RE.test(text) && !GSD_RUN_DEFINITION_RE.test(text)) {
      // Joining on '\n' leaves a CR at each CRLF line end; keep the inserted line consistent.
      out.push(indent + bootstrap + (openLine.endsWith('\r') ? '\r' : ''));
    }
    out.push(...body);
    if (closingLine !== undefined) out.push(closingLine);
  };

  for (const line of lines) {
    const bare = line.replace(/\r$/, '');
    if (fence === null) {
      const open = FENCE_OPEN_RE.exec(bare);
      if (open === null) {
        out.push(line);
        continue;
      }
      fence = {
        openLine: line,
        indent: open[1],
        marker: open[2][0],
        length: open[2].length,
        lang: open[3].trim().split(/\s+/)[0].toLowerCase(),
        body: [],
      };
      continue;
    }
    const close = new RegExp(`^[ \\t]*\\${fence.marker}{${fence.length},}[ \\t]*$`).exec(bare);
    if (close === null) fence.body.push(line);
    else flush(line);
  }
  // An unterminated fence still reads as a block; treat it the same way.
  if (fence !== null) flush();
  return out.join('\n');
}

module.exports = Object.freeze({ bootstrapGsdRun });
