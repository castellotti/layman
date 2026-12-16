import { describe, expect, it } from 'vitest';
import { progressLine, recordedHarnesses, resultLine, shortTime, silicaLine, storeLine, type StoreStatus } from './knowledge-format.js';

const GEN = Date.UTC(2026, 11, 12, 14, 2);
const base: StoreStatus = {
  dir: '~/.local/share/layman/silica/store', exists: true, foreign: false,
  sessions: 1259, turns: 8484, files: 25000, bytes: 96_000_000,
  generatedAt: GEN, updatedAt: GEN, behind: 3, running: null,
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
    expect(storeLine({ ...base, exists: false })).toBe('No store yet.');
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
  const base = { url: 'http://127.0.0.1:8787/mcp', reachable: true, within: true, layman: true, error: null, start: 'silica mcp' };
  it('says the service is fit, or why not, with its address', () => {
    expect(silicaLine(base)).toEqual({ ok: true, text: "Silica answers at http://127.0.0.1:8787/mcp, is new enough for scoped search, and serves Layman's store." });
    expect(silicaLine({ ...base, reachable: false, within: false, layman: false, error: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' }))
      .toEqual({ ok: false, text: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' });
    expect(silicaLine({ ...base, within: false, error: 'This Silica is too old for scoped search: update and rebuild it.' }))
      .toEqual({ ok: false, text: 'Silica answers at http://127.0.0.1:8787/mcp, but: This Silica is too old for scoped search: update and rebuild it.' });
  });
});
