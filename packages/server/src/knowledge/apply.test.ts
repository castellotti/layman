import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MAX_CORRECTION_BYTES, applyCorrections, gitPrefix } from './apply.js';
import type { SilicaFact } from './silica-types.js';

const CONCEPT = '---\ntype: Turn\n---\n\nold\n';
const FIXED = '---\ntype: Turn\nverified:\n  - { by: "process:silica" }\n---\n\nnew\n';

function store() {
  const root = mkdtempSync(join(tmpdir(), 'layman-apply-'));
  const dir = join(root, 'store');
  for (const f of ['turns/s', 'sessions', 'snapshots', '.layman']) mkdirSync(join(dir, f), { recursive: true });
  writeFileSync(join(dir, 'turns/s/t.md'), CONCEPT);
  writeFileSync(join(dir, 'turns/s/index.md'), '# Concepts\n');
  writeFileSync(join(dir, 'sessions/s.md'), CONCEPT);
  writeFileSync(join(dir, 'snapshots/s.json'), '{}');
  writeFileSync(join(root, 'outside.md'), CONCEPT);
  return { root, dir };
}

const fact = (path: unknown, content: unknown = FIXED, status = 'recipe'): SilicaFact => ({
  key: 'turns/s/t#turn',
  storeUpdate: {
    status,
    recipe: [
      { op: 'create_branch', branch: 'b', from: 'main' },
      { op: 'create_or_update_file', branch: 'b', path, content, message: 'm' } as never,
      { op: 'create_pull_request', head: 'b', base: 'main', title: 't', body: '' },
    ],
  },
});

describe('applyCorrections', () => {
  it('writes the corrected file of an existing concept, and ignores the branch and pull request steps', () => {
    const { dir } = store();
    expect(applyCorrections(dir, [fact('turns/s/t.md')])).toEqual({ written: ['turns/s/t.md'], skipped: [], bytes: FIXED.length - CONCEPT.length });
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(FIXED);
  });

  it('writes a file once when several facts carry it, and refuses a second, different content', () => {
    const { dir } = store();
    const r = applyCorrections(dir, [fact('sessions/s.md'), fact('sessions/s.md'), fact('sessions/s.md', FIXED.replace('new', 'other'))]);
    expect(r.written).toEqual(['sessions/s.md']);
    expect(r.skipped).toEqual([{ path: 'sessions/s.md', why: 'a second, different correction for the same file' }]);
    expect(readFileSync(join(dir, 'sessions/s.md'), 'utf8')).toBe(FIXED);
  });

  it('takes only recipes', () => {
    const { dir } = store();
    expect(applyCorrections(dir, [fact('turns/s/t.md', FIXED, 'disabled'), { key: 'k' }])).toEqual({ written: [], skipped: [], bytes: 0 });
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(CONCEPT);
  });

  it.each([
    ['../outside.md', 'not a plain store path'],
    ['turns/../../outside.md', 'not a plain store path'],
    ['/etc/passwd.md', 'not a relative path'],
    ['turns\\s\\t.md', 'not a relative path'],
    ['turns//s/t.md', 'not a plain store path'],
    ['snapshots/s.json', 'not a concept folder'],
    ['.layman/manifest.json', 'not a concept folder'],
    ['index.md', 'not a concept folder'],
    ['turns/s/index.md', 'not a concept file'],
    ['turns/s/t.txt', 'not a concept file'],
    ['turns/s/new.md', 'not in the store (Silica may correct a file, never add one)'],
    [42, 'no path'],
  ])('refuses %s', (path, why) => {
    const { dir } = store();
    const r = applyCorrections(dir, [fact(path)]);
    expect(r).toEqual({ written: [], skipped: [{ path: typeof path === 'string' ? path : '(none)', why }], bytes: 0 });
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(CONCEPT);
  });

  it('refuses content that is not a concept, or too large', () => {
    const { dir } = store();
    expect(applyCorrections(dir, [fact('turns/s/t.md', 'no frontmatter')]).skipped[0].why).toBe('not a concept (no frontmatter)');
    expect(applyCorrections(dir, [fact('turns/s/t.md', 42)]).skipped[0].why).toBe('no content');
    const big = '---\n' + 'x'.repeat(MAX_CORRECTION_BYTES);
    expect(applyCorrections(dir, [fact('turns/s/t.md', big)]).skipped[0].why).toBe('larger than 2 MB');
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(CONCEPT);
  });

  it('refuses a link out of the store, and leaves its target alone', () => {
    const { root, dir } = store();
    symlinkSync(join(root, 'outside.md'), join(dir, 'turns/s/link.md'));
    symlinkSync(join(root), join(dir, 'turns/out'));
    expect(applyCorrections(dir, [fact('turns/s/link.md')]).skipped[0].why).toBe('outside the store folder');
    expect(applyCorrections(dir, [fact('turns/out/outside.md')]).skipped[0].why).toBe('outside the store folder');
    expect(readFileSync(join(root, 'outside.md'), 'utf8')).toBe(CONCEPT);
  });

  it('refuses a link inside the store, which is not a concept file', () => {
    const { dir } = store();
    symlinkSync(join(dir, 'turns/s/t.md'), join(dir, 'turns/s/alias.md'));
    expect(applyCorrections(dir, [fact('turns/s/alias.md')]).skipped[0].why).toBe('not a file');
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(CONCEPT);
  });

  it("takes a store in a git work tree, whose recipe paths Silica writes from the repository's root", () => {
    const { root, dir } = store();
    mkdirSync(join(root, '.git'));
    expect(gitPrefix(dir)).toBe('store/');
    expect(gitPrefix(root)).toBe('');
    expect(applyCorrections(dir, [fact('store/turns/s/t.md')]).written).toEqual(['turns/s/t.md']);
    expect(readFileSync(join(dir, 'turns/s/t.md'), 'utf8')).toBe(FIXED);
    // A path without the prefix is not the store's.
    expect(applyCorrections(dir, [fact('other/turns/s/t.md')]).skipped[0].why).toBe('not a concept folder');
  });
});
