import { describe, expect, it } from 'vitest';
import { MAX_PREFIXES, sessionsInScope, thoroughRefusal, withinFor, type KnowledgeScope } from './scope.js';
import type { Manifest, ManifestSession } from './store-files.js';

const turn = (id: string, at: number, extra: { interim?: boolean; tools?: boolean } = {}) =>
  ({ id, file: id, at, title: id, interim: extra.interim ?? false, tools: extra.tools ?? false });

const session = (dir: string, turns: ManifestSession['turns']): ManifestSession =>
  ({ dir, title: dir, description: '', turns, lastSeen: 0, events: 0, name: '', host: '' });

const manifest = (sessions: Record<string, ManifestSession>): Manifest =>
  ({ v: 1, generatedAt: 0, updatedAt: 0, settings: { harnesses: {}, includeRemoteHosts: false }, baseUrl: '', files: 0, bytes: 0, sessions });

const store = manifest({
  a: session('a', [turn('a1', 100, { interim: true }), turn('a2', 200, { tools: true })]),
  b: session('b', [turn('b1', 300), turn('b2', 400, { interim: true, tools: true })]),
  'Odd/Id': session('odd_id-12345678', [turn('o1', 500)]),
  empty: session('empty', []),
});

const scope = (s: Partial<KnowledgeScope> = {}): KnowledgeScope => ({ sessions: null, from: null, to: null, interim: false, tools: false, ...s });

describe('withinFor', () => {
  it('names the bare folders for every session at every time', () => {
    expect(withinFor(scope(), store)).toEqual({
      turns: ['turns/'], sessions: ['sessions/'], sessionCount: 3, turnCount: 5, missing: 0, tooWide: false,
    });
  });

  it('adds the messages and tools folders when asked for', () => {
    expect(withinFor(scope({ interim: true, tools: true }), store).turns).toEqual(['turns/', 'interim/', 'tools/']);
  });

  it('names one folder per chosen session, by its store name', () => {
    expect(withinFor(scope({ sessions: ['b', 'Odd/Id'] }), store)).toEqual({
      turns: ['turns/b/', 'turns/odd_id-12345678/'],
      sessions: ['sessions/b', 'sessions/odd_id-12345678'],
      sessionCount: 2, turnCount: 3, missing: 0, tooWide: false,
    });
  });

  it('asks for messages and tools only where a chosen session has them', () => {
    expect(withinFor(scope({ sessions: ['a', 'Odd/Id'], interim: true, tools: true }), store).turns)
      .toEqual(['turns/a/', 'interim/a/', 'tools/a/', 'turns/odd_id-12345678/']);
  });

  it('names a whole session by its folder when the range holds all its turns', () => {
    const r = withinFor(scope({ from: 50, to: 250 }), store);
    expect(r.turns).toEqual(['turns/a/']);
    expect(r.sessions).toEqual(['sessions/a']);
    expect([r.sessionCount, r.turnCount]).toEqual([1, 2]);
  });

  it('names single turns when the range cuts a session, with their messages and tools', () => {
    const r = withinFor(scope({ from: 150, to: 350, interim: true, tools: true }), store);
    expect(r.turns).toEqual(['turns/a/a2', 'tools/a/a2', 'turns/b/b1']);
    expect(r.sessions).toEqual(['sessions/a', 'sessions/b']);
    expect([r.sessionCount, r.turnCount]).toEqual([2, 2]);
  });

  it('reads an open end as now', () => {
    expect(withinFor(scope({ from: 450 }), store).turns).toEqual(['turns/odd_id-12345678/']);
    expect(withinFor(scope({ to: 150 }), store).turns).toEqual(['turns/a/a1']);
  });

  it('ends a range before its end: a day picked in the Calendar ends at the next midnight, which is the next day', () => {
    expect(withinFor(scope({ from: 100, to: 200 }), store).turns).toEqual(['turns/a/a1']);
  });

  it('counts a chosen session the store does not hold as missing, and searches nothing for an empty scope', () => {
    expect(withinFor(scope({ sessions: ['nope', 'empty'] }), store)).toEqual({
      turns: [], sessions: [], sessionCount: 0, turnCount: 0, missing: 1, tooWide: false,
    });
    expect(withinFor(scope(), manifest({})).turns).toEqual([]);
  });

  it(`is too wide past ${MAX_PREFIXES} prefixes in one lookup`, () => {
    const many = manifest(Object.fromEntries(Array.from({ length: MAX_PREFIXES + 1 }, (_, i) => [`s${i}`, session(`s${i}`, [turn('t', 1), turn('u', 2)])])));
    const ids = Object.keys(many.sessions);
    expect(withinFor(scope({ sessions: ids.slice(0, MAX_PREFIXES) }), many).tooWide).toBe(false);
    expect(withinFor(scope({ sessions: ids }), many).tooWide).toBe(true);
    // A range that cuts every session names a turn of each.
    expect(withinFor(scope({ from: 2 }), many)).toMatchObject({ turnCount: MAX_PREFIXES + 1, tooWide: true });
  });
});

describe('a Thorough scope', () => {
  it('lists the sessions with a turn in it, newest first by their latest turn in it', () => {
    expect(sessionsInScope(scope(), store)).toEqual(['Odd/Id', 'b', 'a']);
    // A range moves the order to the turns inside it; a session without one is left out.
    expect(sessionsInScope(scope({ to: 350 }), store)).toEqual(['b', 'a']);
    expect(sessionsInScope(scope({ sessions: ['a', 'missing', 'empty', 'a'] }), store)).toEqual(['a']);
    // Its count is withinFor's.
    for (const s of [scope(), scope({ to: 350 }), scope({ sessions: ['a', 'b'] })]) {
      expect(sessionsInScope(s, store)).toHaveLength(withinFor(s, store).sessionCount);
    }
  });

  it('is refused past the setting, saying how far to narrow it', () => {
    expect(thoroughRefusal(40, 40)).toBeNull();
    expect(thoroughRefusal(41, 40)).toBe('Thorough reads each session in turn: narrow the scope to 40 sessions or fewer.');
  });
});
