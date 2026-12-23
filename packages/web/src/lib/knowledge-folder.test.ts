import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));

describe('knowledge-folder', () => {
  // The rule is tested on the server (`knowledge/render.test.ts`); here, that the two copies are one.
  it('is byte-identical to the server copy', () => {
    expect(readFileSync(join(here, 'knowledge-folder.ts'), 'utf8')).toBe(
      readFileSync(join(here, '../../../server/src/knowledge/folder.ts'), 'utf8'),
    );
  });
});
