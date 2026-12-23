/**
 * Kept questions: the `knowledge_queries` table (migrations 8 and 9). Local only, never synced: a row
 * says what one person asked and what came back. At most `MAX_KEPT` are kept; the oldest go when a
 * new one is asked. A question left running by a restart is marked failed at startup.
 *
 * Each kept question is an exchange in a thread (a conversation): `threadId` is the first
 * question's id, `parentId` the exchange it follows, `reanswerOf` the exchange whose checked facts it
 * answered again. A parent may have been deleted (one exchange can be): its child is then read as a
 * thread's first exchange for history.
 */
import type { Database } from '../db/database.js';
import { MIN_ID_PREFIX, prefixUpperBound } from '../turns/store.js';
import type { QueryOutcome } from './pipeline.js';
import type { KnowledgeScope } from './scope.js';

export const MAX_KEPT = 500;
/** Exchanges in one thread, at most. */
export const MAX_EXCHANGES = 20;

/** What a kept question is besides its outcome: who it is, and where it sits in its thread. */
export interface QueryBase {
  id: string;
  askedAt: number;
  question: string;
  scope: KnowledgeScope;
  /** The thread's first question's id (a first question's own). */
  threadId: string;
  /** The exchange this one follows; null for a thread's first. */
  parentId: string | null;
  /** The exchange whose checked facts this one answered again; else null. */
  reanswerOf: string | null;
  /** The model asked for; `''` is Settings' model. */
  modelChoice: string;
}

/** A kept question (mirrored in the web's knowledge-types.ts). */
export interface KnowledgeQuery extends QueryBase, QueryOutcome {}

/** A kept question in a list: everything but the trace (steps, facts, searches). */
export type KnowledgeQuerySummary = Pick<
  KnowledgeQuery,
  'id' | 'askedAt' | 'question' | 'scope' | 'status' | 'answer' | 'model' | 'tokens' | 'latencyMs' | 'error'
  | 'threadId' | 'parentId' | 'reanswerOf' | 'modelChoice'
>;

/** A thread in History: its first exchange kept, how many exchanges it has, and its latest. */
export interface KnowledgeThreadSummary extends KnowledgeQuerySummary {
  exchanges: number;
  lastId: string;
  lastAt: number;
}

interface Row {
  id: string;
  asked_at: number;
  question: string;
  scope_json: string;
  status: KnowledgeQuery['status'];
  answer: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  latency_ms: number | null;
  trace_json?: string;
  error: string | null;
  thread_id: string | null;
  parent_id: string | null;
  reanswer_of: string | null;
  model_choice: string | null;
}

type Trace = Pick<KnowledgeQuery, 'steps' | 'facts' | 'queries' | 'coverage' | 'left' | 'missing'>;

const SUMMARY_COLUMNS = 'id, asked_at, question, scope_json, status, answer, model, tokens_in, tokens_out, latency_ms, error, thread_id, parent_id, reanswer_of, model_choice';

function summaryOf(r: Row): KnowledgeQuerySummary {
  return {
    id: r.id,
    askedAt: r.asked_at,
    question: r.question,
    scope: JSON.parse(r.scope_json) as KnowledgeScope,
    status: r.status,
    answer: r.answer,
    model: r.model,
    tokens: r.tokens_in === null || r.tokens_out === null ? null : { input: r.tokens_in, output: r.tokens_out },
    latencyMs: r.latency_ms,
    error: r.error,
    threadId: r.thread_id ?? r.id,
    parentId: r.parent_id,
    reanswerOf: r.reanswer_of,
    modelChoice: r.model_choice ?? '',
  };
}

function queryOf(r: Row): KnowledgeQuery {
  const trace = JSON.parse(r.trace_json ?? '{}') as Partial<Trace>;
  return {
    ...summaryOf(r),
    steps: trace.steps ?? [],
    facts: trace.facts ?? [],
    queries: trace.queries ?? [],
    coverage: trace.coverage ?? null,
    left: trace.left ?? 0,
    missing: trace.missing ?? 0,
  };
}

export class QueryStore {
  // Prepared once: `save` runs at every step of every question.
  private readonly upsert;
  private readonly trim;
  private readonly byId;

  constructor(private readonly db: Database) {
    this.upsert = db.prepare(`
      INSERT INTO knowledge_queries (id, asked_at, question, scope_json, status, answer, model, tokens_in, tokens_out, latency_ms, trace_json, error,
        thread_id, parent_id, reanswer_of, model_choice)
      VALUES (@id, @askedAt, @question, @scope, @status, @answer, @model, @tokensIn, @tokensOut, @latencyMs, @trace, @error,
        @threadId, @parentId, @reanswerOf, @modelChoice)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, answer = excluded.answer, model = excluded.model,
        tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out, latency_ms = excluded.latency_ms,
        trace_json = excluded.trace_json, error = excluded.error
    `);
    this.trim = db.prepare(`
      DELETE FROM knowledge_queries WHERE id NOT IN (
        SELECT id FROM knowledge_queries ORDER BY asked_at DESC, id DESC LIMIT ?)
    `);
    this.byId = db.prepare('SELECT * FROM knowledge_queries WHERE id = ?');
  }

  /** Keeps a new question, and at most `MAX_KEPT`: the oldest beyond go. */
  create(q: KnowledgeQuery): void {
    this.save(q);
    this.trim.run(MAX_KEPT);
  }

  /** Writes a question again, as its steps change and when it ends. */
  save(q: KnowledgeQuery): void {
    const trace: Trace = { steps: q.steps, facts: q.facts, queries: q.queries, coverage: q.coverage, left: q.left, missing: q.missing };
    this.upsert.run({
      id: q.id,
      askedAt: q.askedAt,
      question: q.question,
      scope: JSON.stringify(q.scope),
      status: q.status,
      answer: q.answer,
      model: q.model,
      tokensIn: q.tokens?.input ?? null,
      tokensOut: q.tokens?.output ?? null,
      latencyMs: q.latencyMs,
      trace: JSON.stringify(trace),
      error: q.error,
      threadId: q.threadId,
      parentId: q.parentId,
      reanswerOf: q.reanswerOf,
      modelChoice: q.modelChoice,
    });
  }

  get(id: string): KnowledgeQuery | null {
    const row = this.byId.get(id) as Row | undefined;
    return row ? queryOf(row) : null;
  }

  /**
   * A question by its id or an unambiguous prefix of at least `MIN_ID_PREFIX` characters, as
   * elsewhere (a range scan, never LIKE: see `TurnStore.lookup`).
   */
  find(idOrPrefix: string): KnowledgeQuery | { ambiguous: string[] } | null {
    const exact = this.get(idOrPrefix);
    if (exact || idOrPrefix.length < MIN_ID_PREFIX) return exact;
    const ids = this.prefixed(idOrPrefix);
    if (ids.length === 0) return null;
    return ids.length === 1 ? this.get(ids[0]) : { ambiguous: ids };
  }

  /** Up to 5 ids that start with `prefix`. */
  private prefixed(prefix: string): string[] {
    return (this.db.prepare('SELECT id FROM knowledge_queries WHERE id >= ? AND id < ? LIMIT 5').all(prefix, prefixUpperBound(prefix)) as Array<{ id: string }>)
      .map((r) => r.id);
  }

  /**
   * Threads, the most recently asked in first, each as its first kept exchange plus how many it has
   * and its latest. `before` is the id of any exchange of the last thread of the page before (`null`
   * for the first page; `undefined` back when no exchange has that id). The cursor is the (latest
   * time, thread) pair, the order's own, so threads asked in the same millisecond are not skipped.
   */
  threads(limit: number, before: string | null): KnowledgeThreadSummary[] | undefined {
    const grouped = `SELECT thread_id, COUNT(*) AS n, MAX(asked_at) AS last_at FROM knowledge_queries GROUP BY thread_id`;
    let rows: Array<{ thread_id: string; n: number; last_at: number }>;
    if (before === null) {
      rows = this.db.prepare(`${grouped} ORDER BY last_at DESC, thread_id DESC LIMIT ?`).all(limit) as typeof rows;
    } else {
      const from = this.db.prepare(`SELECT thread_id FROM knowledge_queries WHERE id = ?`).get(before) as { thread_id: string } | undefined;
      if (!from) return undefined;
      const at = (this.db.prepare('SELECT MAX(asked_at) AS t FROM knowledge_queries WHERE thread_id = ?').get(from.thread_id) as { t: number }).t;
      rows = this.db.prepare(
        `SELECT * FROM (${grouped}) WHERE last_at < @at OR (last_at = @at AND thread_id < @thread)
         ORDER BY last_at DESC, thread_id DESC LIMIT @limit`,
      ).all({ at, thread: from.thread_id, limit }) as typeof rows;
    }
    const ends = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM knowledge_queries WHERE thread_id = ? ORDER BY asked_at ASC, id ASC`);
    return rows.map((t) => {
      const exchanges = (ends.all(t.thread_id) as Row[]);
      const last = exchanges[exchanges.length - 1];
      return { ...summaryOf(exchanges[0]), exchanges: t.n, lastId: last.id, lastAt: last.asked_at };
    });
  }

  /** A thread's exchanges, oldest first, without their traces. */
  thread(threadId: string): KnowledgeQuerySummary[] {
    return (this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM knowledge_queries WHERE thread_id = ? ORDER BY asked_at ASC, id ASC`)
      .all(threadId) as Row[]).map(summaryOf);
  }

  /** How many exchanges a thread has. */
  count(threadId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_queries WHERE thread_id = ?').get(threadId) as { n: number }).n;
  }

  /**
   * The exchanges `id` follows, from it up through its parents, oldest first, at most `limit` (the
   * nearest): what a follow-up's history is. A parent no longer kept ends the chain there.
   */
  chain(id: string | null, limit: number): KnowledgeQuerySummary[] {
    const out: KnowledgeQuerySummary[] = [];
    const seen = new Set<string>();
    const one = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM knowledge_queries WHERE id = ?`);
    for (let at = id; at !== null && out.length < limit && !seen.has(at);) {
      seen.add(at);
      const row = one.get(at) as Row | undefined;
      if (!row) break;
      const q = summaryOf(row);
      out.unshift(q);
      at = q.parentId;
    }
    return out;
  }

  /** Deletes a whole thread but the exchanges in `except`; how many went. */
  deleteThread(threadId: string, except: Iterable<string> = []): number {
    return this.db.prepare('DELETE FROM knowledge_queries WHERE thread_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(threadId, JSON.stringify([...except])).changes;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM knowledge_queries WHERE id = ?').run(id).changes > 0;
  }

  /** Deletes every kept question but those in `except`. */
  clear(except: Iterable<string> = []): number {
    return this.db.prepare('DELETE FROM knowledge_queries WHERE id NOT IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify([...except])).changes;
  }

  /** Marks questions a restart cut short as failed; their steps stay as they were. */
  failRunning(reason: string): number {
    return this.db.prepare("UPDATE knowledge_queries SET status = 'failed', error = ? WHERE status = 'running'").run(reason).changes;
  }
}
