/**
 * A question asked of the knowledge store, kept. Mirrors `KnowledgeScope`
 * (`packages/server/src/knowledge/scope.ts`), the pipeline's types (`pipeline.ts`) and
 * `KnowledgeQuery` (`queries.ts`) by hand (CLAUDE.md "Type duplication").
 */

export interface KnowledgeScope {
  /** Null: every session. */
  sessions: string[] | null;
  /** ms; null: open. `to` is exclusive (a day ends at the next midnight). */
  from: number | null;
  to: number | null;
  interim: boolean;
  tools: boolean;
  /** Read each session in the scope in turn and answer in parts. Absent (kept before Thorough) is false. */
  thorough?: boolean;
}

export interface KnowledgeVerdict {
  level: string;
  verified: boolean;
  problem?: string;
  detail: string;
  checkedAt: string;
  cached: boolean;
  sourceRev?: string;
}

export type KnowledgeFactKind = 'turn' | 'interim' | 'tools' | 'session' | 'note' | 'unknown';

/** Layman's record of the note a fact is from (mirror of the server's `FactNote`). */
export interface KnowledgeFactNote {
  id: string;
  expiresAt: number;
  queryId: string | null;
}

export interface KnowledgeFact {
  n: number;
  key: string;
  kind: KnowledgeFactKind;
  sessionId: string | null;
  promptEventId: string | null;
  sessionName: string;
  harness: string;
  at: number | null;
  title: string;
  value: string;
  verdict: KnowledgeVerdict;
  repaired: boolean;
  cited: boolean;
  /** A note's record, for a fact from `notes/` (absent for a note deleted since). */
  note?: KnowledgeFactNote;
}

export type KnowledgeStepKind = 'prepare' | 'plan' | 'lookup' | 'repair' | 'answer';

export interface KnowledgeStep {
  kind: KnowledgeStepKind;
  startedAt: number;
  ms: number | null;
  ok: boolean | null;
  detail: string;
}

export interface KnowledgeQuery {
  id: string;
  askedAt: number;
  question: string;
  scope: KnowledgeScope;
  /** The thread's first question's id (a first question's own). */
  threadId: string;
  /** The exchange this one follows; null for a thread's first (or when that one was deleted). */
  parentId: string | null;
  /** The exchange whose checked facts this one answered again; else null. */
  reanswerOf: string | null;
  /** The model asked for; `''` is Settings' model. */
  modelChoice: string;
  status: 'running' | 'done' | 'failed';
  answer: string | null;
  model: string | null;
  tokens: { input: number; output: number } | null;
  latencyMs: number | null;
  steps: KnowledgeStep[];
  facts: KnowledgeFact[];
  queries: string[];
  coverage: string | null;
  left: number;
  missing: number;
  error: string | null;
  /** A note the answer proposed, for Remember or Dismiss; else null. */
  proposedNote: string | null;
  /** What the person did with it; absent while it is open. */
  noteState?: 'saved' | 'dismissed';
  /** `silica_lookup` calls made: kept in the trace, not shown (0 for an exchange kept before it was counted). */
  lookupCalls: number;
}

/** A kept question without its trace (`GET /api/knowledge/threads/:id` lists a thread's). */
export type KnowledgeQuerySummary = Pick<
  KnowledgeQuery,
  'id' | 'askedAt' | 'question' | 'scope' | 'status' | 'answer' | 'model' | 'tokens' | 'latencyMs' | 'error'
  | 'threadId' | 'parentId' | 'reanswerOf' | 'modelChoice'
>;

/** `GET /api/knowledge/queries`: a thread, as its first kept exchange, how many it has, and its latest. */
export interface KnowledgeThreadSummary extends KnowledgeQuerySummary {
  exchanges: number;
  lastId: string;
  lastAt: number;
  /** How the latest exchange stands (`status` is the first's). */
  lastStatus: KnowledgeQuery['status'];
}

/** A note's most characters (the server's `MAX_NOTE_CHARS`). */
export const NOTE_MAX = 1_000;

/** A note: what the person taught the tab (mirrors `KnowledgeNoteView` in packages/server/src/knowledge/notes.ts). */
export interface KnowledgeNote {
  id: string;
  text: string;
  createdAt: number;
  /** Its last save (an edit or a Renew): its attestation runs `silica.noteDays` from here. */
  updatedAt: number;
  /** The exchange it was made in; null when written in Settings. */
  queryId: string | null;
  /** When it stops being the person's word (`updatedAt` + `silica.noteDays`). */
  expiresAt: number;
}

/** `POST /api/knowledge/scope`. */
export interface KnowledgeScopeInfo {
  sessions: number;
  turns: number;
  behind: number;
  missing: number;
  prefixes: number;
  tooWide: boolean;
  /** The store was written by an older Layman: questions work, but Update should be run. */
  outdated: boolean;
}

/**
 * `POST /api/knowledge/activity` (or `GET`; mirror of `packages/server/src/knowledge/activity.ts`): every Silica
 * action Layman knows of, newest first. A question the Knowledge tab asked (actor Layman)…
 */
export interface ActivityQuestion {
  kind: 'question';
  id: string;
  at: number;
  question: string;
  status: KnowledgeQuery['status'];
  error: string | null;
  facts: Array<{ kind?: KnowledgeFactKind; verdict: Pick<KnowledgeVerdict, 'level' | 'problem'>; repaired: boolean }>;
}

/** …or a Silica call recorded in a session (actor that session), as `extensionOf` read it. */
export interface ActivityCall {
  kind: 'call';
  id: string;
  at: number;
  sessionId: string;
  harness: string;
  action: string;
  via: 'mcp' | 'tool' | 'shell';
  subject: string;
  result: 'ok' | 'failed' | 'denied' | 'open';
}

export type ActivityRow = ActivityQuestion | ActivityCall;
