import type { SyncStatus } from './types.js';

/** Why this machine sends or downloads everything again, or did in the last week. Null when it did not. */
export function startedOverWords({ restartedAt, pull }: Pick<SyncStatus, 'restartedAt' | 'pull'>): string | null {
  const down = pull?.restartedAt ?? null;
  const did = [restartedAt !== null && 'sends its history', down !== null && 'downloads the mirror'].filter(Boolean).join(' and ');
  if (!did) return null;
  const day = new Date(Math.max(restartedAt ?? 0, down ?? 0)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `Central's database was replaced, or is another one (${day}), so this machine ${did} again. Nothing needs doing.`;
}
