/**
 * The store against Silica itself: what holds the format to Silica's rules. Needs the Silica
 * command, at `$SILICA_BIN` or `../silica/packages/cli/dist/silica.mjs` beside this repository;
 * skipped, saying so, when it is absent. Silica runs with its home and state in a temp folder.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { REMOTE, makeDb, makeGenerator, seed } from './testing.js';
import { safeName } from './render.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const bin = process.env.SILICA_BIN || join(repoRoot, '..', 'silica', 'packages', 'cli', 'dist', 'silica.mjs');
const present = existsSync(bin);
if (!present) console.warn(`knowledge/silica.test.ts skipped: no Silica command at ${bin} (set SILICA_BIN)`);

/** Runs Silica on a store; its JSON answer, whatever the exit code. */
function silica(store: string, ...args: string[]): Record<string, unknown> {
  const home = mkdtempSync(join(tmpdir(), 'silica-home-'));
  const env = { ...process.env, SILICA_HOME: join(home, 'home'), SILICA_STATE_DIR: join(home, 'state'), SILICA_STORE_PATH: store };
  try {
    return JSON.parse(execFileSync(process.execPath, [bin, ...args, '--json'], { env, encoding: 'utf8', maxBuffer: 64 << 20 }));
  } catch (err) {
    const out = (err as { stdout?: string }).stdout;
    if (!out) throw err;
    return JSON.parse(out);
  }
}

interface Issue { rule: string; file: string; message: string }
interface Fact { key: string; verdict: { level: string; verified: boolean; detail?: string } }

describe.skipIf(!present)('the store, checked by Silica', () => {
  const db = makeDb();
  seed(db, {
    id: 's-garden',
    name: 'Garden notes',
    turns: [
      ['key: "value" # not a comment\n- and a list', '# Watering\n\nTwo to three times a week.[^1]\n\n```sh\nwater --deep\n```\n\n---\n\n| day | amount |\n|---|---|\n| Mon | 2 l |\n\n<b>html</b>  \n\n[^1]: More in heat.'],
      ["it's July", '## Summary\n\nDaily.\n\n## Detail\n\nMornings.\n\n## Summary\n\nDaily, mornings.'],
      ['no answer yet', ''],
    ],
  });
  seed(db, { id: 'odd/id:1', harness: 'claude-code', cwd: '/home/me/my infra/v1.2/café', turns: [['Fix the build', 'Done.']] });
  seed(db, { id: 's-far', host: REMOTE, turns: [['Remote question', 'Remote answer']] });
  db.prepare(
    "INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES ('t1', 's-garden', 'tool_call_completed', ?, 'pi', ?)",
  ).run(Date.UTC(2026, 10, 2, 9, 0, 30), JSON.stringify({ toolName: 'read', toolInput: { path: '/home/me/garden/notes.md' } }));
  db.prepare(
    "INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES ('m1', 's-garden', 'agent_response', ?, 'pi', ?)",
  ).run(Date.UTC(2026, 10, 2, 9, 0, 20), JSON.stringify({ prompt: 'Checking the notes.' }));

  const setup = (async () => {
    const { dir, generator, where } = makeGenerator(db, { includeRemoteHosts: true });
    // Notes against Silica's real clock: one the person's word now, one whose year has passed.
    where.notes = [
      { id: 'n-machines', text: 'The machines on the network are the sessions under ~/infra/.', updatedAt: Date.now(), queryId: 'q-1' },
      { id: 'n-old', text: 'Beta was retired in March.', updatedAt: Date.now() - 400 * 86_400_000, queryId: null },
    ];
    await generator.generate();
    return dir;
  })();

  it('check-store: no errors, and no warning but a recorded answer\'s repeated heading', async () => {
    const report = silica(await setup, 'check-store') as { errors: Issue[]; warnings: Issue[] };
    expect(report.errors).toEqual([]);
    // Silica warns of a repeated heading in any concept, though it matters only to a section
    // locus, which no fact here uses (they check the whole body). Recorded answers repeat headings.
    expect(report.warnings.map((w) => [w.rule, w.file])).toEqual([['duplicate-heading', 'turns/s-garden/s-garden-p1.md']]);
  });

  it('verify --all: every fact re-derived from its snapshot', async () => {
    const report = silica(await setup, 'verify', '--all') as { facts: Fact[] };
    const keys = report.facts.map((f) => f.key);
    expect(keys).toContain('turns/s-garden/s-garden-p0#turn');
    expect(keys).toContain('interim/s-garden/s-garden-p0#interim');
    expect(keys).toContain('tools/s-garden/s-garden-p0#tools');
    expect(keys).toContain('sessions/s-garden#last-active');
    const failed = report.facts.filter((f) => !f.key.startsWith('notes/') && (f.verdict.level !== 're-derived' || !f.verdict.verified));
    // A footnote marker drifted in every Silica built before its footnote fix: name that case.
    const footnotes = failed.filter((f) => f.key === 'turns/s-garden/s-garden-p0#turn');
    expect(failed, footnotes.length === failed.length && failed.length > 0
      ? `only the footnote fact drifted: rebuild Silica (${bin}) from a main with the footnote fix`
      : JSON.stringify(failed, null, 1)).toEqual([]);
    // A folder whose names hold a space, a dot and an accent: its fact and its tags pass Silica's checks.
    expect(keys).toContain(`sessions/${safeName('odd/id:1')}#folder`);
    // Five turns, one turn's messages and tools, three sessions of six fields; the notes apart.
    expect(report.facts.filter((f) => !f.key.startsWith('notes/')).length).toBe(5 + 1 + 1 + 3 * 6);
  });

  it('verify --all: a note is attested while it holds and unverified once it has lapsed, never checked', async () => {
    const report = silica(await setup, 'verify', '--all') as { facts: Fact[] };
    const notes = Object.fromEntries(report.facts.filter((f) => f.key.startsWith('notes/')).map((f) => [f.key, f.verdict]));
    expect(notes['notes/n-machines#note']).toMatchObject({ level: 'attested', verified: false });
    expect(notes['notes/n-old#note']).toMatchObject({ level: 'unverified', verified: false });
    expect(Object.keys(notes)).toHaveLength(2);
  });
});
