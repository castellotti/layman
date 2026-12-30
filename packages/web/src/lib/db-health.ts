/** What the database's last check means, in words: the one place the banner and Settings take them from. */
import type { DbHealth } from './ws-protocol.js';

export interface DbHealthWords {
  tone: 'ok' | 'warn' | 'error' | 'text-faint';
  title: string;
  /** One or two sentences: what happened to the records, and what to do. */
  text: string;
}

export function dbHealthWords(h: DbHealth): DbHealthWords {
  switch (h.state) {
    case 'unchecked':
      return { tone: 'text-faint', title: 'Not checked yet', text: '' };
    case 'ok':
      return { tone: 'ok', title: 'No damage found', text: '' };
    case 'repaired': {
      const n = h.indexes.length;
      const m = h.missingRows;
      const lost = m === 0
        ? 'No records were removed.'
        : `${m === 1 ? 'One row' : `${m} rows`} listed there ${m === 1 ? 'was' : 'were'} already missing from the data, so some history may be lost.`;
      return {
        tone: 'warn',
        title: 'Layman repaired its database',
        text: `${n === 1 ? 'An index' : `${n} indexes`} no longer matched the recorded data and ${n === 1 ? 'was' : 'were'} rebuilt from it. ${lost}`,
      };
    }
    case 'damaged':
      return {
        tone: 'error',
        title: 'Layman\'s database is damaged',
        text: `${h.detail ?? ''} Some history may be missing, and new events may not be recorded. The steps to recover it are in docs/development.md, under “The database”.`.trim(),
      };
  }
}

/** The banner asks for attention only for a repair or damage the user has not closed. */
export function showDbBanner(h: DbHealth | null): h is DbHealth {
  return h !== null && !h.dismissed && (h.state === 'repaired' || h.state === 'damaged');
}
