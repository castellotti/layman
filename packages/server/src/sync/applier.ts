import { EventEmitter } from 'events';
import type { Database } from '../db/database.js';
import { CURATION_KINDS, SYNC_ENTITIES, redactEventRow } from './entities.js';
import { SyncJournal } from './journal.js';
import { updateHostStats } from './stats.js';
import type { PushEntry, WireRow } from './protocol.js';

export interface ApplyResult {
  /** Accepted, those that were here already included. */
  applied: number;
  conflicts: number;
}

export interface ApplierOptions {
  /** When true, event payloads are re-redacted on ingest (defence in depth). */
  piiFilter?: boolean;
  /**
   * When true, each row keeps the origin carried in its own `host_id` rather
   * than being forced to `originHostId`. Push sets this false (a peer may only
   * push its own data, so the authenticated origin wins); mirror pull sets it
   * true (central relays many hosts' rows, each with its true origin).
   */
  trustRowOrigin?: boolean;
  /**
   * Skip the per-batch `sync_hosts` counter refresh. During a mirror **snapshot**
   * that recompute is a full `COUNT`/`SUM` over `recorded_events` on *every* page
   * — hundreds of heavy scans interleaved with the bulk writes, which over a
   * FUSE-backed bind-mounted DB is a documented corruption trigger (see
   * `db/database.ts`). The puller sets this and calls `recomputeHostStats` once
   * when the snapshot completes instead.
   */
  deferStats?: boolean;
}

const KIND_ORDER: Record<string, number> = {
  session: 0, event: 1, qa: 2, bookmark_folder: 3, bookmark: 4, highlight_folder: 5, highlight: 6,
};

/**
 * Whether a session's row is worth less than the one stored: a rebuilt database has rows from an older backup, and
 * ones made again from their events, which know no folder, name or model. (`updated_at` cannot tell: no edit moves it.)
 */
function isPoorer(row: WireRow, stored: WireRow): boolean {
  return Number(row.last_seen) < Number(stored.last_seen) || (!row.cwd && !!stored.cwd);
}

/**
 * Applies a peer's push batch on central.
 *
 * Everything runs in one transaction, entries in registry order regardless of
 * arrival order, so a bookmark that references a not-yet-seen session still
 * lands. Writes go straight through the entity tables — never through
 * `EventStore` — so the journal triggers re-record them with the peer's true
 * origin, which is exactly what mirror pull needs. A peer may only push its own
 * data: session/curation rows are stamped with the authenticated `originHostId`,
 * and a session id already owned by a different host is rejected as a conflict.
 */
export class SyncApplier extends EventEmitter {
  private journal: SyncJournal;

  constructor(private db: Database) {
    super();
    this.journal = new SyncJournal(db);
  }

  private ownerOf(row: WireRow): string | null {
    const session = 'host_id' in row ? row : SYNC_ENTITIES.session.load(this.db, [String(row.session_id)])[0];
    return (session?.host_id as string | null | undefined) ?? null;
  }

  apply(originHostId: string, entries: PushEntry[], opts: ApplierOptions = {}): ApplyResult {
    let applied = 0;
    let conflicts = 0;
    let written = false;

    const ordered = [...entries].sort(
      (a, b) => (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99),
    );

    const touchedOrigins = new Set<string>();
    const suppressed = new Map<string, boolean>();
    const sessionSuppressed = (id: string): boolean => {
      let is = suppressed.get(id);
      if (is === undefined) suppressed.set(id, is = this.journal.isSuppressed('session', id));
      return is;
    };

    const tx = this.db.transaction(() => {
      for (const entry of ordered) {
        const entity = SYNC_ENTITIES[entry.kind];
        if (!entity) continue; // unknown kind — ignore (JSON passthrough, §3.12)

        if (entry.op === 'delete') {
          const stored = entity.load(this.db, [entry.id])[0];
          if (stored) {
            const owner = this.ownerOf(stored);
            // A machine deletes only what is its own: it may have had another's session, imported from a file.
            const own = opts.trustRowOrigin ? entry.hostId ?? owner : originHostId;
            if (owner && (owner !== own || (opts.trustRowOrigin && owner === originHostId))) {
              conflicts++;
              continue;
            }
            entity.remove(this.db, entry.id);
            written = true;
          } else if (!opts.trustRowOrigin && (entry.kind === 'session' || CURATION_KINDS.has(entry.kind))) {
            this.journal.recordDeletion(entry.kind, entry.id, originHostId);
          }
          applied++;
          continue;
        }

        if (this.journal.isSuppressed(entry.kind, entry.id)) continue;

        const row: WireRow = { ...entry.row };
        // Without its session, a record would still be found by search, and passed on to the mirrors.
        if ((entry.kind === 'event' || entry.kind === 'qa') && sessionSuppressed(String(row.session_id))) continue;
        // On pull, honour the row's own origin; on push, force the pusher's.
        const rowOrigin = opts.trustRowOrigin && typeof row.host_id === 'string' && row.host_id
          ? row.host_id
          : originHostId;

        if (entry.kind === 'session') {
          const existing = entity.load(this.db, [entry.id])[0];
          if (existing && existing.host_id && existing.host_id !== rowOrigin) {
            conflicts++;
            continue; // collision: never overwrite another host's session
          }
          if (existing && isPoorer(row, existing)) {
            applied++;
            continue;
          }
          row.host_id = rowOrigin;
          touchedOrigins.add(rowOrigin);
        } else if (CURATION_KINDS.has(entry.kind)) {
          row.host_id = rowOrigin; // curation is owned by whoever created it
          touchedOrigins.add(rowOrigin);
        } else if (entry.kind === 'event' && opts.piiFilter) {
          redactEventRow(row);
        }

        if (entity.upsert(this.db, row)) written = true;
        applied++;
      }
    });
    tx();

    // Refresh counters for the pusher and every distinct origin the batch touched
    // (a mirror pull relays rows from many hosts). Skipped during a bulk snapshot
    // — the caller recomputes once at the end (see ApplierOptions.deferStats). Counting a host's
    // records reads all of them, so not for a batch that changed nothing either.
    if (!opts.deferStats && written) {
      touchedOrigins.add(originHostId);
      for (const origin of touchedOrigins) updateHostStats(this.db, origin);
    }
    if (written) this.emit('applied', { originHostId, entries: ordered });
    return { applied, conflicts };
  }
}
