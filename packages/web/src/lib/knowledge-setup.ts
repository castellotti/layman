/**
 * Silica inside a monitored session (pure): what Settings → Silica → "Inside your sessions" shows to
 * copy. Layman installs nothing for it; these are Silica's own set-up steps
 * (Silica's `docs/claude-code.md` and `docs/pi.md`) with Layman's paths filled in.
 */

/** The store's id in the deployment file Layman writes (`stores: - { id: layman, … }`). */
export const STORE_ID = 'layman';

/** Where Pi's extension reads its settings. */
export const PI_SETTINGS_FILE = '~/.pi/agent/silica.json';

/** A word for a POSIX shell: single-quoted unless it is plainly safe. */
export function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

export interface InSessionSetup {
  /** Claude Code: build the plugin from a Silica checkout and install it pointed at the store. */
  claudeCode: string;
  /** Pi: build the extension from a Silica checkout and run Pi with it. */
  piRun: string;
  /** Pi: `~/.pi/agent/silica.json`, naming Layman's deployment file and its store. */
  piSettings: string;
}

/** `store` and `deployment` are absolute host paths: Pi resolves any other from its own folder and never expands `~`. */
export function inSessionSetup(paths: { store: string; deployment: string }): InSessionSetup {
  return {
    claudeCode: [
      '# In a checkout of Silica (Node 26 or later):',
      'npm ci && npm run build:plugin',
      'claude plugin marketplace add ./',
      `claude plugin install silica@silica --config ${shellWord(`store_path=${paths.store}`)}`,
    ].join('\n'),
    piRun: [
      '# In a checkout of Silica (Node 26 or later):',
      'npm ci && npm run build:pi',
      'pi -e packages/pi-extension/dist/extension.mjs',
    ].join('\n'),
    piSettings: `${JSON.stringify({ store: STORE_ID, config: paths.deployment }, null, 2)}\n`,
  };
}
