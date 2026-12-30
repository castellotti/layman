import type BetterSqlite3 from 'better-sqlite3';
import type { Database } from './database.js';
import type { TimelineEvent } from '../events/types.js';
import type { EventStore } from '../events/store.js';
import { redactString } from '../pii/filter.js';
import { QUIET_EVENT_TYPES } from '../events/quiet.js';

export interface QARecord {
  question: string;
  answer: string;
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number | null;
}

/**
 * Count recorded sessions per harness (agent_type) from the database.
 *
 * Used by the setup-status route so the UI can reassure the user that a
 * harness's history is preserved even when the harness is no longer installed
 * on this machine (e.g. after a home-folder restore onto a fresh OS). The DB is
 * the source of truth here — records never depend on the harness still being
 * present. Returns a map like `{ 'claude-code': 413, 'cline': 8, ... }`.
 */
export function countRecordedSessionsByAgentType(db: Database): Record<string, number> {
  const rows = db
    .prepare('SELECT agent_type, COUNT(*) AS n FROM recorded_sessions GROUP BY agent_type')
    .all() as Array<{ agent_type: string; n: number }>;
  const counts: Record<string, number> = {};
  for (const { agent_type, n } of rows) counts[agent_type] = n;
  return counts;
}

/**
 * A probe for `EventStore.setHistoryProbe`: whether a session's recording holds anything other
 * than quiet events (`events/quiet.ts`), so a session already at work before a restart is not
 * listed as quiet when its first hook after it is a status-line update.
 */
export function recordedActivityProbe(db: Database): (sessionId: string) => boolean {
  const quiet = [...QUIET_EVENT_TYPES];
  const stmt = db.prepare(
    `SELECT 1 FROM recorded_events WHERE session_id = ? AND type NOT IN (${quiet.map(() => '?').join(', ')}) LIMIT 1`,
  );
  // A watcher's late event must not throw from its timer because the server has stopped.
  return (sessionId) => db.open && stmt.get(sessionId, ...quiet) !== undefined;
}

/**
 * A session's recorded subagents, oldest first (by each one's first event): the order `EventStore`
 * numbers them in, so a restart carries on the numbering and history recorded before numbering
 * existed is numbered the same way.
 */
export function recordedSubagentsProbe(db: Database): (sessionId: string) => string[] {
  const stmt = db.prepare(
    `SELECT json_extract(data_json, '$.subagentId') AS sid, MIN(timestamp) AS first
       FROM recorded_events
      WHERE session_id = ? AND json_extract(data_json, '$.subagentId') IS NOT NULL
      GROUP BY sid ORDER BY first`,
  );
  return (sessionId) => (db.open ? (stmt.all(sessionId) as { sid: string }[]).map((r) => r.sid) : []);
}

export class SessionRecorder {
  private upsertSession: BetterSqlite3.Statement<unknown[]>;
  private insertEvent: BetterSqlite3.Statement<unknown[]>;
  private updateEvent: BetterSqlite3.Statement<unknown[]>;
  private updateSessionCwd: BetterSqlite3.Statement<unknown[]>;
  private fillSessionModel: BetterSqlite3.Statement<unknown[]>;
  private fillSessionName: BetterSqlite3.Statement<unknown[]>;
  private insertQA: BetterSqlite3.Statement<unknown[]>;
  private importFilter?: (event: TimelineEvent) => TimelineEvent;

  constructor(
    private db: Database,
    private getRecordingEnabled: () => boolean,
    private getPiiFilterEnabled: () => boolean = () => false,
    /** Told of each failed write, which is otherwise silent. */
    private onError: (err: unknown) => void = () => {},
  ) {
    this.upsertSession = db.prepare(`
      INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen)
      VALUES (?, '', ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen
    `);

    this.insertEvent = db.prepare(`
      INSERT OR IGNORE INTO recorded_events
        (id, session_id, type, timestamp, agent_type, data_json, analysis_json, laymans_json, risk_level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.updateEvent = db.prepare(`
      UPDATE recorded_events
      SET type = ?, analysis_json = ?, laymans_json = ?, risk_level = ?, data_json = ?
      WHERE id = ?
    `);

    this.updateSessionCwd = db.prepare(`
      UPDATE recorded_sessions SET cwd = ?, agent_type = ?, last_seen = ? WHERE session_id = ?
    `);

    this.fillSessionModel = db.prepare(`
      UPDATE recorded_sessions SET session_model = ?
      WHERE session_id = ? AND (session_model IS NULL OR session_model = '')
    `);

    this.fillSessionName = db.prepare(`
      UPDATE recorded_sessions SET session_name = ?
      WHERE session_id = ? AND (session_name IS NULL OR session_name = '')
    `);

    this.insertQA = db.prepare(`
      INSERT INTO recorded_qa
        (event_id, session_id, question, answer, model, tokens_in, tokens_out, latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  /**
   * The PII filter for events that reach the database without passing through
   * `EventStore` (history import, a JSON file import). Live events are filtered
   * by the store; these would otherwise be stored exactly as parsed.
   */
  setImportFilter(filter: (event: TimelineEvent) => TimelineEvent): void {
    this.importFilter = filter;
  }

  /** Apply the import filter (a no-op until one is set). */
  filterImported(events: TimelineEvent[]): TimelineEvent[] {
    const filter = this.importFilter;
    return filter ? events.map(filter) : events;
  }

  attach(store: EventStore): void {
    store.on('event:new', (event: TimelineEvent) => {
      if (!this.getRecordingEnabled()) return;
      try {
        this.upsertSession.run(event.sessionId, event.agentType, event.timestamp, event.timestamp);
        this.insertEvent.run(
          event.id,
          event.sessionId,
          event.type,
          event.timestamp,
          event.agentType,
          JSON.stringify(event.data),
          event.analysis ? JSON.stringify(event.analysis) : null,
          event.laymans ? JSON.stringify(event.laymans) : null,
          event.riskLevel ?? null,
        );

        // Persist session metadata from session_metrics events
        if (event.type === 'session_metrics') {
          const updates: string[] = [];
          const values: (string | null)[] = [];
          if (event.data.modelId !== undefined) {
            updates.push('session_model = ?');
            values.push(event.data.modelId ?? null);
          }
          if (event.data.modelDisplayName !== undefined) {
            updates.push('session_model_display_name = ?');
            values.push(event.data.modelDisplayName ?? null);
          }
          if (event.data.sessionName !== undefined) {
            updates.push('session_name = ?');
            values.push(event.data.sessionName ?? null);
          }
          if (updates.length > 0) {
            values.push(event.sessionId);
            this.db.prepare(
              `UPDATE recorded_sessions SET ${updates.join(', ')} WHERE session_id = ?`
            ).run(...values);
          }
        }

        // Session-start events carry the model the harness launched with. Record
        // it as a fallback so the session's model is known even for harnesses
        // that never emit session_metrics (no StatusLine). Fill-if-empty only:
        // a later session_metrics event supplies the richer display name and
        // must win, so this never overwrites an already-recorded model.
        if (event.type === 'session_start' && event.data.model) {
          this.fillSessionModel.run(event.data.model, event.sessionId);
        }
      } catch (err) {
        // Non-fatal: recording failure should not disrupt the live session
        this.onError(err);
      }
    });

    store.on('event:update', (event: TimelineEvent) => {
      if (!this.getRecordingEnabled()) return;
      try {
        this.updateEvent.run(
          event.type,
          event.analysis ? JSON.stringify(event.analysis) : null,
          event.laymans ? JSON.stringify(event.laymans) : null,
          event.riskLevel ?? null,
          JSON.stringify(event.data),
          event.id,
        );
      } catch (err) {
        // Non-fatal
        this.onError(err);
      }
    });

    store.on('sessions:changed', (sessions: Array<{ sessionId: string; cwd: string; agentType: string; lastSeen: number; sessionName?: string }>) => {
      if (!this.getRecordingEnabled()) return;
      try {
        const piiFilter = this.getPiiFilterEnabled();
        for (const s of sessions) {
          if (s.cwd) {
            this.updateSessionCwd.run(piiFilter ? redactString(s.cwd) : s.cwd, s.agentType, s.lastSeen, s.sessionId);
          }
          // A passive watcher's sandbox label (glove env id) rides on the session
          // map, not on any event, and the only event-carried session_name is the
          // Claude Code StatusLine's session_metrics — which no passive harness
          // emits. Persist it here (fill-if-empty, like session_model) so a
          // live-recorded gloved session keeps its env-id tag in history, matching
          // what importSession() already writes for imported ones. Backfills on the
          // next tick if the session row didn't exist yet, exactly as cwd does.
          if (s.sessionName) {
            this.fillSessionName.run(s.sessionName, s.sessionId);
          }
        }
      } catch (err) {
        // Non-fatal
        this.onError(err);
      }
    });
  }

  saveEventsFromMemory(events: TimelineEvent[]): void {
    if (events.length === 0) return;
    const upsertSess = this.db.prepare(`
      INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen)
      VALUES (?, '', ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)
    `);
    const insertEv = this.db.prepare(`
      INSERT OR IGNORE INTO recorded_events
        (id, session_id, type, timestamp, agent_type, data_json, analysis_json, laymans_json, risk_level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      for (const event of events) {
        upsertSess.run(event.sessionId, event.agentType, event.timestamp, event.timestamp);
        insertEv.run(
          event.id,
          event.sessionId,
          event.type,
          event.timestamp,
          event.agentType,
          JSON.stringify(event.data),
          event.analysis ? JSON.stringify(event.analysis) : null,
          event.laymans ? JSON.stringify(event.laymans) : null,
          event.riskLevel ?? null,
        );
      }
    });
    tx();
  }

  recordQA(eventId: string, sessionId: string, qa: QARecord): void {
    if (!this.getRecordingEnabled()) return;
    try {
      this.insertQA.run(
        eventId,
        sessionId,
        qa.question,
        qa.answer,
        qa.model,
        qa.tokensIn,
        qa.tokensOut,
        qa.latencyMs,
        Date.now(),
      );
    } catch (err) {
      // Non-fatal
      this.onError(err);
    }
  }

  /**
   * Import a historical session from transcript data.
   * Uses INSERT OR IGNORE for events (idempotent) and never downgrades
   * a live session's source to 'imported'. Events are PII-filtered here
   * (`setImportFilter`), since they never pass through `EventStore`.
   */
  importSession(
    sessionId: string,
    cwd: string,
    agentType: string,
    parsed: TimelineEvent[],
    source: string,
    sessionName?: string,
  ): void {
    if (parsed.length === 0) return;
    const events = this.filterImported(parsed);
    const upsertSess = this.db.prepare(`
      INSERT INTO recorded_sessions (session_id, cwd, agent_type, started_at, last_seen, source, session_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        last_seen = MAX(last_seen, excluded.last_seen),
        cwd = CASE WHEN recorded_sessions.cwd = '' THEN excluded.cwd ELSE recorded_sessions.cwd END,
        source = CASE WHEN recorded_sessions.source = 'live' THEN 'live' ELSE excluded.source END,
        session_name = COALESCE(recorded_sessions.session_name, excluded.session_name)
    `);
    const insertEv = this.db.prepare(`
      INSERT OR IGNORE INTO recorded_events
        (id, session_id, type, timestamp, agent_type, data_json, analysis_json, laymans_json, risk_level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const startedAt = events[0].timestamp;
    const lastSeen = events[events.length - 1].timestamp;
    const filteredCwd = this.getPiiFilterEnabled() ? redactString(cwd) : cwd;
    const tx = this.db.transaction(() => {
      upsertSess.run(sessionId, filteredCwd, agentType, startedAt, lastSeen, source, sessionName ?? null);
      for (const event of events) {
        insertEv.run(
          event.id,
          event.sessionId,
          event.type,
          event.timestamp,
          event.agentType,
          JSON.stringify(event.data),
          event.analysis ? JSON.stringify(event.analysis) : null,
          event.laymans ? JSON.stringify(event.laymans) : null,
          event.riskLevel ?? null,
        );
      }
    });
    tx();
  }
}
