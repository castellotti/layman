/**
 * A query's repair step: writing the corrections Silica returned (docs/extensions/silica.md →
 * "How a question is answered"). The store's write mode is `recipe`, so Silica never writes the
 * store itself: a drifted fact comes back with the steps a forge client would take, and Layman
 * takes only the file step, and only for a concept file that is already in the store. Branch
 * and pull request steps mean nothing for a folder and are ignored.
 *
 * The path and content are another program's output, so each is checked before anything is
 * written, and anything that fails a check is reported and left alone.
 */
import { existsSync, lstatSync, readFileSync } from 'fs';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import type { SilicaFact } from './silica-types.js';
import { StoreError, ensureInside, realExisting, writeAtomic } from './store-files.js';

/** The folders Silica may correct: the concepts, never the snapshots, indexes or Layman's own files. */
const CONCEPT_FOLDERS = new Set(['sessions', 'turns', 'interim', 'tools']);

/** Larger than any concept Layman writes (a turn's whole text is in its body), and a bound on what is accepted. */
export const MAX_CORRECTION_BYTES = 2 * 1024 * 1024;

export interface ApplyResult {
  written: string[];
  skipped: Array<{ path: string; why: string }>;
  /** What the writes changed the store's size by, for the manifest. */
  bytes: number;
}

/**
 * The store folder's path inside the git work tree that holds it, with a trailing `/`, or empty.
 * Silica writes a recipe's paths relative to the repository (`git rev-parse --show-prefix` of the
 * store), so a store folder inside a work tree (a dotfiles repository holding `~/.local/share`)
 * gets this prefix on every path. Found as git finds it: the nearest folder above with a `.git`.
 */
export function gitPrefix(dir: string): string {
  const real = realExisting(dir);
  for (let d = real; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d === real ? '' : relative(d, real).split(sep).join('/') + '/';
    if (dirname(d) === d) return '';
  }
}

/** Why a correction may not be written, or null when it may. */
export function refusal(dir: string, path: unknown, content: unknown): string | null {
  if (typeof path !== 'string' || path === '') return 'no path';
  if (typeof content !== 'string') return 'no content';
  if (isAbsolute(path) || path.includes('\\')) return 'not a relative path';
  const parts = path.split('/');
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return 'not a plain store path';
  if (!CONCEPT_FOLDERS.has(parts[0]) || parts.length < 2) return 'not a concept folder';
  if (!path.endsWith('.md') || parts[parts.length - 1] === 'index.md') return 'not a concept file';
  let target: string;
  try {
    target = ensureInside(dir, path);
  } catch (err) {
    if (err instanceof StoreError) return 'outside the store folder';
    throw err;
  }
  try {
    if (!lstatSync(target).isFile()) return 'not a file';
  } catch {
    return 'not in the store (Silica may correct a file, never add one)';
  }
  if (Buffer.byteLength(content) > MAX_CORRECTION_BYTES) return 'larger than 2 MB';
  if (!content.startsWith('---\n')) return 'not a concept (no frontmatter)';
  return null;
}

/**
 * Writes each corrected file a lookup's facts carry, once. Silica returns one recipe per source,
 * so several facts (a session's fields) carry the same file; two different contents for one
 * path are a contradiction, and only the first is written.
 */
export function applyCorrections(dir: string, facts: SilicaFact[]): ApplyResult {
  const result: ApplyResult = { written: [], skipped: [], bytes: 0 };
  const prefix = gitPrefix(dir);
  const seen = new Map<string, string>();
  for (const fact of facts) {
    const update = fact.storeUpdate;
    if (update?.status !== 'recipe' || !Array.isArray(update.recipe)) continue;
    for (const step of update.recipe) {
      if (step?.op !== 'create_or_update_file') continue;
      const { path: given, content } = step as { path?: unknown; content?: unknown };
      // A path outside the prefix keeps it, and fails the checks below.
      const path = typeof given === 'string' && prefix && given.startsWith(prefix) ? given.slice(prefix.length) : given;
      const shown = typeof path === 'string' ? path : '(none)';
      const earlier = seen.get(shown);
      if (earlier !== undefined) {
        if (earlier !== content) result.skipped.push({ path: shown, why: 'a second, different correction for the same file' });
        continue;
      }
      if (typeof content === 'string') seen.set(shown, content);
      const why = refusal(dir, path, content);
      if (why) {
        result.skipped.push({ path: shown, why });
        continue;
      }
      const target = ensureInside(dir, shown);
      const before = Buffer.byteLength(readFileSync(target));
      writeAtomic(target, content as string);
      result.bytes += Buffer.byteLength(content as string) - before;
      result.written.push(shown);
    }
  }
  return result;
}
