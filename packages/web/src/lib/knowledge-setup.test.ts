import { describe, expect, it } from 'vitest';
import { inSessionSetup, shellWord } from './knowledge-setup.js';

describe('inSessionSetup', () => {
  const setup = inSessionSetup({ store: '/Users/me/.local/share/layman/silica/store', deployment: '/Users/me/.local/share/layman/silica/silica.config.yaml' });

  it('installs the Claude Code plugin pointed at the store', () => {
    expect(setup.claudeCode.split('\n').at(-1)).toBe('claude plugin install silica@silica --config store_path=/Users/me/.local/share/layman/silica/store');
  });

  it('names the deployment file and its store for Pi, as JSON', () => {
    expect(JSON.parse(setup.piSettings)).toEqual({ store: 'layman', config: '/Users/me/.local/share/layman/silica/silica.config.yaml', maxOutput: 1_000_000 });
    expect(setup.piRun).toContain('pi -e packages/pi-extension/dist/extension.mjs');
  });

  it('quotes a path the shell would split or expand', () => {
    expect(inSessionSetup({ store: '/Users/A B/it\'s', deployment: '/x' }).claudeCode).toContain(`--config 'store_path=/Users/A B/it'\\''s'`);
    expect(shellWord('$HOME/x')).toBe(`'$HOME/x'`);
  });
});
