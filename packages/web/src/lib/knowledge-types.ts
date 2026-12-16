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

export type KnowledgeFactKind = 'turn' | 'interim' | 'tools' | 'session' | 'unknown';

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
}

/** `GET /api/knowledge/queries`: a kept question without its trace. */
export type KnowledgeQuerySummary = Pick<
  KnowledgeQuery,
  'id' | 'askedAt' | 'question' | 'scope' | 'status' | 'answer' | 'model' | 'tokens' | 'latencyMs' | 'error'
>;

/** `POST /api/knowledge/scope`. */
export interface KnowledgeScopeInfo {
  sessions: number;
  turns: number;
  behind: number;
  missing: number;
  prefixes: number;
  tooWide: boolean;
}
