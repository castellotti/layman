/**
 * Kept questions: the `knowledge_queries` table (migration 8). Local only, never synced: a row
 * says what one person asked and what came back. At most `MAX_KEPT` are kept; the oldest go when a
 * new one is asked. A question left running by a restart is marked failed at startup.
 */
import type { Database } from '../db/database.js';
import { MIN_ID_PREFIX } from '../turns/store.js';
import type { QueryOutcome } from './pipeline.js';
import type { KnowledgeScope } from './scope.js';

export const MAX_KEPT = 500;

/** A kept question (mirrored in the web's knowledge-types.ts). */
export interface KnowledgeQuery extends QueryOutcome {
  id: string;
  askedAt: number;
  question: string;
  scope: KnowledgeScope;
}

/** A kept question in a list: everything but the trace (steps, facts, searches). */
export type KnowledgeQuerySummary = Pick<
  KnowledgeQuery,
  'id' | 'askedAt' | 'question' | 'scope' | 'status' | 'answer' | 'model' | 'tokens' | 'latencyMs' | 'error'
>;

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
}

type Trace = Pick<KnowledgeQuery, 'steps' | 'facts' | 'queries' | 'coverage' | 'left' | 'missing'>;

const SUMMARY_COLUMNS = 'id, asked_at, question, scope_json, status, answer, model, tokens_in, tokens_out, latency_ms, error';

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
  constructor(private readonly db: Database) {}

  /** Keeps a new question, and at most `MAX_KEPT`: the oldest beyond go. */
  create(q: KnowledgeQuery): void {
    this.save(q);
    this.db.prepare(`
      DELETE FROM knowledge_queries WHERE id NOT IN (
        SELECT id FROM knowledge_queries ORDER BY asked_at DESC, id DESC LIMIT ?)
    `).run(MAX_KEPT);
  }

  /** Writes a question again, as its steps change and when it ends. */
  save(q: KnowledgeQuery): void {
    const trace: Trace = { steps: q.steps, facts: q.facts, queries: q.queries, coverage: q.coverage, left: q.left, missing: q.missing };
    this.db.prepare(`
      INSERT INTO knowledge_queries (id, asked_at, question, scope_json, status, answer, model, tokens_in, tokens_out, latency_ms, trace_json, error)
      VALUES (@id, @askedAt, @question, @scope, @status, @answer, @model, @tokensIn, @tokensOut, @latencyMs, @trace, @error)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, answer = excluded.answer, model = excluded.model,
        tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out, latency_ms = excluded.latency_ms,
        trace_json = excluded.trace_json, error = excluded.error
    `).run({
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
    });
  }

  get(id: string): KnowledgeQuery | null {
    const row = this.db.prepare('SELECT * FROM knowledge_queries WHERE id = ?').get(id) as Row | undefined;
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
  prefixed(prefix: string): string[] {
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return (this.db.prepare('SELECT id FROM knowledge_queries WHERE id >= ? AND id < ? LIMIT 5').all(prefix, upper) as Array<{ id: string }>)
      .map((r) => r.id);
  }

  /** Newest first, without the trace; `before` is an `askedAt` to page from. */
  list(limit: number, before: number | null): KnowledgeQuerySummary[] {
    const rows = (before === null
      ? this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM knowledge_queries ORDER BY asked_at DESC, id DESC LIMIT ?`).all(limit)
      : this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM knowledge_queries WHERE asked_at < ? ORDER BY asked_at DESC, id DESC LIMIT ?`).all(before, limit)) as Row[];
    return rows.map(summaryOf);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM knowledge_queries WHERE id = ?').run(id).changes > 0;
  }

  clear(): number {
    return this.db.prepare('DELETE FROM knowledge_queries').run().changes;
  }

  /** Marks questions a restart cut short as failed; their steps stay as they were. */
  failRunning(reason: string): number {
    return this.db.prepare("UPDATE knowledge_queries SET status = 'failed', error = ? WHERE status = 'running'").run(reason).changes;
  }
}
