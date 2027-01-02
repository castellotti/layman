import { describe, expect, it } from 'vitest';
import { filledWords, lostAnything, lostWords, rebuildSyncWarning, savedWords, stageWords, type RebuildResult } from './db-rebuild.js';

const none = { rows: 0, atLeast: false };
const result = (lost: Partial<RebuildResult['lost']> = {}, fromBackup = { sessions: 0, events: 0 }): RebuildResult => ({
  counts: { sessions: 12, events: 3400 }, fromBackup, lost: { sessions: none, events: none, other: none, ...lost },
});
const backup = { at: 0, kind: 'scheduled' as const };

describe('what a rebuild means', () => {
  it('says what is kept and lost, and never promises what it cannot know', () => {
    expect(savedWords(result())).toMatch(/^12 sessions and 3.400 events can be kept\.$/);
    expect(lostWords(result())).toBe('Nothing is lost.');
    expect(lostAnything(result())).toBe(false);
    expect(lostWords(result({ events: { rows: 1, atLeast: false } }))).toBe('1 event cannot be read any more.');
    expect(lostWords(result({ sessions: { rows: 2, atLeast: false } }))).toBe('The name and folder of 2 sessions cannot be read any more.');
    expect(lostWords(result({ events: { rows: 5, atLeast: true }, other: { rows: 1, atLeast: false } }))).toBe('At least 5 events and 1 other record cannot be read any more.');
    expect(lostWords(result({ events: { rows: 0, atLeast: true } }))).toMatch(/^How much is lost cannot be told/);
    expect(lostAnything(result({ events: { rows: 0, atLeast: true } }))).toBe(true);
  });

  it('says what came from a backup', () => {
    expect(filledWords({ result: result(), backup })).toBeNull();
    expect(filledWords({ result: result(), backup: null })).toMatch(/^No backup was used/);
    expect(filledWords({ result: result({}, { sessions: 0, events: 1 }), backup })).toMatch(/^1 event of these comes from the backup of .*, because it could/);
    expect(filledWords({ result: result({}, { sessions: 2, events: 90 }), backup })).toMatch(/^90 events and 2 sessions of these come from/);
  });

  it('warns a sync only of what concerns it', () => {
    const lossy = result({ events: { rows: 5, atLeast: false } });
    expect(rebuildSyncWarning('standalone', lossy)).toBeNull();
    expect(rebuildSyncWarning('central', result())).toBeNull();
    expect(rebuildSyncWarning('central', lossy)).toMatch(/by themselves/);
    expect(rebuildSyncWarning('remote', lossy)).toMatch(/everything to the central one again.*twice/);
  });

  it('says how far it is', () => {
    expect(stageWords({ stage: 'reading', done: 0.429 })).toBe('Reading every page: 42%');
    expect(stageWords({ stage: 'copying', done: 0 })).toMatch(/copy/);
  });
});
