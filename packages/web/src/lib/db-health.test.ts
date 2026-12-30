import { describe, expect, it } from 'vitest';
import { dbHealthWords, showDbBanner } from './db-health.js';
import type { DbHealth } from './ws-protocol.js';

const health = (h: Partial<DbHealth>): DbHealth => ({
  state: 'ok', checkedAt: 1, problems: [], indexes: [], missingRows: 0, backup: null, detail: null, dismissed: false, ...h,
});

describe('database health in words', () => {
  it('shows the banner only for a repair or damage that was not closed', () => {
    expect(showDbBanner(null)).toBe(false);
    expect(showDbBanner(health({}))).toBe(false);
    expect(showDbBanner(health({ state: 'unchecked' }))).toBe(false);
    expect(showDbBanner(health({ state: 'repaired' }))).toBe(true);
    expect(showDbBanner(health({ state: 'damaged' }))).toBe(true);
    expect(showDbBanner(health({ state: 'damaged', dismissed: true }))).toBe(false);
  });

  it('says how many indexes were rebuilt, and why damage was left alone', () => {
    expect(dbHealthWords(health({ state: 'repaired', indexes: ['a'] })).text).toMatch(/^An index .* was rebuilt/);
    expect(dbHealthWords(health({ state: 'repaired', indexes: ['a', 'b'] })).text).toMatch(/^2 indexes .* were rebuilt/);
    expect(dbHealthWords(health({ state: 'repaired', indexes: ['a'] })).text).toContain('No records were removed');
    expect(dbHealthWords(health({ state: 'repaired', indexes: ['a'], missingRows: 2 })).text).toMatch(/2 rows .* may be lost/);
    expect(dbHealthWords(health({ state: 'damaged', detail: 'Because.' })).text).toMatch(/^Because\. /);
  });
});
