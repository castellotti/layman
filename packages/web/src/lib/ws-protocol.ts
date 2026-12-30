import type {
  TimelineEvent,
  AnalysisResult,
  LaymansResult,
  PendingApprovalDTO,
  ApprovalDecision,
  ConfigUpdate,
  LaymanConfig,
  SessionStatus,
  BookmarkFolder,
  Bookmark,
  HighlightFolder,
  Highlight,
  DriftState,
  LiveStream,
  SyncStatus,
  HostStats,
} from './types.js';
import type { NetRange, NetServerMessage, RulesOp } from './netobs-types.js';
import type { StoreOp, StoreProgress, StoreResult } from './knowledge-format.js';
import type { KnowledgeNote, KnowledgeQuery } from './knowledge-types.js';

/** Mirrors `KnowledgeStoreMessage` in packages/server/src/knowledge/routes.ts. */
export interface KnowledgeStoreMessage {
  type: 'knowledge:store';
  running: StoreProgress | null;
  op?: StoreOp;
  result?: StoreResult;
  error?: string;
}

/** Mirrors `KnowledgeQueryMessage` in packages/server/src/knowledge/routes.ts. */
export interface KnowledgeQueryMessage {
  type: 'knowledge:query';
  query: KnowledgeQuery;
}

/** Mirrors `KnowledgeNotesMessage` in packages/server/src/knowledge/routes.ts: every note, after any changed. */
export interface KnowledgeNotesMessage {
  type: 'knowledge:notes';
  notes: KnowledgeNote[];
}

/** Mirrors `DbHealth` in packages/server/src/db/health.ts. */
export interface DbHealth {
  state: 'unchecked' | 'ok' | 'repaired' | 'damaged';
  checkedAt: number | null;
  problems: string[];
  indexes: string[];
  missingRows: number;
  backup: string | null;
  detail: string | null;
  dismissed: boolean;
}

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  lastSeen: number;
  agentType: string;
  active?: boolean;
  opencodeUrl?: string;
  sessionName?: string;
  /** Origin host (multi-host sync). Absent/local for own sessions. */
  hostId?: string;
  hostName?: string;
  /** True for a session surfaced from a remote via central's presence registry. */
  remote?: boolean;
  /** True while the session has recorded only start-up noise (instructions, settings). Server: `events/quiet.ts`. */
  quiet?: boolean;
}

export type ServerMessage =
  | { type: 'event:new'; event: TimelineEvent }
  | { type: 'event:update'; eventId: string; updates: Partial<TimelineEvent> }
  | { type: 'approval:pending'; approval: PendingApprovalDTO }
  | { type: 'approval:resolved'; approvalId: string; decision: ApprovalDecision }
  | { type: 'analysis:start'; eventId: string }
  | { type: 'analysis:result'; eventId: string; result: AnalysisResult }
  | { type: 'analysis:error'; eventId: string; error: string }
  | { type: 'laymans:start'; eventId: string }
  | { type: 'laymans:result'; eventId: string; result: LaymansResult }
  | { type: 'laymans:error'; eventId: string; error: string }
  | { type: 'session:status'; status: SessionStatus }
  | { type: 'session:config'; config: LaymanConfig }
  | { type: 'sessions:list'; sessions: SessionInfo[] }
  | { type: 'session:activated'; sessionId: string }
  | { type: 'session:deactivated'; sessionId: string }
  | { type: 'connected'; serverVersion: string; eventCount: number }
  | { type: 'bookmarks:state'; folders: BookmarkFolder[]; bookmarks: Bookmark[] }
  | { type: 'bookmarks:folder:created'; folder: BookmarkFolder }
  | { type: 'bookmarks:folder:updated'; folder: BookmarkFolder }
  | { type: 'bookmarks:folder:deleted'; folderId: string }
  | { type: 'bookmarks:created'; bookmark: Bookmark }
  | { type: 'bookmarks:updated'; bookmark: Bookmark }
  | { type: 'bookmarks:deleted'; bookmarkId: string }
  | { type: 'highlights:state'; folders: HighlightFolder[]; highlights: Highlight[] }
  | { type: 'highlights:folder:created'; folder: HighlightFolder }
  | { type: 'highlights:folder:updated'; folder: HighlightFolder }
  | { type: 'highlights:folder:deleted'; folderId: string }
  | { type: 'highlights:created'; highlight: Highlight }
  | { type: 'highlights:updated'; highlight: Highlight }
  | { type: 'highlights:deleted'; highlightId: string }
  | { type: 'drift:update'; sessionId: string; state: DriftState }
  | { type: 'stream:update'; sessionId: string; stream: LiveStream }
  | { type: 'stream:end'; sessionId: string }
  /** The knowledge store's Generate / Update progress, then its end (a result or an error); also sent after Remove. */
  | KnowledgeStoreMessage
  /** A question as it runs (at most every 100 ms) and when it ends. */
  | KnowledgeQueryMessage
  /** Every note, after one was added, edited, renewed or deleted. */
  | KnowledgeNotesMessage
  | { type: 'sync:status'; status: SyncStatus }
  | { type: 'sync:hosts'; hosts: HostStats[] }
  /** The database's last check: on connect and at every change. */
  | { type: 'db:health'; health: DbHealth }
  // Network views of glove sessions: list on connect, the rest per subscription.
  | NetServerMessage;

export type ClientMessage =
  | { type: 'approval:decide'; approvalId: string; decision: ApprovalDecision }
  | { type: 'analysis:request'; eventId: string; depth: 'quick' | 'detailed'; model?: string }
  | { type: 'laymans:request'; eventId: string; depth: 'quick' | 'detailed'; model?: string }
  | { type: 'both:request'; eventId: string; depth: 'quick' | 'detailed'; model?: string }
  | { type: 'analysis:ask'; eventId: string; question: string }
  | { type: 'config:update'; config: ConfigUpdate }
  | { type: 'setup:install'; clients?: string[] }
  | { type: 'bookmarks:get' }
  | { type: 'drift:reset'; sessionId: string }
  | { type: 'drift:dismiss'; sessionId: string; approvalId: string }
  | { type: 'drift:dismiss-item'; sessionId: string; category: 'indicator' | 'patternBreak' | 'phantomReference' | 'violation'; value: string }
  /**
   * Network data for one glove session at a time per socket; null unsubscribes. With a
   * `range`, only that window's records (`netobs/range.ts`); without one, All records.
   */
  | { type: 'net:subscribe'; token: string | null; range?: NetRange | null }
  | { type: 'net:rules:apply'; token: string; op: RulesOp; opId: string };
