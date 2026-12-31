/** Rebuilding a damaged database from what can still be read: the calls, and what the result means, in words. */
import type { BackupKind } from './db-backups.js';
import { TWICE, dbCall, plural, type DbRecoveryStatus } from './db-recovery.js';

/** Mirrors packages/server/src/db/swap.ts. */
export interface Lost {
  rows: number;
  /** There may be more: nothing readable lists what was there. */
  atLeast: boolean;
}

/** Mirrors packages/server/src/db/rebuild-process.ts. */
export interface RebuildResult {
  counts: { sessions: number; events: number };
  /** Of those, from the backup. */
  fromBackup: { sessions: number; events: number };
  lost: { sessions: Lost; events: Lost; other: Lost };
}

/** Mirrors `RebuildStatus` in packages/server/src/db/rebuild.ts. */
export interface RebuildStatus {
  state: 'idle' | 'running' | 'ready' | 'failed';
  stage: 'copying' | 'reading' | 'filling' | 'checking' | null;
  done: number;
  result: RebuildResult | null;
  backup: { at: number; kind: BackupKind } | null;
  at: number | null;
  error: string | null;
}

export function stageWords({ stage, done }: Pick<RebuildStatus, 'stage' | 'done'>): string {
  switch (stage) {
    case 'reading': return `Reading every page: ${Math.floor(done * 100)}%`;
    case 'filling': return 'Comparing with what was there…';
    case 'checking': return 'Checking the new database…';
    default: return 'Making a copy to read…';
  }
}

/** What would be kept, first. */
export const savedWords = ({ counts }: RebuildResult): string => `${plural(counts.sessions, 'session')} and ${plural(counts.events, 'event')} can be kept.`;

/** What the backup added, or null. */
export function filledWords({ result, backup }: Pick<RebuildStatus, 'result' | 'backup'>): string | null {
  if (!result) return null;
  if (!backup) return 'No backup was used to fill gaps: there is none from after the database was last replaced.';
  const { sessions, events } = result.fromBackup;
  const total = sessions + events;
  if (total === 0) return null;
  const parts = [events > 0 && plural(events, 'event'), sessions > 0 && plural(sessions, 'session')].filter(Boolean);
  return `${parts.join(' and ')} of these ${total === 1 ? 'comes' : 'come'} from the backup of ${new Date(backup.at).toLocaleString()}, because ${total === 1 ? 'it' : 'they'} could not be read here.`;
}

export const lostAnything = ({ lost }: RebuildResult): boolean => Object.values(lost).some((l) => l.rows > 0 || l.atLeast);

/** What would be gone for good. */
export function lostWords({ lost }: RebuildResult): string {
  const { sessions, events, other } = lost;
  const known = [
    events.rows > 0 && plural(events.rows, 'event'),
    sessions.rows > 0 && `the name and folder of ${plural(sessions.rows, 'session')}`,
    other.rows > 0 && plural(other.rows, 'other record'),
  ].filter((w): w is string => w !== false);
  const unsure = [sessions, events, other].some((l) => l.atLeast);
  if (known.length === 0) {
    return unsure ? 'How much is lost cannot be told: the parts of the file that would say so are damaged too.' : 'Nothing is lost.';
  }
  const list = known.length === 1 ? known[0] : `${known.slice(0, -1).join(', ')} and ${known.at(-1)}`;
  return `${unsure ? 'At least ' : ''}${list} cannot be read any more.`.replace(/^./, (c) => c.toUpperCase());
}

/** What a rebuild means for the other machines of a multi-host sync, when it lacks something. */
export function rebuildSyncWarning(role: DbRecoveryStatus['syncRole'], result: RebuildResult): string | null {
  if (role === 'standalone') return null;
  if (role === 'remote') return `The central machine keeps what it already has. ${TWICE}`;
  return lostAnything(result)
    ? 'This machine is the central one of a multi-host sync. Use “Re-send everything” on each of the others afterwards, or what is lost here stays missing.'
    : null;
}

export const fetchRebuild = (signal?: AbortSignal) => dbCall<RebuildStatus>('/rebuild', { signal });
export const startRebuild = () => dbCall<RebuildStatus>('/rebuild', { method: 'POST' });
export const discardRebuild = () => dbCall<RebuildStatus>('/rebuild', { method: 'DELETE' });

/** Read sessions Layman holds nothing of from the agents' transcripts. Never adds to one it has, which could store events twice. */
export async function importMissingSessions(): Promise<{ discovered: number; totalEvents: number }> {
  const res = await fetch('/api/import/history', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ missingOnly: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json() as { discovered: number; totalEvents: number };
}
