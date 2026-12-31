import { afterEach, describe, expect, it, vi } from 'vitest';
import { keptWords, missedInRebuild, missedWords, runRecovery, sizeNote, syncWarning } from './db-recovery.js';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('words', () => {
  it('says what a rebuild could not bring over, and nothing when it brought all', () => {
    const last = { op: 'rebuild', at: 1, file: 'f', counts: null } as const;
    expect(missedInRebuild(last)).toBeNull();
    expect(missedInRebuild({ ...last, missed: { rows: 0, atLeast: false } })).toBeNull();
    expect(missedInRebuild({ ...last, missed: { rows: 1, atLeast: false } })).toMatch(/^1 change recorded .* is not in it\.$/);
    expect(missedInRebuild({ ...last, missed: { rows: 3, atLeast: true } })).toMatch(/^At least 3 changes .* are not in it\.$/);
    expect(missedInRebuild({ ...last, missed: { rows: 0, atLeast: true } })).toMatch(/^Some of what/);
  });

  it('counts what was missed and what was kept', () => {
    expect(missedWords(0)).not.toMatch(/so far/);
    expect(missedWords(1)).toMatch(/: 1 event so far\.$/);
    const last = { op: 'undo', at: 1, file: 'f' } as const;
    expect(keptWords({ ...last, counts: { sessions: 1, events: 1200 } })).toBe(`1 session and ${(1200).toLocaleString()} events`);
    expect(keptWords({ ...last, counts: null })).toBe('what was recorded in between');
    expect(sizeNote(null)).toBe('');
    expect(sizeNote(750_000_000)).toBe(' (750 MB)');
  });

  it('warns of sync where starting empty reaches other machines', () => {
    expect(syncWarning('central')).toMatch(/Re-send everything/);
    expect(syncWarning('remote')).toMatch(/twice/);
    expect(syncWarning('standalone')).toBeNull();
  });
});

describe('runRecovery', () => {
  it('waits, through the gap, for the server after the one that answered', async () => {
    vi.useFakeTimers();
    const answers: Array<() => Promise<Response>> = [
      async () => reply(202, { instance: 3 }),
      async () => reply(200, { instance: 3, busy: true }),
      async () => { throw new TypeError('fetch failed'); },
      async () => reply(200, { instance: 4, busy: true }),
      async () => reply(200, { instance: 4, busy: false, mode: 'running' }),
    ];
    const fetch = vi.fn(() => answers.shift()!());
    vi.stubGlobal('fetch', fetch);
    const done = runRecovery('start-empty');
    await vi.runAllTimersAsync();
    expect(await done).toMatchObject({ instance: 4, mode: 'running' });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('waits for as long as the server says it is at work, and gives up on one that is gone', async () => {
    vi.useFakeTimers();
    let asked = 0;
    vi.stubGlobal('fetch', async () => {
      asked++;
      if (asked === 1) return reply(202, { instance: 1 });
      if (asked < 1000) return reply(200, { instance: 1, busy: true });
      throw new TypeError('fetch failed');
    });
    const done = expect(runRecovery('restore', 'a.db')).rejects.toThrow(/did not come back/);
    await vi.runAllTimersAsync();
    await done;
    expect(asked).toBeGreaterThan(1200);
  });

  it('gives the server\'s reason when it refuses', async () => {
    vi.stubGlobal('fetch', async () => reply(409, { error: 'There is nothing to undo.' }));
    await expect(runRecovery('undo')).rejects.toThrow('There is nothing to undo.');
  });
});
