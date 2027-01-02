import type { Database } from '../db/database.js';

/**
 * Typed key/value access over the `sync_state` table.
 *
 * `sync_state` holds the local host id (read by the journal triggers, so it must
 * live in SQLite rather than only in config) plus the push/pull cursors used by
 * later phases. Keys are a closed set; see CLAUDE.md → Multi-host sync.
 */
export type SyncStateKey =
  | 'hostId'
  /** Names this database's own `sync_log`. Every position another machine keeps is about one journal. */
  | 'journalId'
  /** The central journal that the push cursors are about, and the one the pull cursors are about. */
  | 'push_journal'
  | 'pull_journal'
  | 'push_acked_seq'
  /** The last `ackSeq` central answered. Unlike `push_acked_seq` it moves only when central's `last_push_seq` does. */
  | 'push_confirmed_seq'
  | 'push_backfill_head'
  | 'push_backfill_cursor'
  | 'pull_acked_seq'
  | 'pull_snapshot_head'
  | 'pull_snapshot_cursor'
  /** When that direction last started over because central's database was replaced. */
  | 'push_restarted_at'
  | 'pull_restarted_at';

/** Without these, everything is sent again. */
export const PUSH_CURSORS: SyncStateKey[] = ['push_acked_seq', 'push_confirmed_seq', 'push_backfill_head', 'push_backfill_cursor'];
/** Without these, everything is downloaded again. */
const PULL_CURSORS: SyncStateKey[] = ['pull_acked_seq', 'pull_snapshot_head', 'pull_snapshot_cursor'];

/** How long Settings says that a direction started over. */
const RESTART_NOTE_MS = 7 * 24 * 60 * 60 * 1000;

export class SyncState {
  constructor(private db: Database) {}

  get(key: SyncStateKey): string | null {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key) as
      | { value: string | null }
      | undefined;
    return row ? row.value : null;
  }

  set(key: SyncStateKey, value: string | null): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  delete(key: SyncStateKey): void {
    this.db.prepare('DELETE FROM sync_state WHERE key = ?').run(key);
  }

  clear(keys: SyncStateKey[]): void {
    for (const key of keys) this.delete(key);
  }

  getNum(key: SyncStateKey): number | null {
    const v = this.get(key);
    return v === null ? null : Number(v);
  }

  /**
   * Download everything again. A snapshot holds no deletions, so central's journal is read after it: from the old
   * position on, or all of it when that position is no use: it is older than the journal's first line, or about
   * another journal, which gave the same numbers to other lines.
   */
  restartPull(positionHolds = true): void {
    const from = this.get('pull_acked_seq') ?? this.get('pull_snapshot_head');
    this.clear(PULL_CURSORS);
    if (from !== null) this.set('pull_snapshot_head', positionHolds ? from : '0');
  }

  /**
   * At this direction's first contact with a central that names its journal (false later): whether this machine
   * sent it something, and central confirms nothing (`lastAckedSeq` is null). It may be a new database, or one
   * that got only a backfill.
   */
  unconfirmed(direction: 'push' | 'pull', lastAckedSeq: number | null): boolean {
    return this.get(`${direction}_journal`) === null && lastAckedSeq === null
      && (this.get('push_acked_seq') !== null || this.get('push_restarted_at') !== null);
  }

  /**
   * Compare the journal central names with the one this direction's cursors are about, and start over
   * when it is another database: its positions mean something else then, and would skip records.
   * @param id undefined from a central that predates it: nothing can be told.
   * @param wentBack whether central is behind what this machine knows of it, which its id does not show
   * when a file was put in place by hand, nor at the first contact.
   * @returns whether it starts over.
   */
  meetJournal(direction: 'push' | 'pull', id: string | undefined, wentBack = false): boolean {
    if (id === undefined) return false;
    const key = `${direction}_journal` as const;
    const known = this.get(key);
    if (known === id && !wentBack) return false;
    const startOver = known !== null || wentBack;
    this.db.transaction(() => {
      if (startOver) {
        if (direction === 'push') this.clear(PUSH_CURSORS);
        else this.restartPull(false);
        this.set(`${direction}_restarted_at`, String(Date.now()));
      }
      this.set(key, id);
    })();
    return startOver;
  }

  /** When a direction started over by itself, while that is recent enough to tell the user. */
  restartedAt(direction: 'push' | 'pull'): number | null {
    const at = this.getNum(`${direction}_restarted_at`);
    return at !== null && Date.now() - at < RESTART_NOTE_MS ? at : null;
  }
}
