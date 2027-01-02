import BetterSqlite3 from 'better-sqlite3';
import type { Database } from '../db/database.js';
import { SYNC_ENTITIES } from './entities.js';
import type { SyncKind } from './protocol.js';
import { PULL_CURSORS, PUSH_CURSORS, SyncState } from './state.js';
import { carryPeers, readPeers, type RawPeer } from './tokens.js';

export interface Suppression { kind: string; entity_id: string; created_at: number }

/** What a file that takes the database's place needs of the one in use. */
export interface SyncKept {
  peers: RawPeer[];
  /** Other machines' sessions that the user deleted here. */
  suppressions: Suppression[];
}

/** Throws when the tokens cannot be read. A damaged list of deletions does not take them along. */
export function readKept(db: Database): SyncKept {
  const peers = readPeers(db);
  let suppressions: Suppression[] = [];
  try {
    suppressions = db.prepare('SELECT kind, entity_id, created_at FROM sync_suppressions').all() as Suppression[];
  } catch (err) {
    console.warn(`[sync] The list of other machines' sessions deleted here cannot be read: ${(err as Error).message}`);
  }
  return { peers, suppressions };
}

const hasTable = (db: Database, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/**
 * Keep what was deleted here deleted, or its own machine brings it back when it sends everything again.
 * What the file itself holds comes back with it, and goes on being updated. Added to, never replaced: the
 * list in use leaves out what an earlier restore brought back, which this file may lack.
 */
function carrySuppressions(db: Database, suppressions: Suppression[]): void {
  const put = db.prepare('INSERT OR IGNORE INTO sync_suppressions (kind, entity_id, created_at) VALUES (@kind, @entity_id, @created_at)');
  for (const s of suppressions) {
    const entity = SYNC_ENTITIES[s.kind as SyncKind];
    if (entity && db.prepare(`SELECT 1 FROM ${entity.table} WHERE ${entity.idColumn} = ?`).get(s.entity_id)) continue;
    put.run(s);
  }
}

/** Get a file ready to take the database's place, for the other machines of a multi-host sync. It must not be open elsewhere. */
export function prepareReplacement(file: string, { kept = null, complete = true, newJournal, rebuilt = false }: {
  /** From the database in use. Null when it cannot be read, or the file has it already. */
  kept?: SyncKept | null;
  /** False when the database in use began empty, and so does not know every token (`carryPeers`). */
  complete?: boolean;
  /** The file's journal is not the one that the other machines' positions are about. Undo brings that one back. */
  newJournal: boolean;
  /** Its journal may lack lines and its tables rows, so this machine too sends and downloads everything again. */
  rebuilt?: boolean;
}): void {
  const db = new BetterSqlite3(file, { fileMustExist: true });
  try {
    // A backup from before multi-host sync: it gets its journal, and the id of it, when it is opened.
    if (!hasTable(db, 'sync_state')) return;
    db.transaction(() => {
      if (kept) {
        carryPeers(db, kept.peers, complete);
        carrySuppressions(db, kept.suppressions);
      }
      const state = new SyncState(db);
      if (newJournal) state.delete('journalId');
      if (rebuilt) {
        state.clear(PUSH_CURSORS);
        // The snapshot ends at the old position, not at central's newest: it holds no deletions, so those made since are read after it.
        const from = state.get('pull_acked_seq') ?? state.get('pull_snapshot_head');
        state.clear(PULL_CURSORS);
        if (from !== null) state.set('pull_snapshot_head', from);
      }
    })();
  } finally {
    db.close();
  }
}
