import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { extensionOf } from './extension.js';

/** The fixture both packages' suites read; see the header of extension.ts. */
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'extension-fixture.json'), 'utf8'));

describe('extensionOf (shared fixture)', () => {
  for (const c of fixture.tools) {
    it(`${c.harness} ${c.tool} → ${c.expected ? `${c.expected.extension} ${c.expected.action}` : 'none'}${c.why ? ` (${c.why})` : ''}`, () => {
      expect(extensionOf(c.tool, c.input)).toEqual(c.expected);
    });
  }
  for (const c of fixture.lines) {
    it(`Bash ${JSON.stringify(c.line).slice(0, 70)} → ${c.expected ? c.expected.action : 'none'}`, () => {
      expect(extensionOf('Bash', { command: c.line })).toEqual(c.expected);
    });
  }
});

describe('extensionOf', () => {
  it('reads a PowerShell line too', () => {
    expect(extensionOf('PowerShell', { command: 'silica status' })).toEqual({ extension: 'silica', action: 'status', via: 'shell', subject: '' });
  });

  it('cuts a long subject', () => {
    const call = extensionOf('silica_lookup', { query: 'x'.repeat(1000) });
    expect(call?.subject.length).toBe(300);
    expect(call?.subject.endsWith('…')).toBe(true);
  });

  it('takes no input at all', () => {
    expect(extensionOf('silica_status')).toEqual({ extension: 'silica', action: 'status', via: 'tool', subject: '' });
    expect(extensionOf('Bash')).toBeNull();
    expect(extensionOf('McpTool', { server_name: 'silica', tool_name: 'silica_lookup', arguments: 'not json' }))
      .toEqual({ extension: 'silica', action: 'lookup', via: 'mcp', subject: '' });
  });
});
