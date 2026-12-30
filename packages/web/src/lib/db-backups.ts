/** The databases kept in `backups/`: the calls, and what each one is, in words. */
import { formatBytes } from './net-format.js';
import { TWICE, plural } from './db-recovery.js';

/** Mirrors `BackupKind` and `DatabaseFile` in packages/server/src/db/backups.ts. */
export type BackupKind =
  | 'scheduled' | 'manual'
  | 'before-repair' | 'records-missing' | 'damaged' | 'before-undo' | 'before-restore'
  | 'other';

export interface DatabaseFile {
  name: string;
  kind: BackupKind;
  at: number;
  bytes: number;
  restorable: boolean;
  /** Undo would put this one back. */
  undo: boolean;
  counts: { sessions: number; events: number } | null;
}

/** Mirrors `BackupsStatus` in packages/server/src/db/recovery-routes.ts. */
export interface BackupsStatus {
  dir: string;
  files: DatabaseFile[];
  running: boolean;
  error: string | null;
}

export const KIND_WORDS: Record<BackupKind, string> = {
  scheduled: 'Weekly backup',
  manual: 'Backup you made',
  'before-repair': 'Copy from before a repair',
  'records-missing': 'Copy from before a repair, with traces of lost records',
  damaged: 'Damaged database, set aside',
  'before-undo': 'Database in use before an Undo',
  'before-restore': 'Database in use before a restore',
  other: 'Another copy',
};

/** `1/2/2026, 3:04 · 750 MB · 12 sessions, 3,400 events` */
export function fileWords(f: DatabaseFile): string {
  const counts = f.counts ? ` · ${plural(f.counts.sessions, 'session')}, ${plural(f.counts.events, 'event')}` : '';
  return `${new Date(f.at).toLocaleString()} · ${formatBytes(f.bytes)}${counts}`;
}

/** What deleting a kept database gives up, beyond the file. */
export function deleteWords(f: DatabaseFile, files: DatabaseFile[]): string {
  if (f.undo) return 'Undo puts this one back, so it will no longer be possible. This cannot be reversed.';
  if (f.restorable && files.filter((x) => x.restorable).length === 1) return 'This is the only one that can be restored. This cannot be reversed.';
  return 'This cannot be reversed.';
}

/** What a restore leaves out. @param newer events recorded since, or null when they cannot be counted. */
export function restoreWords(newer: number | null): string {
  const kept = 'The database in use now moves to the backups folder, and Undo puts it back.';
  if (newer === 0) return `No event was recorded since, but bookmarks, highlights and notes made since are not in it. ${kept}`;
  return newer === null ? `What was recorded since is not in it. ${kept}`
    : `${plural(newer, 'event')} recorded since ${newer === 1 ? 'is' : 'are'} not in it. ${kept}`;
}

/**
 * What restoring does to a multi-host sync.
 * @param unreadable the database in use cannot be opened, so its sync tokens cannot be carried over.
 */
export function restoreSyncWarning(role: 'standalone' | 'central' | 'remote', unreadable = false): string | null {
  if (role === 'central') {
    return 'This machine is the central one of a multi-host sync. The other machines believe they already sent what came after this backup: '
      + 'use “Re-send everything” on each afterwards (and “Re-download mirror”, if it mirrors), or it stays missing here.'
      + (unreadable ? ' Sync tokens are as they were then: in Settings → Sync, revoke again any you revoked since, and give a new one to each machine added since.' : '');
  }
  if (role === 'remote') {
    return 'The central machine keeps what came after this backup. ' + TWICE;
  }
  return null;
}

export const totalBytes = (files: DatabaseFile[]): number => files.reduce((sum, f) => sum + f.bytes, 0);

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/db/backups${path}`, init);
  const body = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

const named = (name: string) => `/${encodeURIComponent(name)}`;

export const fetchBackups = (signal?: AbortSignal) => call<BackupsStatus>('', { signal });
export const startBackup = () => call('', { method: 'POST' });
export const removeBackup = (name: string) => call(named(name), { method: 'DELETE' });
/** Events recorded after a backup, or null when they could not be counted. */
export const eventsSince = (name: string) => call<{ events: number | null }>(`${named(name)}/since`).then((r) => r.events);
