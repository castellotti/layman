import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteWords, eventsSince, fileWords, removeBackup, restoreSyncWarning, restoreWords, totalBytes, type DatabaseFile } from './db-backups.js';

const file = (over: Partial<DatabaseFile> = {}): DatabaseFile => ({
  name: 'layman-a.db', kind: 'scheduled', at: 0, bytes: 750_000_000, restorable: true, undo: false, counts: null, ...over,
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('words', () => {
  it('says what a kept database is', () => {
    expect(fileWords(file())).toMatch(/ · 750 MB$/);
    expect(fileWords(file({ counts: { sessions: 1, events: 2 } }))).toMatch(/ · 1 session, 2 events$/);
    expect(totalBytes([file(), file()])).toBe(1_500_000_000);
  });

  it('warns before the last way back is deleted', () => {
    const damaged = file({ kind: 'damaged', restorable: false });
    expect(deleteWords(file({ undo: true }), [file()])).toMatch(/^Undo/);
    expect(deleteWords(file(), [file(), damaged])).toMatch(/only one/);
    expect(deleteWords(file(), [file(), file()])).not.toMatch(/only one/);
    expect(deleteWords(damaged, [file(), damaged])).not.toMatch(/only one/);
  });

  it('says what a restore leaves out', () => {
    expect(restoreWords(0)).toMatch(/^No event was recorded since, but bookmarks/);
    expect(restoreWords(1)).toMatch(/^1 event recorded since is not in it\./);
    expect(restoreWords(20)).toMatch(/^20 events recorded since are not in it\./);
    expect(restoreWords(null)).toMatch(/^What was recorded since/);
    expect(restoreSyncWarning('standalone')).toBeNull();
    expect(restoreSyncWarning('central')).toMatch(/Re-send everything/);
    expect(restoreSyncWarning('central')).not.toMatch(/tokens/);
    expect(restoreSyncWarning('central', true)).toMatch(/revoke again/);
    expect(restoreSyncWarning('remote')).toMatch(/twice/);
  });
});

describe('the calls', () => {
  it('name the file, and pass on why the server refused', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('{"events":3}'))
      .mockResolvedValueOnce(new Response('{"error":"busy"}', { status: 409 }));
    vi.stubGlobal('fetch', fetch);
    expect(await eventsSince('a b.db')).toBe(3);
    expect(fetch.mock.calls[0][0]).toBe('/api/db/backups/a%20b.db/since');
    await expect(removeBackup('x.db')).rejects.toThrow('busy');
  });
});
