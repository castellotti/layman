/** Recovering a database that cannot be opened: the server's status, the calls, and the words. */
import { formatBytes } from './net-format.js';

export type RecoveryAction = 'start-empty' | 'restore' | 'rebuild' | 'undo' | 'retry';

/** Mirrors `DbRecoveryStatus` in packages/server/src/db/recovery-routes.ts. */
export interface DbRecoveryStatus {
  mode: 'running' | 'recovery';
  /** Changes when an action is over. */
  instance: number;
  busy: boolean;
  /** Why the database could not be opened. */
  error: string | null;
  /** The file itself is wrong, rather than locked or not readable. */
  damaged: boolean;
  /** Why the last action did not happen. */
  actionError: string | null;
  missedHooks: number;
  file: string;
  bytes: number | null;
  syncRole: 'standalone' | 'central' | 'remote';
  undo: { file: string; bytes: number | null; at: number } | null;
  last: { op: 'start-empty' | 'restore' | 'rebuild' | 'undo'; at: number; file: string; counts: { sessions: number; events: number } | null; missed?: { rows: number; atLeast: boolean } | null } | null;
}

export const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

/** The size in brackets, or nothing when the file is not there. */
export const sizeNote = (bytes: number | null): string => (bytes === null ? '' : ` (${formatBytes(bytes)})`);

/** While a change is made. */
export const workingWords = (action: RecoveryAction): string =>
  (action === 'restore' ? 'Checking the backup, then restarting Layman…' : 'Restarting Layman…');

/** What is not recorded while the recovery screen is up. */
export function missedWords(n: number): string {
  return n === 0
    ? 'Your agents carry on as usual, but nothing they do is recorded until this is settled.'
    : `Your agents carry on as usual, but nothing they do is recorded until this is settled: ${plural(n, 'event')} so far.`;
}

/** What the database that a restore or an Undo set aside held. */
export function keptWords(last: NonNullable<DbRecoveryStatus['last']>): string {
  return last.counts ? `${plural(last.counts.sessions, 'session')} and ${plural(last.counts.events, 'event')}` : 'what was recorded in between';
}

/** What was recorded while a rebuild was made and is not in it, or null when all of it is. */
export function missedInRebuild(last: NonNullable<DbRecoveryStatus['last']>): string | null {
  const { missed } = last;
  if (!missed || (missed.rows === 0 && !missed.atLeast)) return null;
  return missed.rows === 0
    ? 'Some of what was recorded while the database was being rebuilt could not be read, and is not in it.'
    : `${missed.atLeast ? 'At least ' : ''}${plural(missed.rows, 'change')} recorded while the database was being rebuilt could not be read, and ${missed.rows === 1 && !missed.atLeast ? 'is' : 'are'} not in it.`;
}

/** For a sync remote whose database was replaced: central knows those events by other ids than a transcript gives them. */
export const TWICE = 'Afterwards do not use “Import session history” or recording recovery’s “Scan now” here: both read old transcripts, and would store events there twice.';

/** What the other machines of a multi-host sync do when the central one gets another database. */
export const STARTS_OVER = 'The other machines notice it, and send everything again by themselves (and download it again, if they mirror). '
  + 'One with an older Layman does not: use “Re-send everything” on it, and “Re-download mirror” if it mirrors.';

/** What starting empty does to sync, which a database's loss reaches on other machines too. */
export function syncWarning(role: DbRecoveryStatus['syncRole']): string | null {
  if (role === 'standalone') return null;
  if (role === 'remote') {
    return 'This machine sends its history to a central one, which keeps what it has. But a session that goes on after this replaces '
      + 'its earlier start time, name and model there. ' + TWICE;
  }
  return 'This machine is the central one of a multi-host sync. Starting empty also forgets the other machines: '
    + 'give each a new token in Settings → Sync, or central stays empty. ' + STARTS_OVER;
}

/** A call under `/api/db`. Throws the server's reason when it refuses. */
export async function dbCall<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/db${path}`, init);
  const body = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** Not `dbCall`: an answer that is no status (a proxy's page while Layman restarts) must be an error. */
export async function fetchRecovery(signal?: AbortSignal): Promise<DbRecoveryStatus> {
  const res = await fetch('/api/db/recovery', { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json() as DbRecoveryStatus;
}

const WAIT_MS = 120_000;
const POLL_MS = 500;

/**
 * Ask for a change, then wait until it is over. Throws when it was refused or Layman never came back.
 * @param backup the name of the one to restore.
 */
export async function runRecovery(action: RecoveryAction, backup = ''): Promise<DbRecoveryStatus> {
  const { instance } = await dbCall<{ instance?: number }>(
    action === 'restore' ? `/backups/${encodeURIComponent(backup)}/restore` : action === 'rebuild' ? '/rebuild/use' : `/recovery/${action}`, { method: 'POST' });
  for (let until = Date.now() + WAIT_MS; Date.now() < until;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    // No answer while the server is down in between.
    const status = await fetchRecovery().catch(() => null);
    if (status && status.instance !== instance && !status.busy) return status;
    // At work: checking a large backup may take longer than a server that is gone deserves.
    if (status?.busy) until = Date.now() + WAIT_MS;
  }
  throw new Error('Layman did not come back. Its log says why.');
}
