import type { DbHealth } from '../db/health.js';
import type { KnowledgeMessage } from '../knowledge/routes.js';
// Re-exports of shared types
export type { TimelineEvent, EventType, EventData, EventSummary } from '../events/types.js';
export type { SessionInfo } from '../events/store.js';
export type { AnalysisResult, AnalysisRequest, AnalysisConfig, LaymansResult } from '../analysis/types.js';
export type {
  HookInputBase,
  PreToolUseInput,
  PostToolUseInput,
  PostToolUseFailureInput,
  PermissionRequestInput,
  NotificationInput,
  SessionStartInput,
  SessionEndInput,
  StopInput,
  UserPromptSubmitInput,
  SubagentStartInput,
  SubagentStopInput,
  ApprovalDecision,
} from '../hooks/types.js';
export type { PendingApproval, PendingApprovalDTO } from '../hooks/pending.js';
export type { LaymanConfig } from '../config/schema.js';
export type { BookmarkFolder, Bookmark, RecordedSession, QAEntry, HighlightFolder, Highlight } from '../db/types.js';
export type { SessionTimeMetrics } from '../db/time-metrics.js';
export type { DriftLevel, DriftState, DriftThresholds, DriftCheckResult, DriftPreToolUseResult } from '../drift/types.js';
export type { LiveStream, StreamDelta } from '../stream/live.js';
export type * from '../netobs/types.js';

// WebSocket protocol types
import type { TimelineEvent } from '../events/types.js';
import type { AnalysisResult } from '../analysis/types.js';
import type { PendingApprovalDTO } from '../hooks/pending.js';
import type { ApprovalDecision } from '../hooks/types.js';
import type { ConfigUpdate, LaymanConfig } from '../config/schema.js';
import type { LaymansResult } from '../analysis/types.js';
import type { SessionInfo } from '../events/store.js';
import type { BookmarkFolder, Bookmark, HighlightFolder, Highlight } from '../db/types.js';
import type { DriftState } from '../drift/types.js';
import type { LiveStream } from '../stream/live.js';
import type { SyncStatus, HostStats } from '../sync/protocol.js';
import type { NetRange, NetServerMessage, RulesOp } from '../netobs/index.js';

export interface SessionStatus {
  connected: boolean;
  sessionId?: string;
  cwd?: string;
  pendingCount: number;
  eventCount: number;
  permissionMode?: string;
  uptime: number;
}

export interface OptionalClientStatus {
  id: string;
  name: string;
  detected: boolean;
  commandInstalled: boolean;
  commandUpToDate: boolean;
  hooksInstalled?: boolean;
  hooksUpToDate?: boolean;
  declined?: boolean;
  /** Sessions recorded from this harness in the DB (preserved even if uninstalled). */
  recordedSessionCount?: number;
}

export interface SetupStatus {
  hooksInstalled: boolean;
  hooksUpToDate: boolean;
  commandInstalled: boolean;
  commandUpToDate: boolean;
  statusLineInstalled: boolean;
  statusLineUpToDate: boolean;
  claudeCodeDeclined?: boolean;
  /** Recorded-session count for Claude Code (not an optional client). */
  claudeCodeRecordedSessions?: number;
  optionalClients: OptionalClientStatus[];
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
  /** knowledge:store: Generate / Update progress (at most every 250 ms), then their end with a result or an error; also sent after Remove.
   *  knowledge:query: a question as it runs (at most every 100 ms) and when it ends. */
  | KnowledgeMessage
  | { type: 'sync:status'; status: SyncStatus }
  | { type: 'sync:hosts'; hosts: HostStats[] }
  /** The database's last check: on connect and at every change. */
  | { type: 'db:health'; health: DbHealth }
  // Network views of glove sessions (netobs/): list on connect, the rest per subscription.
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
  /** Change one glove session's rules.json; answered with `net:rules:result` to this socket. */
  | { type: 'net:rules:apply'; token: string; op: RulesOp; opId: string };
