import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { extensionOf } from './extension';

const here = dirname(fileURLToPath(import.meta.url));
const serverEvents = join(here, '../../../server/src/events');
/** The server's fixture: one set of cases holds both copies to the same answers. */
const fixture = JSON.parse(readFileSync(join(serverEvents, 'extension-fixture.json'), 'utf8'));

describe('extension.ts', () => {
  it('is byte-identical to the server copy', () => {
    // The rule lives twice because there is no shared package; the copies may never differ.
    expect(readFileSync(join(here, 'extension.ts'), 'utf8')).toBe(readFileSync(join(serverEvents, 'extension.ts'), 'utf8'));
  });

  it('agrees with every tool case in the shared fixture', () => {
    for (const c of fixture.tools) expect([c.harness, c.tool, extensionOf(c.tool, c.input)]).toEqual([c.harness, c.tool, c.expected]);
  });

  it('agrees with every shell line in the shared fixture', () => {
    for (const c of fixture.lines) expect([c.line, extensionOf('Bash', { command: c.line })]).toEqual([c.line, c.expected]);
  });
});
