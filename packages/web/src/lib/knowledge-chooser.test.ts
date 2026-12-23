import { describe, expect, it } from 'vitest';
import type { RecordedSession } from './types.js';
import { applied, chooserRows, filterWords, folderForEnter, folderMatches, type ChooserFilters, folderTree, hiddenTicked, selectAll, shownSessions, underFolder, usedIds } from './knowledge-chooser.js';

const row = (id: string, agentType = 'claude-code', cwd = `/home/u/infra/${id}`, sessionName?: string): RecordedSession =>
  ({ sessionId: id, agentType, cwd, sessionName, startedAt: 0, lastSeen: 0 });
const ALL = [row('alpha'), row('beta', 'pi'), row('gamma', 'codex', '/home/u/garden', 'Garden notes')];
const none: ChooserFilters = { query: '', harness: null, folder: null };

describe('shownSessions', () => {
  it('filters by harness and by a case-blind search of name, folder and id', () => {
    expect(shownSessions(ALL, none)).toHaveLength(3);
    expect(shownSessions(ALL, { query: '', harness: 'pi', folder: null }).map((s) => s.sessionId)).toEqual(['beta']);
    expect(shownSessions(ALL, { query: 'GARDEN', harness: null, folder: null }).map((s) => s.sessionId)).toEqual(['gamma']);
    expect(shownSessions(ALL, { query: ' infra ', harness: null, folder: null }).map((s) => s.sessionId)).toEqual(['alpha', 'beta']);
    expect(shownSessions(ALL, { query: 'infra', harness: 'codex', folder: null })).toEqual([]);
  });
});

describe('applied', () => {
  it('none ticked and shown: none (the button is disabled)', () => {
    expect(applied(new Set(), ALL, 3)).toBe('none');
    // Ticked but hidden by the search: still none.
    expect(applied(new Set(['alpha']), shownSessions(ALL, { query: 'garden', harness: null, folder: null }), 3)).toBe('none');
  });
  it('one, or several: the ticked rows that are shown', () => {
    expect(applied(new Set(['beta']), ALL, 3)).toEqual(['beta']);
    expect(applied(new Set(['alpha', 'gamma']), ALL, 3)).toEqual(['alpha', 'gamma']);
  });
  it('a ticked row the search hides is not used, and is counted as hidden', () => {
    const shown = shownSessions(ALL, { query: 'infra', harness: null, folder: null });
    const ticked = new Set(['alpha', 'gamma']);
    expect(applied(ticked, shown, 3)).toEqual(['alpha']);
    expect(hiddenTicked(ticked, shown, ALL)).toBe(1);
    expect(hiddenTicked(ticked, ALL, ALL)).toBe(0);
    // An id that is no row at all is not "hidden by the search".
    expect(hiddenTicked(new Set(['nowhere']), ALL, ALL)).toBe(0);
  });
  it('every recorded session ticked and shown is all sessions, never the list', () => {
    expect(applied(new Set(['alpha', 'beta', 'gamma']), ALL, 3)).toBeNull();
    // All shown ticked, but a filter hides one: the list.
    const shown = shownSessions(ALL, { query: 'infra', harness: null, folder: null });
    expect(applied(new Set(['alpha', 'beta', 'gamma']), shown, 3)).toEqual(['alpha', 'beta']);
  });
});

describe('chooserRows', () => {
  it('adds a chosen session the recorded list does not hold, from the live list, first', () => {
    const live = [{ sessionId: 'live-1', cwd: '/home/u/infra/delta', agentType: 'pi', lastSeen: 9, sessionName: 'Delta' }];
    const { rows, unrecorded } = chooserRows(ALL, ['beta', 'live-1', 'gone'], live);
    expect(rows.map((s) => s.sessionId)).toEqual(['live-1', 'gone', 'alpha', 'beta', 'gamma']);
    expect([...unrecorded]).toEqual(['live-1', 'gone']);
    expect(rows[0]).toMatchObject({ agentType: 'pi', sessionName: 'Delta' });
    // It is shown, so it is used and never counted as hidden.
    const ticked = new Set(['beta', 'live-1']);
    expect(applied(ticked, rows, rows.length)).toEqual(['live-1', 'beta']);
    expect(hiddenTicked(ticked, rows, rows)).toBe(0);
    expect(chooserRows(ALL, null, live).rows).toHaveLength(3);
  });
});

describe('selectAll', () => {
  it('ticks every shown row, past the rows drawn, and keeps what was ticked', () => {
    const many = Array.from({ length: 450 }, (_, i) => row(`s${i}`, i % 2 ? 'pi' : 'codex'));
    const shown = shownSessions(many, { query: '', harness: 'pi', folder: null });
    const ticked = selectAll(new Set(['s0']), shown);
    expect(ticked.size).toBe(226);
    expect(usedIds(ticked, shown)).toHaveLength(225);
    expect(ticked.has('s449')).toBe(true);
    expect(applied(selectAll(new Set(), many), many, 450)).toBeNull();
  });
});

describe('folders', () => {
  it('a folder holds itself and what lies under it, on whole segments', () => {
    expect(underFolder('~/infra/alpha', '~/infra')).toBe(true);
    expect(underFolder('~/infra', '~/infra')).toBe(true);
    expect(underFolder('~/infrastructure', '~/infra')).toBe(false);
    expect(underFolder('~/infra/alpha', '~/infra/')).toBe(true);
    expect(underFolder('~/infra/alpha', '~\\infra')).toBe(true);
    expect(underFolder('~/infra/alpha', '~')).toBe(true);
    expect(underFolder('/srv/infra', '~')).toBe(false);
    expect(underFolder('D:/infra/alpha', 'D:\\infra')).toBe(true);
    expect(underFolder('/work', '/')).toBe(true);
    expect(underFolder('', '~')).toBe(false);
    expect(underFolder('', '')).toBe(true);
  });

  it('lists every folder and its ancestors with their sessions, sorted by path', () => {
    const sessions = [
      { cwd: '/Users/ann/infra/alpha' }, { cwd: '~/infra/beta/' }, { cwd: '~/infra/beta' }, { cwd: '~/infrastructure' },
      { cwd: '/work' }, { cwd: 'C:\\Users\\ann\\infra\\alpha' }, { cwd: 'D:\\data' }, { cwd: '' }, { cwd: '~' },
    ];
    expect(folderTree(sessions)).toEqual([
      { folder: '/work', sessions: 1 },
      { folder: 'D:/data', sessions: 1 },
      { folder: '~', sessions: 5 },
      { folder: '~/infra', sessions: 4 },
      { folder: '~/infra/alpha', sessions: 2 },
      { folder: '~/infra/beta', sessions: 2 },
      { folder: '~/infrastructure', sessions: 1 },
    ]);
  });

  it('filters by folder together with the search and the harness', () => {
    const rows = [row('alpha'), row('beta', 'pi'), row('alpha2', 'pi', '/home/u/infrastructure/alpha2'), row('gamma', 'codex', '/home/u/garden')];
    const ids = (f: Partial<ChooserFilters>) => shownSessions(rows, { ...none, ...f }).map((s) => s.sessionId);
    expect(ids({ folder: '~/infra' })).toEqual(['alpha', 'beta']);
    expect(ids({ folder: '~/infra', harness: 'pi' })).toEqual(['beta']);
    expect(ids({ folder: '~/infra', query: 'alp' })).toEqual(['alpha']);
    expect(ids({ folder: '~' })).toHaveLength(4);
    // Select all then ticks exactly what the three show, and Use these applies them.
    const shown = shownSessions(rows, { ...none, folder: '~/infra' });
    expect(applied(selectAll(new Set(), shown), shown, rows.length)).toEqual(['alpha', 'beta']);
  });

  it('Enter chooses the folder typed exactly, else the first holding it, and nothing for no text', () => {
    const folders = [{ folder: '~/Infra', sessions: 1 }, { folder: '~/infra', sessions: 2 }, { folder: '~/infra/alpha', sessions: 1 }];
    expect(folderForEnter(folders, '~/infra')).toBe('~/infra');
    expect(folderForEnter(folders, ' ~/infra/ ')).toBe('~/infra');
    expect(folderForEnter(folders, 'alp')).toBe('~/infra/alpha');
    expect(folderForEnter(folders, 'INFRA')).toBe('~/Infra');
    expect(folderForEnter(folders, '')).toBeNull();
    expect(folderForEnter(folders, 'nowhere')).toBeNull();
    expect(folderMatches(folders, 'ALPHA')).toEqual([{ folder: '~/infra/alpha', sessions: 1 }]);
    expect(folderMatches(folders, ' ')).toHaveLength(3);
  });

  it('names the filters that hide ticked rows', () => {
    expect(filterWords(none)).toBe('filters');
    expect(filterWords({ ...none, query: 'x' })).toBe('search');
    expect(filterWords({ ...none, folder: '~/infra' })).toBe('folder');
    expect(filterWords({ query: 'x', harness: 'pi', folder: null })).toBe('search and harness');
    expect(filterWords({ query: 'x', harness: 'pi', folder: '~' })).toBe('search, harness and folder');
  });
});
