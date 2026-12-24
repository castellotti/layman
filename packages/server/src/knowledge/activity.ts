/**
 * Every Silica action Layman knows of, newest first (`POST` or `GET /api/knowledge/activity`), with who made it:
 *
 * - **Layman** (the Knowledge tab): its kept questions (`knowledge_queries`). They never pass through
 *   a harness or `EventStore`, so they cannot be mistaken for anything else.
 * - **A session** (Silica's own plugin or extension inside a monitored session): the session's
 *   recorded tool calls that `extensionOf` says are Silica's, by name at read time.
 *
 * Lookups the Silica plugin makes by itself (its `UserPromptSubmit` hook) are not recorded by
 * Layman and are not here. Nothing is parsed from a tool's result: a call's result is the event's
 * own state.
 */
import type { Database } from '../db/database.js';
import { extensionOf, type ExtensionCall } from '../events/extension.js';
import type { KnowledgeFact } from './pipeline.js';
import type { KnowledgeQuery } from './queries.js';
import type { KnowledgeScope } from './scope.js';

/** What the Activity list is narrowed to: the tab's sessions and time range (`to` exclusive). */
export type ActivityScope = Pick<KnowledgeScope, 'sessions' | 'from' | 'to'>;

/** A question the Knowledge tab asked (mirrored in the web's knowledge-types.ts). */
export interface ActivityQuestion {
  kind: 'question';
  id: string;
  at: number;
  question: string;
  status: KnowledgeQuery['status'];
  error: string | null;
  /** Each fact's verdict, for the counts (the web's `verdictState` names them). */
  /** Each fact's state as Checks reads it (`kind` tells a note from a record). */
  facts: Array<{ kind?: KnowledgeFact['kind']; verdict: Pick<KnowledgeFact['verdict'], 'level' | 'problem'>; repaired: boolean }>;
}

/** A Silica call inside a recorded session (mirrored in the web's knowledge-types.ts). */
export interface ActivityCall extends Omit<ExtensionCall, 'extension'> {
  kind: 'call';
  /** The event's id: the row opens `/s/<sessionId>/e/<id>`. */
  id: string;
  at: number;
  sessionId: string;
  harness: string;
  /** The event's own state; `open` when no result was ever recorded (or only its approval). */
  result: 'ok' | 'failed' | 'denied' | 'open';
}

export type ActivityRow = ActivityQuestion | ActivityCall;

export const ACTIVITY_LIMIT = 100;
export const MAX_ACTIVITY_LIMIT = 500;

/**
 * A call's event as it ends up: a decision rewrites the pending event's type (`approved`, `denied`).
 * Not `tool_call_delegated`: a call handed to the terminal is recorded again as its own
 * `tool_call_completed` when it ends, so listing both would list it twice.
 */
const CALL_TYPES = ['tool_call_pending', 'tool_call_approved', 'tool_call_completed', 'tool_call_failed', 'tool_call_denied'] as const;
const RESULT: Record<(typeof CALL_TYPES)[number], ActivityCall['result']> = {
  tool_call_completed: 'ok',
  tool_call_failed: 'failed',
  tool_call_denied: 'denied',
  tool_call_pending: 'open',
  tool_call_approved: 'open',
};

const TYPE_CLAUSE = `type IN (${CALL_TYPES.map((t) => `'${t}'`).join(', ')})`;

/**
 * Whether a question's scope overlaps the list's: they share a session (all sessions shares every
 * one) and their time ranges meet (`to` exclusive, null open).
 */
export function scopesOverlap(q: ActivityScope, s: ActivityScope): boolean {
  if (s.sessions?.length === 0) return false;
  if (q.sessions !== null && s.sessions !== null && !q.sessions.some((id) => s.sessions!.includes(id))) return false;
  return (q.from ?? -Infinity) < (s.to ?? Infinity) && (s.from ?? -Infinity) < (q.to ?? Infinity);
}

interface QuestionRow { id: string; asked_at: number; question: string; scope_json: string; status: KnowledgeQuery['status']; error: string | null; trace_json: string | null }
interface EventRow { id: string; session_id: string; type: (typeof CALL_TYPES)[number]; timestamp: number; agent_type: string; tool: unknown; input: string | null }

export class ActivityReader {
  private readonly questions;
  private readonly callStatements = new Map<string, ReturnType<Database['prepare']>>();

  constructor(private readonly db: Database) {
    // At most 500 rows (`MAX_KEPT`); read lazily, newest first, and stopped at the limit.
    this.questions = db.prepare('SELECT id, asked_at, question, scope_json, status, error, trace_json FROM knowledge_queries ORDER BY asked_at DESC, id DESC');
  }

  /** The calls' statement for one shape of scope (at most eight), prepared once. */
  private callsStatement(where: string) {
    let stmt = this.callStatements.get(where);
    if (!stmt) {
      stmt = this.db.prepare(
        // Only the name and the input leave SQLite: a call's recorded output can be megabytes.
        `SELECT id, session_id, type, timestamp, agent_type, json_extract(data_json, '$.toolName') AS tool,
           CASE json_type(data_json, '$.toolInput') WHEN 'object' THEN json_extract(data_json, '$.toolInput') END AS input FROM recorded_events WHERE ${where} ORDER BY timestamp DESC, id DESC`,
      );
      this.callStatements.set(where, stmt);
    }
    return stmt;
  }

  /** Both kinds merged, newest first, at most `limit`. */
  read(scope: ActivityScope, limit = ACTIVITY_LIMIT): ActivityRow[] {
    return [...this.asked(scope, limit), ...this.calls(scope, limit)]
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit);
  }

  /** Layman's questions: every one in all sessions over all time, else those whose scope overlaps. */
  private asked(scope: ActivityScope, limit: number): ActivityQuestion[] {
    const out: ActivityQuestion[] = [];
    for (const r of this.questions.iterate() as Iterable<QuestionRow>) {
      if (!scopesOverlap(JSON.parse(r.scope_json) as KnowledgeScope, scope)) continue;
      const trace = JSON.parse(r.trace_json ?? '{}') as { facts?: KnowledgeFact[] };
      out.push({
        kind: 'question', id: r.id, at: r.asked_at, question: r.question, status: r.status, error: r.error,
        facts: (trace.facts ?? []).map((f) => ({ kind: f.kind, verdict: { level: f.verdict.level, ...(f.verdict.problem ? { problem: f.verdict.problem } : {}) }, repaired: f.repaired })),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * The sessions' Silica calls. SQLite narrows to tool-call events that mention `silica` anywhere
   * (by session and time first, on `idx_recorded_events_session`, when the scope has them), newest
   * first; `extensionOf` confirms each, since most such events only mention it (a path, a grep).
   * Iterated, so it stops at the limit.
   */
  private calls(scope: ActivityScope, limit: number): ActivityCall[] {
    // lower(): extensionOf reads a Windows program's name in any case (`SILICA.EXE`), so must this.
    const where = [TYPE_CLAUSE, "instr(lower(data_json), 'silica') > 0"];
    const params: Record<string, unknown> = {};
    if (scope.sessions !== null) {
      where.unshift('session_id IN (SELECT value FROM json_each(@sessions))');
      params.sessions = JSON.stringify(scope.sessions);
    }
    if (scope.from !== null) { where.push('timestamp >= @from'); params.from = scope.from; }
    if (scope.to !== null) { where.push('timestamp < @to'); params.to = scope.to; }
    const rows = this.callsStatement(where.join(' AND ')).iterate(params) as Iterable<EventRow>;
    const out: ActivityCall[] = [];
    for (const r of rows) {
      if (typeof r.tool !== 'string') continue;
      const call = extensionOf(r.tool, r.input === null ? undefined : JSON.parse(r.input));
      if (call?.extension !== 'silica') continue;
      out.push({
        kind: 'call', id: r.id, at: r.timestamp, sessionId: r.session_id, harness: r.agent_type,
        action: call.action, via: call.via, subject: call.subject, result: RESULT[r.type],
      });
      if (out.length >= limit) break;
    }
    return out;
  }
}
