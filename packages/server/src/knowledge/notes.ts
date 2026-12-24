/**
 * Notes: what the person taught the Knowledge tab (a definition, a correction, a fact), kept in the
 * `knowledge_notes` table (migration 10). **Layman's database is a note's source of truth**, as for
 * every record: the store holds a rendering of it (an attested fact), so Generate, Update and Remove
 * never lose one. Local only, never synced: a note says what one person believes. At most
 * `MAX_NOTES`; a note made in a conversation names that exchange (`queryId`).
 */
import { randomUUID } from 'crypto';
import type { Database } from '../db/database.js';

export const MAX_NOTES = 500;
export const MAX_NOTE_CHARS = 1_000;
export const DAY_MS = 86_400_000;

/** A note (mirrored in the web's knowledge-types.ts). */
export interface KnowledgeNote {
  id: string;
  text: string;
  createdAt: number;
  /** Its last save (an edit or a Renew): its attestation runs `silica.noteDays` from here. */
  updatedAt: number;
  /** The exchange it was made in; null when written in Settings. */
  queryId: string | null;
}

/** A note as the API sends it: with the end of its attestation, from `silica.noteDays`. */
export interface KnowledgeNoteView extends KnowledgeNote {
  expiresAt: number;
}

/** When a note saved at `updatedAt` stops being the person's word (`silica.noteDays` later). */
export function noteExpires(updatedAt: number, noteDays: number): number {
  return updatedAt + noteDays * DAY_MS;
}

interface Row {
  id: string;
  text: string;
  created_at: number;
  updated_at: number;
  query_id: string | null;
}

function noteOf(r: Row): KnowledgeNote {
  return { id: r.id, text: r.text, createdAt: r.created_at, updatedAt: r.updated_at, queryId: r.query_id };
}

export class NoteStore {
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) {}

  /** Every note, the oldest first (the order they were made in, which an edit does not change). */
  list(): KnowledgeNote[] {
    return (this.db.prepare('SELECT * FROM knowledge_notes ORDER BY created_at ASC, id ASC').all() as Row[]).map(noteOf);
  }

  get(id: string): KnowledgeNote | null {
    const row = this.db.prepare('SELECT * FROM knowledge_notes WHERE id = ?').get(id) as Row | undefined;
    return row ? noteOf(row) : null;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_notes').get() as { n: number }).n;
  }

  /** Keeps a new note; the caller has checked the text and that there is room. */
  create(text: string, queryId: string | null): KnowledgeNote {
    const at = this.now();
    const note: KnowledgeNote = { id: randomUUID(), text, createdAt: at, updatedAt: at, queryId };
    this.db.prepare('INSERT INTO knowledge_notes (id, text, created_at, updated_at, query_id) VALUES (?, ?, ?, ?, ?)')
      .run(note.id, note.text, note.createdAt, note.updatedAt, note.queryId);
    return note;
  }

  /** A new text (or the same text again, which is a Renew); null when there is no such note. */
  update(id: string, text?: string): KnowledgeNote | null {
    const at = this.now();
    const changes = text === undefined
      ? this.db.prepare('UPDATE knowledge_notes SET updated_at = ? WHERE id = ?').run(at, id).changes
      : this.db.prepare('UPDATE knowledge_notes SET text = ?, updated_at = ? WHERE id = ?').run(text, at, id).changes;
    return changes > 0 ? this.get(id) : null;
  }

  /**
   * Forgets the exchange of every note whose exchange is no longer kept (deleted alone, with its
   * conversation, or trimmed past `MAX_KEPT`), so a note never links to a missing address; how many.
   */
  unlinkGone(): number {
    return this.db.prepare(`UPDATE knowledge_notes SET query_id = NULL
      WHERE query_id IS NOT NULL AND query_id NOT IN (SELECT id FROM knowledge_queries)`).run().changes;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM knowledge_notes WHERE id = ?').run(id).changes > 0;
  }
}
