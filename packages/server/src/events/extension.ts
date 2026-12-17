/**
 * Extensions: which extension a recorded tool call belongs to, read from its name and input.
 *
 * Derived at read time, never stored, so it covers all history and a new extension is a new rule
 * here and new rows in the fixture, with no migration. Silica is the first: a call of Silica's own
 * tools inside a monitored session (its Claude Code plugin, its Pi extension, a server added by
 * hand) or of the `silica` command on a shell tool.
 *
 * How conclusive each form is: an MCP tool's name holds its server's name (`mcp__<server>__<tool>`),
 * which the harness writes, so that form is as sure as the harness's own naming. A bare tool
 * (`silica_lookup`, Pi's extension) is recognised only for the four tools Silica has. The shell form
 * is a reading of a command line (`silica lookup …`, `npx silica …`, `node …/silica.mjs …`), not proof.
 *
 * Two copies, byte-identical: `packages/server/src/events/extension.ts` and
 * `packages/web/src/lib/extension.ts`. Both suites read one fixture
 * (`packages/server/src/events/extension-fixture.json`) and the web suite fails if the files differ.
 * Its one import is `station.ts`, at the same relative path in both packages, so the copies still
 * match and the shell scanner (quotes, heredocs, wrappers, `bash -c`) is not written twice.
 */
import { commandLine, mcpParts, nameOf, shellCommands, SHELL_TOOLS } from './station.js';

export type ExtensionId = 'silica';

export interface ExtensionCall {
  extension: ExtensionId;
  /** What it did: Silica's tool without `silica_` (`lookup`), or the command's sub-command. */
  action: string;
  /** How it was called: an MCP server's tool, a harness's own tool, or a command on a shell tool. */
  via: 'mcp' | 'tool' | 'shell';
  /**
   * What it was about, from the call's own arguments (already recorded and PII-filtered), never its
   * result: a lookup's query, a verify's fact keys, a submit's target. Empty when there is none.
   */
  subject: string;
}

/** Silica's tools as Pi's extension names them, bare. Any other `silica_…` is not recognised bare. */
const SILICA_TOOLS: ReadonlySet<string> = new Set(['lookup', 'verify', 'submit', 'status']);
const SILICA_TOOL = /^silica_([a-z][a-z_]*)$/;
/** A server named `silica`, or one of the plugin `silica`'s servers as Claude Code names them. */
const SILICA_SERVER = /^(?:silica|plugin_silica_.+)$/;
/** The command itself: `silica`, or its bundle run by a script runner (`silica.mjs`). */
const SILICA_COMMAND = /^silica(?:\.[cm]?[jt]s)?$/;
/**
 * Runners that run the package or script named after their own options: each with the options that
 * take a value (skipped with it) and those after which no script follows (`node -e '…'` runs code).
 */
const RUNNERS: Record<string, { values: ReadonlySet<string>; code?: ReadonlySet<string> }> = {
  npx: { values: new Set(['-p', '--package']) },
  pnpx: { values: new Set(['-p', '--package']) },
  bunx: { values: new Set(['-p', '--package']) },
  node: { values: new Set(['--import', '-r', '--require', '--loader', '--experimental-loader']), code: new Set(['-e', '--eval', '-p', '--print']) },
  bun: { values: new Set(['-r', '--preload']), code: new Set(['-e', '--eval', '-p', '--print']) },
  deno: { values: new Set(['--import-map', '--config', '-c']) },
};
/** A package manager's sub-command that runs a package: `pnpm dlx silica …`, `npm exec -- silica …`. */
const RUN_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set(['exec', 'x']),
  pnpm: new Set(['dlx', 'exec']),
  yarn: new Set(['dlx', 'exec']),
  bun: new Set(['run', 'x']),
  deno: new Set(['run']),
};
/** The command's options that take a value, so the value is not read as the query. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '--limit', '--within', '--store', '--deadline', '--config', '--target', '--value', '--value-file',
  '--url', '--file', '--git', '--path', '--ref', '--extract', '--title', '--gap', '--expires', '--max-output',
]);
const SUBJECT_MAX = 300;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const parsed = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return undefined; }
};
const cut = (s: string): string => (s.length > SUBJECT_MAX ? `${s.slice(0, SUBJECT_MAX - 1)}…` : s);

/** The extension a recorded tool call belongs to, or null for any other call. */
export function extensionOf(toolName: string, toolInput?: unknown): ExtensionCall | null {
  const input = record(toolInput);
  // Cline records an MCP call as `McpTool` with the server and tool in its input.
  const mcp = mcpParts(toolName) ?? (toolName === 'McpTool' ? [str(input.server_name), str(input.tool_name)] as const : undefined);
  if (mcp) {
    const m = SILICA_TOOL.exec(mcp[1]);
    if (!m || !SILICA_SERVER.test(mcp[0])) return null;
    // Cline's `arguments` is the JSON text of the tool's input.
    const args = toolName === 'McpTool' ? record(typeof input.arguments === 'string' ? parsed(input.arguments) : input.arguments) : input;
    return { extension: 'silica', action: m[1], via: 'mcp', subject: toolSubject(m[1], args) };
  }
  // Mistral Vibe and OpenCode name an MCP tool `<server>_<tool>`: a server `silica`'s Silica tool.
  const joined = /^silica_silica_([a-z][a-z_]*)$/.exec(toolName);
  if (joined && SILICA_TOOLS.has(joined[1])) return { extension: 'silica', action: joined[1], via: 'mcp', subject: toolSubject(joined[1], input) };
  const bare = SILICA_TOOL.exec(toolName);
  if (bare) return SILICA_TOOLS.has(bare[1]) ? { extension: 'silica', action: bare[1], via: 'tool', subject: toolSubject(bare[1], input) } : null;
  const powershell = toolName === 'PowerShell';
  if (!SHELL_TOOLS.has(toolName) && !powershell) return null;
  const args = silicaArgs(commandLine(input), powershell);
  if (!args) return null;
  const action = (args[0] ?? '').replace(/^-+/, '') || 'run';
  return { extension: 'silica', action, via: 'shell', subject: commandSubject(action, args.slice(1)) };
}

/** What a tool call was about, from its arguments as Silica's MCP server and Pi's tools take them. */
function toolSubject(action: string, input: Record<string, unknown>): string {
  if (action === 'lookup') return cut(str(input.query).trim());
  if (action === 'verify') {
    const keys = Array.isArray(input.keys) ? input.keys.filter((k): k is string => typeof k === 'string') : [];
    return cut(keys.length > 0 ? keys.join(', ') : input.fact ? 'a value and its source' : '');
  }
  if (action === 'submit') return cut(str(input.target).trim() || str(input.title).trim());
  return '';
}

/**
 * The words after `silica` in the first command of a line that runs it, or null when none does.
 * `silica …`, `npx silica …`, `node path/to/silica.mjs …`; wrappers and assignments are already
 * gone (`shellCommands`), and anything else (`echo silica`, `cd silica`, `cat silica.config.yaml`) is not it.
 */
function silicaArgs(line: string, powershell: boolean): string[] | null {
  for (const words of shellCommands(line, powershell)) {
    const head = nameOf(words[0]);
    let i = 0;
    const sub = RUN_SUBCOMMANDS[head];
    if (sub?.has(words[1] ?? '')) i = 2;
    const runner = RUNNERS[head] ?? (i === 2 ? { values: RUNNERS.npx.values } : undefined);
    if (runner) {
      if (i === 0) i = 1;
      while (i < words.length && words[i].startsWith('-')) {
        if (runner.code?.has(words[i])) { i = words.length; break; }
        if (words[i] === '--') { i++; break; }
        i += runner.values.has(words[i]) ? 2 : 1;
      }
    }
    if (i < words.length && SILICA_COMMAND.test(nameOf(words[i]))) return words.slice(i + 1);
  }
  return null;
}

/** What a command was about: a lookup's query words, a verify's fact keys, a submit's `--target`. */
function commandSubject(action: string, words: string[]): string {
  const plain: string[] = [];
  let target = '';
  let all = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--') { plain.push(...words.slice(i + 1)); break; }
    if (w === '--all') all = true;
    if (VALUE_OPTIONS.has(w)) {
      if (w === '--target') target = words[i + 1] ?? '';
      i++;
    } else if (!w.startsWith('-')) plain.push(w);
  }
  if (action === 'lookup') return cut(plain.join(' '));
  if (action === 'verify') return cut(all ? 'all facts' : plain.join(', '));
  if (action === 'submit') return cut(target);
  return '';
}
