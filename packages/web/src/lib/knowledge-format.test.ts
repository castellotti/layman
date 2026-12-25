import { describe, expect, it } from 'vitest';
import {
  agoWords, factLabel, sessionField, KNOWLEDGE_LEGEND, KNOWLEDGE_STATES, orderedFacts, progressLine, recordedHarnesses, resultLine, shortTime, silicaLine,
  stateSentence, stepRows, storeLine, verdictState, type StoreStatus,
} from './knowledge-format.js';
import type { KnowledgeQuery, KnowledgeStep, KnowledgeVerdict } from './knowledge-types.js';

const GEN = Date.UTC(2026, 11, 12, 14, 2);
const base: StoreStatus = {
  dir: '~/.local/share/layman/silica/store', exists: true, foreign: false,
  sessions: 1259, turns: 8484, files: 25000, bytes: 96_000_000,
  generatedAt: GEN, updatedAt: GEN, behind: 3, outdated: false, notes: 0, notesBehind: 0, running: null,
};

describe('the store line', () => {
  it('says what the store holds, when it was made and how far behind it is', () => {
    expect(storeLine(base, 'UTC')).toBe('1,259 sessions · 8,484 turns · 96 MB · generated 12 Dec 14:02 · 3 sessions behind');
  });

  it('says when it was last updated, and when it is in step', () => {
    expect(storeLine({ ...base, updatedAt: GEN + 3_600_000, behind: 0 }, 'UTC'))
      .toBe('1,259 sessions · 8,484 turns · 96 MB · updated 12 Dec 15:02 · in step with the records');
  });

  it('counts one of a thing as one', () => {
    expect(storeLine({ ...base, sessions: 1, turns: 1, bytes: 900, behind: 1 }, 'UTC'))
      .toBe('1 session · 1 turn · 900 B · generated 12 Dec 14:02 · 1 session behind');
  });

  it('says there is none, or that the folder holds something else', () => {
    expect(storeLine({ ...base, behind: 1259, outdated: true }, 'UTC'))
      .toBe('1,259 sessions · 8,484 turns · 96 MB · generated 12 Dec 14:02 · written by an earlier Layman: Update rewrites it');
    expect(storeLine({ ...base, exists: false })).toBe('No store yet.');
    // Notes are counted, and those not written yet named apart: the next question writes them.
    expect(storeLine({ ...base, behind: 0, notes: 2 }, 'UTC'))
      .toBe('1,259 sessions · 8,484 turns · 2 notes · 96 MB · generated 12 Dec 14:02 · in step with the records');
    expect(storeLine({ ...base, behind: 0, notes: 2, notesBehind: 1 }, 'UTC'))
      .toBe('1,259 sessions · 8,484 turns · 2 notes · 96 MB · generated 12 Dec 14:02 · 1 note to write at the next question');
    expect(storeLine({ ...base, notesBehind: 1 }, 'UTC'))
      .toBe('1,259 sessions · 8,484 turns · 96 MB · generated 12 Dec 14:02 · 3 sessions behind · 1 note to write at the next question');
    expect(storeLine({ ...base, exists: false, foreign: true })).toMatch(/^This folder holds something else/);
  });
});

describe('progress and results', () => {
  it('counts sessions while an operation runs', () => {
    expect(progressLine({ op: 'generate', done: 412, total: 1259 })).toBe('Generating: 412 of 1,259 sessions');
    expect(progressLine({ op: 'update', done: 0, total: 0 })).toBe('Updating…');
  });

  it('says what an operation did', () => {
    expect(resultLine('generate', { sessions: 906, written: 18821, removed: 0, unchanged: 0 })).toBe('Generated: 906 sessions, 18,821 files.');
    expect(resultLine('update', { sessions: 906, written: 1, removed: 0, unchanged: 18820 })).toBe('Updated: 1 file written, 0 removed, 18,820 unchanged.');
  });

  it('writes a time short and the same in any locale', () => {
    expect(shortTime(GEN, 'UTC')).toBe('12 Dec 14:02');
  });
});

describe('recorded harnesses', () => {
  it('lists those with sessions, in Settings\' order, named as Settings names them', () => {
    expect(recordedHarnesses({ pi: 149, 'open-webui': 88, 'claude-code': 943, other: 2, codex: 0 })).toEqual([
      { id: 'claude-code', label: 'Claude Code', sessions: 943 },
      { id: 'pi', label: 'pi', sessions: 149 },
      { id: 'open-webui', label: 'Open WebUI', sessions: 88 },
      { id: 'other', label: 'other', sessions: 2 },
    ]);
  });
});

describe('silicaLine', () => {
  const base = { url: 'http://127.0.0.1:8787/mcp', reachable: true, within: true, layman: true, error: null, start: 'silica mcp', container: null };
  it('says the service is fit, or why not, with its address', () => {
    expect(silicaLine(base)).toEqual({ ok: true, text: "Silica answers at http://127.0.0.1:8787/mcp, is new enough for scoped search, and serves Layman's store." });
    expect(silicaLine({ ...base, reachable: false, within: false, layman: false, error: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' }))
      .toEqual({ ok: false, text: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' });
    expect(silicaLine({ ...base, within: false, error: 'This Silica is too old for scoped search: update and rebuild it.' }))
      .toEqual({ ok: false, text: 'Silica answers at http://127.0.0.1:8787/mcp, but: This Silica is too old for scoped search: update and rebuild it.' });
  });
});


const v = (level: string, problem?: string): KnowledgeVerdict => ({ level, verified: level === 're-derived' || level === 'unchanged', ...(problem ? { problem } : {}), detail: '', checkedAt: '', cached: false });

describe('the legend', () => {
  it('maps every level Silica returns to a state', () => {
    expect(verdictState({ verdict: v('re-derived'), repaired: false })).toBe('verified');
    expect(verdictState({ verdict: v('re-derived'), repaired: true })).toBe('updated');
    expect(verdictState({ verdict: v('unchanged'), repaired: false })).toBe('unchanged');
    expect(verdictState({ verdict: v('terms-present', 'drifted'), repaired: false })).toBe('terms');
    expect(verdictState({ verdict: v('unverified', 'source-unreachable'), repaired: false })).toBe('unverified');
    expect(verdictState({ verdict: v('unverified', 'not-covered'), repaired: false })).toBe('gap');
    // A note: Silica's attested is the person's word; a note no longer attested has expired.
    expect(verdictState({ verdict: v('attested'), repaired: false })).toBe('note');
    expect(verdictState({ kind: 'note', verdict: v('unverified', 'expired'), repaired: false })).toBe('noteExpired');
    expect(verdictState({ kind: 'turn', verdict: v('unverified', 'expired'), repaired: false })).toBe('unverified');
    // A note's other problems are said as such: renewing would not mend them.
    expect(verdictState({ kind: 'note', verdict: v('unverified', 'no-source'), repaired: false })).toBe('unverified');
    expect(verdictState({ verdict: v('something-new'), repaired: false })).toBe('unverified');
  });
  it('says what each means, the problem in words, and an unknown level as Silica said it', () => {
    expect(stateSentence({ verdict: v('re-derived'), repaired: true })).toBe(KNOWLEDGE_LEGEND.updated.sentence);
    expect(stateSentence({ verdict: v('unverified', 'deadline'), repaired: false })).toBe('The check ran out of time.');
    expect(stateSentence({ verdict: v('unverified', 'new-problem'), repaired: false })).toBe('Silica said: new-problem.');
    expect(stateSentence({ verdict: v('something-new'), repaired: false })).toContain('“something-new”');
    expect(stateSentence({ verdict: v('unverified'), repaired: false })).toBe(KNOWLEDGE_LEGEND.unverified.sentence);
    const until = Date.UTC(2027, 11, 1, 12);
    expect(stateSentence({ kind: 'note', verdict: v('attested'), repaired: false, note: { id: 'n', expiresAt: until, queryId: null } }, 'UTC'))
      .toBe('Something you told Layman, valid until 1 Dec 2027; not checked against a record.');
    expect(stateSentence({ kind: 'note', verdict: v('attested'), repaired: false })).toBe(KNOWLEDGE_LEGEND.note.sentence);
  });
  it('gives every state a word and a glyph of its own', () => {
    const glyphs = KNOWLEDGE_STATES.map((k) => KNOWLEDGE_LEGEND[k].glyph);
    expect(new Set(glyphs).size).toBe(glyphs.length);
    for (const k of KNOWLEDGE_STATES) expect(KNOWLEDGE_LEGEND[k].word).not.toBe('');
  });
});

const st = (kind: KnowledgeStep['kind'], ok: boolean | null, detail = ''): KnowledgeStep => ({ kind, startedAt: 0, ms: ok === null ? null : 1200, ok, detail });
type Q = Pick<KnowledgeQuery, 'status' | 'steps' | 'facts' | 'reanswerOf'>;
const fact = { n: 1 } as KnowledgeQuery['facts'][number];

describe('stepRows', () => {
  it('shows the five steps, the running one and those to come', () => {
    const rows = stepRows({ status: 'running', steps: [st('prepare', true, '1 session refreshed'), st('plan', null)], facts: [], reanswerOf: null } as Q);
    expect(rows.map((r) => [r.label, r.state])).toEqual([['Prepare', 'done'], ['Plan', 'running'], ['Lookup', 'pending'], ['Repair', 'pending'], ['Answer', 'pending']]);
    expect(rows[0].detail).toBe('1 session refreshed');
  });
  it('without a model: plan and answer skipped, saying so', () => {
    const rows = stepRows({ status: 'done', steps: [st('prepare', true), st('lookup', true, '3 facts'), st('repair', true)], facts: [fact], reanswerOf: null } as Q);
    expect(rows[1]).toMatchObject({ state: 'skipped', detail: 'no model set' });
    expect(rows[4]).toMatchObject({ state: 'skipped', detail: 'no model set' });
  });
  it('nothing to search, nothing to answer from, and not reached after a failure', () => {
    const empty = stepRows({ status: 'done', steps: [st('prepare', true), st('lookup', true, 'No turns in this scope'), st('repair', true)], facts: [], reanswerOf: null } as Q);
    expect(empty[1].detail).toBe('nothing to search');
    expect(empty[4].detail).toBe('nothing to answer from');
    const failed = stepRows({ status: 'failed', steps: [st('prepare', true), st('lookup', false, 'Silica is not reachable')], facts: [], reanswerOf: null } as Q);
    expect(failed.map((r) => r.state)).toEqual(['done', 'skipped', 'failed', 'skipped', 'skipped']);
    expect(failed[3].detail).toBe('not reached');
  });
  it('a re-answer ran the answer step alone, the rest reused', () => {
    const rows = stepRows({ status: 'done', steps: [st('answer', true)], facts: [fact], reanswerOf: 'q-1' } as Q);
    expect(rows.map((r) => [r.state, r.detail])).toEqual([
      ['skipped', 'reused from the earlier answer'], ['skipped', 'reused from the earlier answer'],
      ['skipped', 'reused from the earlier answer'], ['skipped', 'reused from the earlier answer'], ['done', ''],
    ]);
  });
  it('a model that did not plan (expansion off) searched the question as asked', () => {
    const rows = stepRows({ status: 'done', steps: [st('prepare', true), st('lookup', true), st('repair', true), st('answer', true)], facts: [fact], reanswerOf: null } as Q);
    expect(rows[1].detail).toBe('searched the question as asked');
  });
});

describe('the order of sources and when', () => {
  it('lists cited facts first, each part by number', () => {
    const f = (n: number, cited: boolean) => ({ n, cited });
    const { cited, rest } = orderedFacts([f(3, false), f(2, true), f(1, false), f(4, true)]);
    expect(cited.map((x) => x.n)).toEqual([2, 4]);
    expect(rest.map((x) => x.n)).toEqual([1, 3]);
  });
  it('says how long ago', () => {
    const now = Date.UTC(2026, 11, 16, 12);
    expect(agoWords(now - 10_000, now)).toBe('just now');
    expect(agoWords(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(agoWords(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(agoWords(now - 86_400_000, now)).toBe('1 day ago');
    expect(agoWords(Date.UTC(2026, 10, 2, 9), now, 'UTC')).toBe('2 Nov');
  });
});

describe('factLabel', () => {
  const turn = (title: string, value: string) => ({ kind: 'turn' as const, key: 'turns/s/p#turn', title, value });
  it('is a turn\'s prompt, with the response\'s first line when the prompt is a short reply', () => {
    expect(factLabel(turn('How should the seedlings be watered?', '\n## Prompt\n\nHow…\n\n## Response\n\nFrom below.')))
      .toBe('How should the seedlings be watered?');
    expect(factLabel(turn('y', '\n## Prompt\n\ny\n\n## Response\n\nDone. Both cards are updated.\nMore.'))).toBe('y → Done. Both cards are updated.');
    expect(factLabel(turn('go on', 'no response heading'))).toBe('go on');
    const body = (prompt: string, response: string) => `\n## Prompt\n\n${prompt}\n\n## Response\n\n${response}\n`;
    expect(factLabel(turn('y', body('y', '## Summary\n\n**Done.** Both cards')))).toBe('y → Summary');
    expect(factLabel(turn('y', body('y', '```bash\nls\n```\n\n- `make` ran')))).toBe('y → make ran');
    expect(factLabel(turn('y', body('y', '_No response recorded._')))).toBe('y');
    // The response is found only right after a one-line prompt, never inside a longer one.
    expect(factLabel(turn('fix:', body('fix:\n## Response\n\npasted', 'Fixed.')))).toBe('fix:');
    expect(factLabel(turn('', ''))).toBe('turns/s/p#turn');
  });
  it('is a session fact\'s field and value, not the session\'s name', () => {
    const f = (field: string, value: string) => ({ kind: 'session' as const, key: `sessions/s#${field}`, title: 'Plant control', value });
    expect(factLabel(f('project', 'ha-plant-control'))).toBe('Project: ha-plant-control');
    expect(factLabel(f('turns', '39'))).toBe('Turns: 39');
    expect(factLabel(f('harness', 'claude-code'))).toBe('Harness: Claude Code');
    expect(factLabel(f('last-active', '2026-06-10T22:05:55.000Z'), 'UTC')).toBe('Last active: 10 Jun 22:05');
    expect(factLabel(f('unknown', 'x'))).toBe('Plant control');
    expect(factLabel(f('project', ''))).toBe('Project: (none)');
    expect(factLabel(f('folder', '~/infra/alpha'))).toBe('Folder: ~/infra/alpha');
    expect(sessionField(f('unknown', 'x'))).toBeNull();
    expect(sessionField({ kind: 'turn', key: 'turns/s/p#turn', value: 'x' })).toBeNull();
  });
});
