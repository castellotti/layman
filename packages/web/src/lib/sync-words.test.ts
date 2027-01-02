import { describe, expect, it } from 'vitest';
import { startedOverWords } from './sync-words.js';
import type { PullStatus } from './types.js';

const pull = (restartedAt: number | null): PullStatus =>
  ({ enabled: true, state: 'idle', pullAckedSeq: null, snapshotKind: null, lastSuccessAt: null, lastError: null, restartedAt });

describe('startedOverWords', () => {
  it('names each direction that started over', () => {
    expect(startedOverWords({ restartedAt: null })).toBeNull();
    expect(startedOverWords({ restartedAt: null, pull: pull(null) })).toBeNull();
    expect(startedOverWords({ restartedAt: 1 })).toMatch(/sends its history again/);
    expect(startedOverWords({ restartedAt: null, pull: pull(1) })).toMatch(/machine downloads the mirror again/);
    expect(startedOverWords({ restartedAt: 1, pull: pull(1) })).toMatch(/sends its history and downloads the mirror again/);
  });
});
