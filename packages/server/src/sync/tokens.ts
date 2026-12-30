import { randomBytes, createHash } from 'crypto';
import BetterSqlite3 from 'better-sqlite3';
import type { Database } from '../db/database.js';
import type { PeerDTO } from './protocol.js';

/** A per-host bearer token: `lmk_` + 32 random bytes, base64url. Shown once. */
export function generateToken(): string {
  return 'lmk_' + randomBytes(32).toString('base64url');
}

/** Only the hash is stored; the plaintext token never touches the database. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface RawPeer {
  token_hash: string;
  name: string;
  host_id: string | null;
  created_at: number;
  last_seen_at: number | null;
  last_push_seq: number | null;
  last_pull_seq: number | null;
  interval_seconds: number | null;
  revoked_at: number | null;
  last_error: string | null;
}

export function peerToDTO(p: RawPeer): PeerDTO {
  return {
    tokenHash: p.token_hash,
    name: p.name,
    hostId: p.host_id,
    createdAt: p.created_at,
    lastSeenAt: p.last_seen_at,
    lastPushSeq: p.last_push_seq,
    lastPullSeq: p.last_pull_seq,
    intervalSeconds: p.interval_seconds,
    revokedAt: p.revoked_at,
    lastError: p.last_error,
  };
}

/**
 * Manages issued sync tokens on a central.
 * Enrolment is trust-on-first-use: a token binds to the first host id that
 * presents it, and any later hello with a different host id is rejected.
 */
export class PeerStore {
  constructor(private db: Database) {}

  /** Issue a token for a named remote. Returns the plaintext once. */
  create(name: string): { token: string; peer: PeerDTO } {
    const token = generateToken();
    const hash = hashToken(token);
    const now = Date.now();
    this.db
      .prepare('INSERT INTO sync_peers (token_hash, name, created_at) VALUES (?, ?, ?)')
      .run(hash, name, now);
    return { token, peer: peerToDTO(this.byHash(hash)!) };
  }

  byHash(hash: string): RawPeer | null {
    return (this.db.prepare('SELECT * FROM sync_peers WHERE token_hash = ?').get(hash) as RawPeer | undefined) ?? null;
  }

  /** Look up an active (non-revoked) peer by presented plaintext token. */
  authenticate(token: string): RawPeer | null {
    const peer = this.byHash(hashToken(token));
    if (!peer || peer.revoked_at) return null;
    return peer;
  }

  /** Bind a peer's host id on first hello; returns false on a mismatched rebind. */
  bindHost(hash: string, hostId: string): boolean {
    const peer = this.byHash(hash);
    if (!peer) return false;
    if (peer.host_id && peer.host_id !== hostId) return false;
    if (!peer.host_id) {
      this.db.prepare('UPDATE sync_peers SET host_id = ? WHERE token_hash = ?').run(hostId, hash);
    }
    return true;
  }

  touch(hash: string, fields: Partial<{ lastSeenAt: number; intervalSeconds: number; lastPushSeq: number; lastPullSeq: number; lastError: string | null }>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (fields.lastSeenAt !== undefined) { sets.push('last_seen_at = ?'); vals.push(fields.lastSeenAt); }
    if (fields.intervalSeconds !== undefined) { sets.push('interval_seconds = ?'); vals.push(fields.intervalSeconds); }
    if (fields.lastPushSeq !== undefined) { sets.push('last_push_seq = ?'); vals.push(fields.lastPushSeq); }
    if (fields.lastPullSeq !== undefined) { sets.push('last_pull_seq = ?'); vals.push(fields.lastPullSeq); }
    if (fields.lastError !== undefined) { sets.push('last_error = ?'); vals.push(fields.lastError); }
    if (sets.length === 0) return;
    vals.push(hash);
    this.db.prepare(`UPDATE sync_peers SET ${sets.join(', ')} WHERE token_hash = ?`).run(...vals);
  }

  revoke(hash: string): void {
    this.db.prepare('UPDATE sync_peers SET revoked_at = ? WHERE token_hash = ?').run(Date.now(), hash);
  }

  remove(hash: string): void {
    this.db.prepare('DELETE FROM sync_peers WHERE token_hash = ?').run(hash);
  }

  list(): PeerDTO[] {
    const rows = this.db.prepare('SELECT * FROM sync_peers ORDER BY created_at ASC').all() as RawPeer[];
    return rows.map(peerToDTO);
  }
}

export const readPeers = (db: Database): RawPeer[] => db.prepare('SELECT * FROM sync_peers').all() as RawPeer[];

/**
 * Bring the tokens of the database in use into one that is about to take its place. Otherwise a token
 * revoked since would work again, and a machine paired since would be refused. How far each machine had
 * sent stays as that file has it, since its records do too.
 * @param complete a token that is not in `peers` was removed by the user, rather than forgotten by starting empty.
 */
export function carryPeers(file: string, peers: RawPeer[], complete: boolean, now = Date.now()): void {
  const db = new BetterSqlite3(file, { fileMustExist: true });
  try {
    // A backup from before multi-host sync has none that could work again.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_peers'").get()) return;
    db.transaction(() => {
      if (complete) {
        db.prepare('UPDATE sync_peers SET revoked_at = ? WHERE revoked_at IS NULL AND token_hash NOT IN (SELECT value FROM json_each(?))')
          .run(now, JSON.stringify(peers.map((p) => p.token_hash)));
      }
      const put = db.prepare(`INSERT INTO sync_peers (token_hash, name, host_id, created_at, last_seen_at, interval_seconds, revoked_at, last_error)
        VALUES (@token_hash, @name, @host_id, @created_at, @last_seen_at, @interval_seconds, @revoked_at, @last_error)
        ON CONFLICT (token_hash) DO UPDATE SET name = excluded.name, host_id = excluded.host_id, last_seen_at = excluded.last_seen_at,
          interval_seconds = excluded.interval_seconds, revoked_at = excluded.revoked_at, last_error = excluded.last_error`);
      for (const p of peers) put.run(p);
    })();
  } finally {
    db.close();
  }
}
