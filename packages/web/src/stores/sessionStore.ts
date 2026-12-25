import { create } from 'zustand';
import type { TimelineEvent, PendingApprovalDTO, LaymanConfig, SessionStatus, SetupStatus, BookmarkFolder, Bookmark, HighlightFolder, Highlight, SessionTimeMetrics, SessionAccessLog, SessionMetrics, DriftState, LiveStream, ResolvedId, SyncStatus, HostStats } from '../lib/types.js';
import type { SessionInfo } from '../lib/ws-protocol.js';
import type { NetRange } from '../lib/netobs-types.js';
import { arrivalNetToken, rangeKey, sameRange } from '../lib/net-state.js';
import { useNetStore } from './netStore.js';
import { newestSession, type DashboardSortMode } from '../lib/session-state.js';
import { gloveLaymanSession, gloveLive, selectGlove, selectedGloveName, sessionNameOf } from '../lib/session-selection.js';
import type { LaymanRoute, RouteOptions, ViewName } from '../lib/layman-url.js';
import { extractTurn } from '../lib/turns.js';
import { pairFor } from '../lib/event-pairing.js';

function computeHighlightedEventIds(highlights: Highlight[]): Set<string> {
  const ids = new Set<string>();
  for (const h of highlights) {
    ids.add(h.promptEventId);
    ids.add(h.responseEventId);
  }
  return ids;
}

export type ViewMode =
  | 'dashboard' | 'stream' | 'flowchart' | 'sessions' | 'prompts'
  // The activity map of one session: an exclusive full-content view, like Flow.
  | 'activity'
  // Network views of glove sessions: exclusive full-content views, like Flow.
  | 'network' | 'map' | 'topology' | 'trace'
  // Styx (Matrix views): exclusive session views, shown when `styx.enabled`.
  | 'matrix' | 'matrix2d' | 'matrix3d'
  // Styx (Gibson views): the same, a second group.
  | 'gibson' | 'gibson2d' | 'gibson3d'
  // Knowledge (Silica): questions to the knowledge store, scoped by the tab's own choice; shown when `silica.enabled`.
  | 'knowledge';

export const NETWORK_VIEW_MODES: readonly ViewMode[] = ['network', 'map', 'topology', 'trace'];

export function isNetworkView(mode: ViewMode): boolean {
  return (NETWORK_VIEW_MODES as readonly string[]).includes(mode);
}

export const MATRIX_VIEW_MODES: readonly ViewMode[] = ['matrix', 'matrix2d', 'matrix3d'];

export function isMatrixView(mode: ViewMode): boolean {
  return (MATRIX_VIEW_MODES as readonly string[]).includes(mode);
}

export const GIBSON_VIEW_MODES: readonly ViewMode[] = ['gibson', 'gibson2d', 'gibson3d'];

export function isGibsonView(mode: ViewMode): boolean {
  return (GIBSON_VIEW_MODES as readonly string[]).includes(mode);
}

/** Views that show one session open in the app (`activeSessionId`), addressed as `/s/<id>?view=…`. */
const SESSION_VIEW_MODES: readonly ViewMode[] = ['stream', 'flowchart', 'activity', ...MATRIX_VIEW_MODES, ...GIBSON_VIEW_MODES];

export function isSessionView(mode: ViewMode): boolean {
  return (SESSION_VIEW_MODES as readonly string[]).includes(mode);
}

/** Views that take over the whole content area, outside the Dashboard/Logs layout. */
export function isExclusiveView(mode: ViewMode): boolean {
  return mode === 'flowchart' || mode === 'activity' || mode === 'sessions' || mode === 'prompts' || mode === 'knowledge'
    || isNetworkView(mode) || isMatrixView(mode) || isGibsonView(mode);
}

// ─── Expanding-interface layout state ──────────────────────────────────────

export interface SplitOverrides {
  session?: number;
  dashboard?: number;
  investigation?: number;
}

export interface PanelLayout {
  showDashboard: boolean;
  showLogs: boolean;
  showInvestigation: boolean;
  investigationPresentation: 'docked' | 'drawer';
  dashboardWidth: number;
  sessionListWidth: number;
  investigationWidth: number;
  logsDockThreshold: number;
  viewportWidth: number;
}

const DEFAULT_PANEL_LAYOUT: PanelLayout = {
  showDashboard: true,
  showLogs: false,
  showInvestigation: false,
  investigationPresentation: 'drawer',
  dashboardWidth: 0,
  sessionListWidth: 0,
  investigationWidth: 480,
  logsDockThreshold: 0,
  viewportWidth: 0,
};

// The Logs rows once had a second, minimap-only "Highlight" kept here. The real
// highlight (server-backed, shown in Prompts) now drives the minimap; drop the old key.
try { if (typeof localStorage !== 'undefined') localStorage.removeItem('layman.logHighlightedEventIds'); } catch { /* non-fatal */ }

// flowchartOpen/bookmarksOpen/promptsOpen are derived from viewMode and kept in
// sync on every state change that touches it, so existing boolean-reading consumers keep working
// off a single source of truth instead of three independently-settable flags.
function viewModeFlags(mode: ViewMode) {
  return {
    flowchartOpen: mode === 'flowchart',
    bookmarksOpen: mode === 'sessions',
    promptsOpen: mode === 'prompts',
  };
}

// ─── URL ↔ view mode ───────────────────────────────────────────────────────
// The URL grammar's `?view=` names are user-facing and stable; ViewMode is
// internal and predates them. These two maps are the only place they meet.

const VIEW_NAME_BY_MODE: Record<ViewMode, ViewName> = {
  dashboard: 'dashboard',
  stream: 'logs',
  flowchart: 'flow',
  activity: 'activity',
  sessions: 'sessions',
  prompts: 'prompts',
  network: 'network',
  map: 'map',
  topology: 'topology',
  trace: 'trace',
  matrix: 'matrix',
  matrix2d: 'matrix2d',
  matrix3d: 'matrix3d',
  gibson: 'gibson',
  gibson2d: 'gibson2d',
  gibson3d: 'gibson3d',
  knowledge: 'knowledge',
};

const MODE_BY_VIEW_NAME: Record<ViewName, ViewMode> = {
  dashboard: 'dashboard',
  logs: 'stream',
  flow: 'flowchart',
  activity: 'activity',
  sessions: 'sessions',
  prompts: 'prompts',
  network: 'network',
  map: 'map',
  topology: 'topology',
  trace: 'trace',
  matrix: 'matrix',
  matrix2d: 'matrix2d',
  matrix3d: 'matrix3d',
  gibson: 'gibson',
  gibson2d: 'gibson2d',
  gibson3d: 'gibson3d',
  knowledge: 'knowledge',
};

export function viewNameForMode(mode: ViewMode): ViewName {
  return VIEW_NAME_BY_MODE[mode];
}

export function viewModeForName(name: ViewName): ViewMode {
  return MODE_BY_VIEW_NAME[name];
}

/**
 * The Knowledge tab addressed by its range (`/?view=knowledge&from=…`): no question shown and the range
 * the link names. The sessions are the tab's and not in the address, so they are kept (Back from a call
 * opened in Logs must find the scope as it was left); an old `/s/<id>?view=knowledge` names one session.
 */
function knowledgeArrival(opts: RouteOptions, sessionId: string | null = null): Partial<SessionState> {
  // Not `knowledgeActivity` either, for the same Back.
  return {
    viewMode: 'knowledge', ...viewModeFlags('knowledge'),
    viewingSessionId: null, selectedTurnPromptEventId: null, selectedHighlightId: null,
    knowledgeQueryId: null, knowledgeRange: opts.range ?? null,
    ...(sessionId ? { knowledgeSessions: [sessionId] } : {}),
  };
}

/** The base URL this instance advertises for links it generates. */
export function instanceUrlOf(config: LaymanConfig | null): string {
  const configured = config?.publicUrl?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  // Correct for the common single-machine case, and for a hub browsed over the LAN.
  return typeof window !== 'undefined' ? window.location.origin : '';
}

/**
 * A session's events, preferring the recorded copy. Falls back to whatever the
 * live store holds, which is the only source when sessionRecording is off.
 *
 * Exported so every session-opening path (route hydration, the sidebar's
 * `handleSelectSession`) shares one fetch+fallback instead of keeping
 * independent copies that can silently diverge.
 */
export async function fetchSessionEvents(
  sessionId: string,
): Promise<{ events: TimelineEvent[]; metrics: SessionTimeMetrics | null }> {
  try {
    const [evRes, metricsRes] = await Promise.all([
      fetch(`/api/bookmarks/sessions/${encodeURIComponent(sessionId)}/events`),
      fetch(`/api/bookmarks/sessions/${encodeURIComponent(sessionId)}/time-metrics`),
    ]);
    const evData = await evRes.json() as { events?: TimelineEvent[] };
    const metrics = metricsRes.ok ? await metricsRes.json() as SessionTimeMetrics : null;
    return { events: evData.events ?? [], metrics };
  } catch {
    return { events: [], metrics: null };
  }
}

/**
 * A session's recorded events only, no time-metrics: the whole session, or with `limit` only the
 * most recent `limit` (oldest first); `lean` leaves out outputs and transcripts. `fetchSessionEvents`
 * pairs events with a `/time-metrics` request; the Dashboard preview's bounded tail and the activity
 * board need neither. `null` when the session is not recorded (yet) or the request failed, so a
 * caller can try again rather than take it for an empty session.
 */
export async function fetchRecordedSessionEvents(
  sessionId: string,
  options: { limit?: number; lean?: boolean } = {},
): Promise<TimelineEvent[] | null> {
  try {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.lean) params.set('lean', '1');
    const query = params.toString() ? `?${params}` : '';
    const res = await fetch(`/api/bookmarks/sessions/${encodeURIComponent(sessionId)}/events${query}`);
    if (!res.ok) return null;
    const data = await res.json() as { events?: TimelineEvent[] };
    return data.events ?? [];
  } catch {
    return null;
  }
}

/** How many updates to events the store does not hold it keeps (see `lateUpdates`). */
const LATE_UPDATES = 500;

interface ResolveOutcome {
  resolved: ResolvedId | null;
  /** Populated when the server returned 409 — the prefix names more than one entity. */
  candidates?: ResolvedId[];
}

async function resolveRouteId(id: string): Promise<ResolveOutcome> {
  try {
    const res = await fetch(`/api/resolve?id=${encodeURIComponent(id)}`);
    if (res.status === 409) {
      const body = await res.json() as { candidates?: ResolvedId[] };
      return { resolved: null, candidates: body.candidates ?? [] };
    }
    if (!res.ok) return { resolved: null };
    return { resolved: await res.json() as ResolvedId };
  } catch {
    return { resolved: null };
  }
}

/** Message for a 409 — distinct from "not found" since the entity does exist. */
function ambiguousIdMessage(id: string, candidates: ResolvedId[]): string {
  const kinds = [...new Set(candidates.map((c) => c.kind))].join(', ');
  return `"${id.slice(0, 8)}" matches more than one item on this instance (${kinds}) — use a longer id.`;
}

interface InvestigationState {
  [eventId: string]: {
    questions: Array<{ question: string; answer: string; tokens?: { input: number; output: number }; latencyMs?: number; model?: string }>;
    isAnalyzing: boolean;
    analysisError?: string;
  };
}

export interface SessionState {
  // Connection
  connected: boolean;
  serverVersion: string;
  wsStatus: 'connecting' | 'connected' | 'disconnected' | 'error';

  // Events
  events: TimelineEvent[];
  selectedEventId: string | null;

  // Pending approvals
  pendingApprovals: Map<string, PendingApprovalDTO>;

  // Analysis in-flight
  analyzingEventIds: Set<string>;

  // Laymans in-flight
  laymansEventIds: Set<string>;
  laymansErrors: Record<string, string>;

  // Investigation panel
  investigationOpen: boolean;
  investigationState: InvestigationState;

  // Settings
  settingsOpen: boolean;
  /** The Settings section shown (a `SECTIONS` key), or null for the first. In the store so any view can open Settings at one. */
  settingsSection: string | null;
  /** Bumped by `openSettings`, so the drawer clears its search (a search could hide the section asked for). */
  settingsJump: number;
  config: LaymanConfig | null;

  // Session status
  sessionStatus: SessionStatus | null;

  // Multi-session tracking
  sessions: SessionInfo[];
  activeSessionId: string | null;
  /**
   * A glove session chosen before it has a Layman session (no prompt yet), or null. Set only with
   * `activeSessionId` null; becomes that session when it appears (`lib/session-selection.ts`).
   */
  awaitingGlove: string | null;

  // Multi-host sync
  syncStatus: SyncStatus | null;
  syncHosts: HostStats[];

  // Setup status
  setupStatus: SetupStatus | null;
  setupBannerDismissed: boolean;
  setupModalDismissed: boolean;
  setupWizardDismissed: boolean;

  // View mode — single source of truth for top-level nav (see viewModeFlags)
  viewMode: ViewMode;

  // Bookmarks
  bookmarksOpen: boolean;
  bookmarkFolders: BookmarkFolder[];
  bookmarks: Bookmark[];
  viewingSessionId: string | null;
  historicalEvents: TimelineEvent[];
  /**
   * Updates to events the store does not hold, newest last, at most 500: a call that was already
   * recorded before this page loaded and finishes now (the WebSocket sends only the change). A
   * reader that fetched the recording applies them to it (`useSessionTimeline`).
   */
  lateUpdates: ReadonlyMap<string, Partial<TimelineEvent>>;
  /** True while a viewed session's recorded events are being fetched. */
  loadingHistorical: boolean;
  sessionTimeMetrics: SessionTimeMetrics | null;
  bookmarksScrollToEventId: string | null;

  // Highlights (Prompts view)
  promptsOpen: boolean;
  highlightFolders: HighlightFolder[];
  highlights: Highlight[];
  highlightedEventIds: Set<string>;
  selectedHighlightId: string | null;

  // Addressable-URL state (see lib/layman-url.ts and hooks/useLaymanRoute.ts).
  // selectedTurnPromptEventId is what lets the outbound URL keep saying /t/<id>
  // after a deep link has been hydrated, instead of decaying to /s/<id>.
  selectedTurnPromptEventId: string | null;
  routeFolderId: string | null;
  routeHydrating: boolean;
  routeError: { message: string; instanceUrl: string } | null;
  /** Seeds the Sessions sidebar search — set by the route-error panel's search box. */
  sessionsSearchSeed: string | null;

  // Flowchart view
  flowchartOpen: boolean;

  // Network views (glove). Selection only — the network *data* lives in
  // netStore, which updates several times a second. These are hydrated from
  // `?glove=` / `?dest=` / `?from=&to=` and read back by routeForState, so they belong here.
  /** The glove session token shown, or null for "pick the default". */
  netToken: string | null;
  /** Selected destination host, shared across the four network tabs. */
  netDest: string | null;
  /**
   * The time range the four network tabs show (epoch ms; `to: null` runs until now), or null
   * for All records. Shared across the tabs, so an investigation survives switching between
   * them; cleared with the glove session, whose runs and records it was chosen from.
   */
  netRange: NetRange | null;

  // Knowledge (Silica). The question shown and the tab's scope live here, not in the tab, so leaving
  // and coming back keeps them and the address can name them; the questions themselves are in
  // `knowledgeStore`, which takes a frame per step without re-rendering the app.
  /** The kept question shown (`/k/<id>`), or null for none. */
  knowledgeQueryId: string | null;
  /** Several sessions chosen in the tab, which override the header's choice there only; null follows the header. */
  knowledgeSessions: string[] | null;
  /** The tab's own time range: never `netRange`, or choosing one here would change the network tabs. */
  knowledgeRange: NetRange | null;
  /** Also search the agent's interim messages / the names of the tools each turn used. */
  knowledgeInterim: boolean;
  knowledgeTools: boolean;
  /** Thorough: read each session in the scope in turn and answer in parts. Not in the address. */
  knowledgeThorough: boolean;
  /** The tab shows Activity (every Silica action, with who made it) instead of the question. Not in the address. */
  knowledgeActivity: boolean;

  // Dashboard view
  dashboardFocusedSession: string | null;
  dashboardSessionOrder: string[];
  /** Kept here, not in the Dashboard, so the glove picker can follow the same order. */
  dashboardSortMode: DashboardSortMode;
  dashboardDismissedSessions: Set<string>;
  /**
   * The Dashboard's open panes, and the sessions whose pane is settled (opened once by itself, or
   * opened or closed by the user). Kept here rather than in the Dashboard, which unmounts when
   * another view is shown: in the component, every session was new again on the way back and a
   * closed pane reopened. See `panesToOpen` (`lib/session-state.ts`).
   */
  dashboardOpenPanes: Set<string>;
  dashboardSettledPanes: Set<string>;
  returnToDashboard: boolean;
  scrollToEventId: string | null;

  // Access log
  accessLogOpen: boolean;
  accessLogData: SessionAccessLog | null;

  // Session metrics from StatusLine (latest per session)
  sessionMetrics: Map<string, SessionMetrics>;

  // Drift monitoring state (latest per session)
  driftState: Map<string, DriftState>;

  /**
   * In-flight assistant output per session. Kept out of `events` for the same
   * reason `sessionMetrics` is: these arrive far too often to belong in a
   * timeline. Empty for harnesses with no streaming hook, which must render as
   * no live row at all rather than an empty or stuck one.
   */
  liveStreams: Map<string, LiveStream>;

  // Sessions that have had user-initiated investigation interactions
  investigatedSessions: Set<string>;

  // Expanding-interface layout: each independently defaults to width-driven
  // auto-disclosure (null), or can be explicitly forced on/off by the user
  // (clicking the Dashboard/Logs tab, or jumping from a Dashboard row into Logs).
  dashboardOverride: boolean | null;
  logsOverride: boolean | null;
  splitOverrides: SplitOverrides;
  panelLayout: PanelLayout;

  // Logs expand/collapse state — 'all' means every row with a detail payload is expanded
  expandedLogEventIds: Set<string> | 'all';

  // Session summary
  sessionSummary: string | null;
  sessionSummaryHistory: Array<{ summary: string; generatedAt: number; sessionId: string | null }>;
  sessionSummaryError: string | null;
  isSummarizingSession: boolean;

  // Actions
  setConnected: (connected: boolean) => void;
  setWsStatus: (status: SessionState['wsStatus']) => void;
  setServerVersion: (version: string) => void;
  addEvent: (event: TimelineEvent) => void;
  updateEvent: (eventId: string, updates: Partial<TimelineEvent>) => void;
  setSelectedEvent: (id: string | null) => void;
  addPendingApproval: (approval: PendingApprovalDTO) => void;
  removePendingApproval: (id: string) => void;
  setAnalyzing: (eventId: string, analyzing: boolean) => void;
  setAnalysisError: (eventId: string, error: string | null) => void;
  setLaymans: (eventId: string, loading: boolean) => void;
  setLaymansError: (eventId: string, error: string | null) => void;
  addInvestigationQuestion: (eventId: string, question: string, answer: string, meta?: { tokens?: { input: number; output: number }; latencyMs?: number; model?: string }) => void;
  setInvestigationOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  /** Opens Settings at a section (a `SECTIONS` key). */
  openSettings: (section: string) => void;
  setSettingsSection: (section: string | null) => void;
  setConfig: (config: LaymanConfig) => void;
  setSessionStatus: (status: SessionStatus) => void;
  setSessions: (sessions: SessionInfo[]) => void;
  setActiveSession: (id: string | null) => void;
  /** Opens the Knowledge tab on a kept question, or on none (a new address either way). */
  showKnowledgeQuery: (id: string | null) => void;
  setKnowledgeSessions: (ids: string[] | null) => void;
  setKnowledgeRange: (range: NetRange | null) => void;
  setKnowledgeSwitch: (which: 'interim' | 'tools' | 'thorough', on: boolean) => void;
  setKnowledgeActivity: (on: boolean) => void;
  /** Choosing a glove session (the Network picker, the header's): every session tab follows it. */
  pickGlove: (token: string) => void;
  setSetupStatus: (status: SetupStatus) => void;
  dismissSetupBanner: () => void;
  dismissSetupModal: () => void;
  dismissSetupWizard: () => void;
  markSessionActive: (sessionId: string) => void;
  markSessionInactive: (sessionId: string) => void;
  clearEvents: () => void;
  setViewMode: (mode: ViewMode) => void;
  setBookmarks: (folders: BookmarkFolder[], bookmarks: Bookmark[]) => void;
  upsertFolder: (folder: BookmarkFolder) => void;
  removeFolder: (folderId: string) => void;
  upsertBookmark: (bookmark: Bookmark) => void;
  removeBookmark: (bookmarkId: string) => void;
  setViewingSession: (sessionId: string | null) => void;
  setHistoricalEvents: (events: TimelineEvent[]) => void;
  setLoadingHistorical: (loading: boolean) => void;
  setSessionTimeMetrics: (metrics: SessionTimeMetrics | null) => void;
  setBookmarksScrollToEventId: (eventId: string | null) => void;
  setHighlights: (folders: HighlightFolder[], highlights: Highlight[]) => void;
  upsertHighlightFolder: (folder: HighlightFolder) => void;
  removeHighlightFolder: (folderId: string) => void;
  upsertHighlight: (highlight: Highlight) => void;
  removeHighlight: (highlightId: string) => void;
  navigateFromPromptsToSession: (sessionId: string, promptEventId: string) => void;
  setSelectedHighlight: (highlightId: string | null) => void;
  /** Choose the glove session the network views show; clears the destination selection and the time range. */
  setNetToken: (token: string | null) => void;
  setDashboardSortMode: (mode: DashboardSortMode) => void;
  setNetDest: (host: string | null) => void;
  /** Show one time range of the glove session, or All records (null). */
  setNetRange: (range: NetRange | null) => void;
  /** Open the Topology tab on a glove session over a range ("Network for this turn"): one update, one history entry. */
  showNetworkRange: (token: string, range: NetRange) => void;
  selectTurn: (sessionId: string, promptEventId: string | null) => void;
  hydrateFromRoute: (route: LaymanRoute, opts: RouteOptions) => Promise<void>;
  clearRouteError: () => void;
  setSessionsSearchSeed: (query: string | null) => void;
  setDashboardFocusedSession: (id: string | null) => void;
  setDashboardSessionOrder: (order: string[]) => void;
  dismissDashboardSession: (sessionId: string) => void;
  /** Opens a closed pane or closes an open one, and settles it: it never opens by itself again. */
  setDashboardPaneOpen: (sessionId: string, open: boolean) => void;
  /** Opens these panes by themselves (`panesToOpen`) and settles them. */
  autoOpenDashboardPanes: (sessionIds: readonly string[]) => void;
  navigateFromDashboard: (sessionId: string, eventId: string) => void;
  navigateFromDashboardToLogs: (sessionId: string, eventId: string) => void;
  navigateToLogsForSession: (sessionId: string) => void;
  clearScrollToEvent: () => void;
  returnFromDashboardDrilldown: () => void;
  setAccessLogOpen: (open: boolean) => void;
  setAccessLogData: (data: SessionAccessLog | null) => void;
  fetchAccessLog: (sessionId: string) => Promise<void>;
  fetchSessionSummary: (sessionId: string | null, model?: string) => Promise<void>;
  clearSessionSummary: () => void;
  clearSessionSummaryError: () => void;
  setDriftState: (sessionId: string, state: DriftState) => void;
  setSyncStatus: (status: SyncStatus) => void;
  setSyncHosts: (hosts: HostStats[]) => void;
  setLiveStream: (sessionId: string, stream: LiveStream) => void;
  clearLiveStream: (sessionId: string) => void;
  markSessionInvestigated: (sessionId: string) => void;

  toggleDashboardVisible: () => void;
  toggleLogsVisible: () => void;
  activateOnlyLiveTab: (tab: 'dashboard' | 'stream') => void;
  setSplitOverride: (key: keyof SplitOverrides, value: number) => void;
  resetSplitOverrides: () => void;
  setPanelLayout: (layout: PanelLayout) => void;
  setExpandedLogEventIds: (ids: Set<string> | 'all') => void;
  toggleExpandAllLogs: (detailEventIds: string[]) => void;
}

/**
 * Entering the network tabs from another view while looking at a gloved session shows that
 * session, even if another was chosen on the tabs before. "Looking at" is the Dashboard's focused
 * session, the Sessions view's open transcript (`viewingSessionId`, read only there because it
 * outlives the transcript), and otherwise the one Logs shows (`activeSessionId`). Resolved here,
 * in the same update as the view, so the switch is one history entry and one subscription. A `?glove=` link is hydrated without `setViewMode`, so the link wins.
 * Before the glove sessions are known nothing is chosen here; the default (`defaultNetToken`)
 * then prefers the active session anyway.
 */
function arrival(s: SessionState): Partial<SessionState> {
  const name = s.viewMode === 'dashboard' ? sessionNameOf(s.dashboardFocusedSession, s.sessions)
    : s.viewMode === 'sessions' ? sessionNameOf(s.viewingSessionId, s.sessions)
    : selectedGloveName(s);
  return netTokenFor(s, name);
}

/** The Network tabs' glove for a session's glove name: that glove when glove lists it, else unchanged. */
function netTokenFor(s: SessionState, name: string | null): Partial<SessionState> {
  const net = useNetStore.getState();
  const token = arrivalNetToken(name, [...net.sessions, ...net.notObservable]);
  return token === null ? {} : netTokenChange(s, token);
}

/**
 * Choosing a glove session for every tab (the Network picker, a network `?glove=` link): the glove's newest
 * Layman session, or the glove waiting for its first prompt. Nothing changes when the session open
 * already runs in it, or when the glove is over and has no listed session (`selectGlove`). A default glove
 * the Network tabs fill in (`setNetToken`) never comes here, so it never moves the other tabs.
 */
function gloveChoice(s: SessionState, token: string): Partial<SessionState> {
  if (s.activeSessionId && selectedGloveName(s) === token) return {};
  return selectGlove(token, s.sessions, gloveLive(token, useNetStore.getState())) ?? {};
}

/** Choosing a glove session: another one clears the destination and range chosen in the old one. */
function netTokenChange(s: SessionState, netToken: string | null): Partial<SessionState> {
  return s.netToken === netToken ? {} : s.netToken === null ? { netToken } : { netToken, netDest: null, netRange: null };
}

export const useSessionStore = create<SessionState>((set, get) => ({
  connected: false,
  serverVersion: '',
  wsStatus: 'connecting',

  events: [],
  selectedEventId: null,

  pendingApprovals: new Map(),
  analyzingEventIds: new Set(),
  laymansEventIds: new Set(),
  laymansErrors: {},

  investigationOpen: false,
  investigationState: {},

  settingsOpen: false,
  settingsSection: null,
  settingsJump: 0,
  config: null,
  sessionStatus: null,

  sessions: [],
  activeSessionId: null,
  awaitingGlove: null,

  syncStatus: null,
  syncHosts: [],

  setupStatus: null,
  setupBannerDismissed: false,
  setupModalDismissed: false,
  setupWizardDismissed: false,

  viewMode: 'dashboard',

  bookmarksOpen: false,
  bookmarkFolders: [],
  bookmarks: [],
  viewingSessionId: null,
  historicalEvents: [],
  lateUpdates: new Map(),
  loadingHistorical: false,
  sessionTimeMetrics: null,
  bookmarksScrollToEventId: null,

  promptsOpen: false,
  highlightFolders: [],
  highlights: [],
  highlightedEventIds: new Set<string>(),
  selectedHighlightId: null,

  selectedTurnPromptEventId: null,
  routeFolderId: null,
  routeHydrating: false,
  routeError: null,
  sessionsSearchSeed: null,

  flowchartOpen: false,

  netToken: null,
  netDest: null,
  netRange: null,

  knowledgeQueryId: null,
  knowledgeSessions: null,
  knowledgeRange: null,
  knowledgeInterim: false,
  knowledgeTools: false,
  knowledgeThorough: false,
  knowledgeActivity: false,

  dashboardFocusedSession: null,
  dashboardSessionOrder: [],
  dashboardSortMode: 'recent',
  dashboardDismissedSessions: new Set<string>(),
  dashboardOpenPanes: new Set<string>(),
  dashboardSettledPanes: new Set<string>(),
  returnToDashboard: false,
  scrollToEventId: null,

  accessLogOpen: false,
  accessLogData: null,

  sessionMetrics: new Map(),

  driftState: new Map(),

  liveStreams: new Map(),

  investigatedSessions: new Set<string>(),

  dashboardOverride: null,
  logsOverride: null,
  splitOverrides: {},
  panelLayout: DEFAULT_PANEL_LAYOUT,

  expandedLogEventIds: 'all',

  sessionSummary: null,
  sessionSummaryHistory: [],
  sessionSummaryError: null,
  isSummarizingSession: false,

  setConnected: (connected) => set({ connected }),

  setWsStatus: (wsStatus) =>
    set({ wsStatus, connected: wsStatus === 'connected' }),

  setServerVersion: (serverVersion) => set({ serverVersion }),

  addEvent: (event) =>
    set((state) => {
      // Route session_metrics events to the dedicated map instead of the timeline
      if (event.type === 'session_metrics') {
        const newMetrics = new Map(state.sessionMetrics);
        newMetrics.set(event.sessionId, {
          modelId: event.data.modelId,
          modelDisplayName: event.data.modelDisplayName,
          costUsd: event.data.costUsd,
          durationMs: event.data.durationMs,
          apiDurationMs: event.data.apiDurationMs,
          linesAdded: event.data.linesAdded,
          linesRemoved: event.data.linesRemoved,
          totalInputTokens: event.data.totalInputTokens,
          totalOutputTokens: event.data.totalOutputTokens,
          contextWindowSize: event.data.contextWindowSize,
          currentInputTokens: event.data.currentInputTokens,
          currentOutputTokens: event.data.currentOutputTokens,
          cacheReadTokens: event.data.cacheReadTokens,
          cacheCreationTokens: event.data.cacheCreationTokens,
          totalCacheReadTokens: event.data.totalCacheReadTokens,
          totalCacheWriteTokens: event.data.totalCacheWriteTokens,
          totalReasoningTokens: event.data.totalReasoningTokens,
          currentReasoningTokens: event.data.currentReasoningTokens,
          contextUsedPct: event.data.contextUsedPct,
          contextRemainingPct: event.data.contextRemainingPct,
          exceeds200kTokens: event.data.exceeds200kTokens,
          rateLimit5hrPct: event.data.rateLimit5hrPct,
          rateLimit5hrResetsAt: event.data.rateLimit5hrResetsAt,
          rateLimit7dayPct: event.data.rateLimit7dayPct,
          rateLimit7dayResetsAt: event.data.rateLimit7dayResetsAt,
          sessionName: event.data.sessionName,
          claudeCodeVersion: event.data.claudeCodeVersion,
          thinkingLevel: event.data.thinkingLevel,
          timestamp: event.timestamp,
        });
        return { sessionMetrics: newMetrics };
      }

      // The committed response supersedes whatever was streaming for this
      // session. Without this the partial buffer and the finished event both
      // render, showing the same text twice — the `stream:end` frame usually
      // arrives first, but it is a separate message and not ordered against this one.
      let liveStreams = state.liveStreams;
      if (event.type === 'agent_response' && liveStreams.has(event.sessionId)) {
        liveStreams = new Map(liveStreams);
        liveStreams.delete(event.sessionId);
      }

      // If this session was manually dismissed, auto-restore it on new activity
      let dashboardDismissedSessions = state.dashboardDismissedSessions;
      if (dashboardDismissedSessions.has(event.sessionId)) {
        dashboardDismissedSessions = new Set(dashboardDismissedSessions);
        dashboardDismissedSessions.delete(event.sessionId);
      }

      // Deduplicate by id
      const existing = state.events.findIndex((e) => e.id === event.id);
      if (existing >= 0) {
        const newEvents = [...state.events];
        newEvents[existing] = { ...newEvents[existing], ...event };
        return { events: newEvents, dashboardDismissedSessions, liveStreams };
      }
      return { events: [...state.events, event], dashboardDismissedSessions, liveStreams };
    }),

  updateEvent: (eventId, updates) =>
    set((state) => {
      const result: Partial<SessionState> = {};
      const idx = state.events.findIndex((e) => e.id === eventId);
      if (idx >= 0) {
        const newEvents = [...state.events];
        newEvents[idx] = { ...newEvents[idx], ...updates };
        result.events = newEvents;
      }
      const hidx = state.historicalEvents.findIndex((e) => e.id === eventId);
      if (hidx >= 0) {
        const newHist = [...state.historicalEvents];
        newHist[hidx] = { ...newHist[hidx], ...updates };
        result.historicalEvents = newHist;
      }
      if (idx < 0 && hidx < 0) {
        const late = new Map(state.lateUpdates);
        late.set(eventId, { ...late.get(eventId), ...updates });
        if (late.size > LATE_UPDATES) late.delete(late.keys().next().value as string);
        result.lateUpdates = late;
      }
      return result;
    }),

  setSelectedEvent: (id) =>
    set({ selectedEventId: id, investigationOpen: id !== null }),

  addPendingApproval: (approval) =>
    set((state) => {
      const newMap = new Map(state.pendingApprovals);
      newMap.set(approval.id, approval);
      return { pendingApprovals: newMap };
    }),

  removePendingApproval: (id) =>
    set((state) => {
      const newMap = new Map(state.pendingApprovals);
      newMap.delete(id);
      return { pendingApprovals: newMap };
    }),

  setAnalyzing: (eventId, analyzing) =>
    set((state) => {
      const newSet = new Set(state.analyzingEventIds);
      if (analyzing) {
        newSet.add(eventId);
      } else {
        newSet.delete(eventId);
      }
      return { analyzingEventIds: newSet };
    }),

  setAnalysisError: (eventId, error) =>
    set((state) => {
      const existing = state.investigationState[eventId] ?? { questions: [], isAnalyzing: false };
      return {
        investigationState: {
          ...state.investigationState,
          [eventId]: { ...existing, analysisError: error ?? undefined },
        },
      };
    }),

  setLaymans: (eventId, loading) =>
    set((state) => {
      const newSet = new Set(state.laymansEventIds);
      if (loading) {
        newSet.add(eventId);
      } else {
        newSet.delete(eventId);
      }
      return { laymansEventIds: newSet };
    }),

  setLaymansError: (eventId, error) =>
    set((state) => ({
      laymansErrors: {
        ...state.laymansErrors,
        [eventId]: error ?? '',
      },
    })),

  addInvestigationQuestion: (eventId, question, answer, meta) =>
    set((state) => {
      const existing = state.investigationState[eventId] ?? {
        questions: [],
        isAnalyzing: false,
      };
      return {
        investigationState: {
          ...state.investigationState,
          [eventId]: {
            ...existing,
            questions: [...existing.questions, { question, answer, ...meta }],
          },
        },
      };
    }),

  setInvestigationOpen: (open) => set({ investigationOpen: open }),

  setSettingsOpen: (open) => set({ settingsOpen: open }),
  openSettings: (section) => set((s) => ({ settingsOpen: true, settingsSection: section, settingsJump: s.settingsJump + 1 })),
  setSettingsSection: (section) => set({ settingsSection: section }),

  setConfig: (config) => set({ config }),

  setSessionStatus: (sessionStatus) => set({ sessionStatus }),

  setSessions: (sessions) =>
    set((state) => {
      // The server includes `active` in sessions:list (based on gate state). Prefer the
      // server's value; fall back to local state for any session the server didn't annotate.
      const existingActive = new Map(state.sessions.map(s => [s.sessionId, s.active]));
      const merged = sessions.map(s => ({
        ...s,
        active: s.active !== undefined ? s.active : existingActive.get(s.sessionId),
      }));

      // A glove chosen before its first prompt becomes its Layman session as soon as there is one.
      if (state.awaitingGlove) {
        const id = gloveLaymanSession(state.awaitingGlove, merged);
        if (id) return { sessions: merged, activeSessionId: id, awaitingGlove: null };
      }
      // Auto-select when transitioning to exactly 1 session and none is currently selected
      if (merged.length === 1 && state.activeSessionId === null && state.awaitingGlove === null) {
        return { sessions: merged, activeSessionId: merged[0].sessionId };
      }
      // Switch to the newest session when the setting is enabled and a new session appears; a glove the user
      // chose to wait for keeps the selection (it becomes its own session above).
      if (state.config?.switchToNewestSession && state.awaitingGlove === null && merged.length > state.sessions.length) {
        const existingIds = new Set(state.sessions.map((s) => s.sessionId));
        const newSessions = merged.filter((s) => !existingIds.has(s.sessionId));
        if (newSessions.length > 0) {
          return { sessions: merged, activeSessionId: newestSession(newSessions)!.sessionId };
        }
      }
      return { sessions: merged, activeSessionId: state.activeSessionId };
    }),

  // One selection for every tab: a gloved session also becomes the Network tabs' glove.
  // Not the Knowledge tab's: it owns its scope (`knowledgeSessions`).
  setActiveSession: (activeSessionId) => set((s) => ({
    activeSessionId, awaitingGlove: null,
    ...netTokenFor(s, sessionNameOf(activeSessionId, s.sessions)),
  })),
  pickGlove: (token) => set((s) => ({ ...gloveChoice(s, token), ...netTokenChange(s, token) })),

  setSetupStatus: (setupStatus) => set({ setupStatus }),

  dismissSetupBanner: () => set({ setupBannerDismissed: true }),

  dismissSetupModal: () => set({ setupModalDismissed: true }),

  dismissSetupWizard: () => set({ setupWizardDismissed: true }),

  markSessionActive: (sessionId) =>
    set((state) => {
      const newDismissed = new Set(state.dashboardDismissedSessions);
      newDismissed.delete(sessionId);
      const exists = state.sessions.some(s => s.sessionId === sessionId);
      if (exists) {
        return {
          sessions: state.sessions.map(s => s.sessionId === sessionId ? { ...s, active: true } : s),
          dashboardDismissedSessions: newDismissed,
        };
      }
      return {
        sessions: [...state.sessions, { sessionId, cwd: '', lastSeen: Date.now(), agentType: 'claude-code', active: true }],
        dashboardDismissedSessions: newDismissed,
      };
    }),

  markSessionInactive: (sessionId) =>
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.sessionId === sessionId ? { ...s, active: false } : s
      ),
    })),

  clearEvents: () => set({ events: [], selectedEventId: null }),

  setViewMode: (mode) => set((s) => ({
    viewMode: mode,
    ...viewModeFlags(mode),
    ...(mode !== 'dashboard' ? { returnToDashboard: false } : {}),
    ...(isNetworkView(mode) && !isNetworkView(s.viewMode) ? arrival(s) : {}),
    // Leaving the network tabs with nothing chosen for the session tabs (they would show the newest live
    // session, often another one): the glove the network tabs showed, however it got there. A session
    // chosen on purpose is never replaced by a default.
    ...(isSessionView(mode) && isNetworkView(s.viewMode) && s.netToken && !s.activeSessionId && !s.awaitingGlove
      ? gloveChoice(s, s.netToken) : {}),
  })),

  setBookmarks: (bookmarkFolders, bookmarks) => set({ bookmarkFolders, bookmarks }),

  upsertFolder: (folder) =>
    set((state) => {
      const idx = state.bookmarkFolders.findIndex((f) => f.id === folder.id);
      if (idx >= 0) {
        const updated = [...state.bookmarkFolders];
        updated[idx] = folder;
        return { bookmarkFolders: updated };
      }
      return { bookmarkFolders: [...state.bookmarkFolders, folder] };
    }),

  removeFolder: (folderId) =>
    set((state) => {
      const updated = state.bookmarks.map((b) =>
        b.folderId === folderId ? { ...b, folderId: null } : b
      );
      return {
        bookmarkFolders: state.bookmarkFolders.filter((f) => f.id !== folderId),
        bookmarks: updated,
      };
    }),

  upsertBookmark: (bookmark) =>
    set((state) => {
      const idx = state.bookmarks.findIndex((b) => b.id === bookmark.id);
      if (idx >= 0) {
        const updated = [...state.bookmarks];
        updated[idx] = bookmark;
        return { bookmarks: updated };
      }
      return { bookmarks: [...state.bookmarks, bookmark] };
    }),

  removeBookmark: (bookmarkId) =>
    set((state) => ({
      bookmarks: state.bookmarks.filter((b) => b.id !== bookmarkId),
    })),

  setBookmarksScrollToEventId: (eventId) => set({ bookmarksScrollToEventId: eventId }),

  setHighlights: (highlightFolders, highlights) =>
    set({ highlightFolders, highlights, highlightedEventIds: computeHighlightedEventIds(highlights) }),

  upsertHighlightFolder: (folder) =>
    set((state) => {
      const idx = state.highlightFolders.findIndex((f) => f.id === folder.id);
      if (idx >= 0) {
        const updated = [...state.highlightFolders];
        updated[idx] = folder;
        return { highlightFolders: updated };
      }
      return { highlightFolders: [...state.highlightFolders, folder] };
    }),

  removeHighlightFolder: (folderId) =>
    set((state) => {
      const updated = state.highlights.map((h) =>
        h.folderId === folderId ? { ...h, folderId: null } : h
      );
      return {
        highlightFolders: state.highlightFolders.filter((f) => f.id !== folderId),
        highlights: updated,
        highlightedEventIds: computeHighlightedEventIds(updated),
      };
    }),

  upsertHighlight: (highlight) =>
    set((state) => {
      const idx = state.highlights.findIndex((h) => h.id === highlight.id);
      let newHighlights: Highlight[];
      if (idx >= 0) {
        newHighlights = [...state.highlights];
        newHighlights[idx] = highlight;
      } else {
        newHighlights = [...state.highlights, highlight];
      }
      return { highlights: newHighlights, highlightedEventIds: computeHighlightedEventIds(newHighlights) };
    }),

  removeHighlight: (highlightId) =>
    set((state) => {
      const newHighlights = state.highlights.filter((h) => h.id !== highlightId);
      return {
        highlights: newHighlights,
        highlightedEventIds: computeHighlightedEventIds(newHighlights),
        ...(state.selectedHighlightId === highlightId ? { selectedHighlightId: null } : {}),
      };
    }),

  navigateFromPromptsToSession: (sessionId, promptEventId) => set({
    viewMode: 'sessions',
    ...viewModeFlags('sessions'),
    viewingSessionId: sessionId,
    bookmarksScrollToEventId: promptEventId,
    selectedTurnPromptEventId: promptEventId,
    routeFolderId: null,
  }),

  setSelectedHighlight: (selectedHighlightId) =>
    set({ selectedHighlightId, ...(selectedHighlightId ? { routeFolderId: null } : {}) }),

  // Filling in the default session (from none) keeps what a deep link named alongside it; only
  // switching from one session to another clears the destination and the range chosen in the old one.
  setNetToken: (netToken) => set((s) => netTokenChange(s, netToken)),
  showNetworkRange: (token, range) => set((s) => ({
    viewMode: 'topology', ...viewModeFlags('topology'), returnToDashboard: false,
    // A destination chosen earlier belongs to another question, not this range.
    ...netTokenChange(s, token), netDest: null, netRange: range,
  })),
  setNetDest: (netDest) => set({ netDest }),
  setDashboardSortMode: (dashboardSortMode) => set({ dashboardSortMode }),
  setNetRange: (netRange) => set((s) => (sameRange(s.netRange, netRange) ? {} : { netRange })),

  showKnowledgeQuery: (knowledgeQueryId) => set({ viewMode: 'knowledge', ...viewModeFlags('knowledge'), knowledgeQueryId, knowledgeActivity: false }),
  setKnowledgeSessions: (ids) => set({ knowledgeSessions: ids && ids.length > 0 ? [...ids] : null }),
  setKnowledgeRange: (knowledgeRange) => set((s) => (sameRange(s.knowledgeRange, knowledgeRange) ? {} : { knowledgeRange })),
  setKnowledgeSwitch: (which, on) => set(which === 'interim' ? { knowledgeInterim: on } : which === 'tools' ? { knowledgeTools: on } : { knowledgeThorough: on }),
  setKnowledgeActivity: (knowledgeActivity) => set({ knowledgeActivity }),

  // An explicit user navigation to one turn — the URL becomes /s/<sid>/t/<pid>.
  selectTurn: (sessionId, promptEventId) => set({
    viewMode: 'sessions',
    ...viewModeFlags('sessions'),
    viewingSessionId: sessionId,
    selectedTurnPromptEventId: promptEventId,
    routeFolderId: null,
    ...(promptEventId ? { bookmarksScrollToEventId: promptEventId } : {}),
  }),

  clearRouteError: () => set({ routeError: null }),

  setSessionsSearchSeed: (sessionsSearchSeed) => set({ sessionsSearchSeed }),

  /**
   * Applies a parsed URL to the store — the inbound half of useLaymanRoute.
   *
   * Deliberately the only place a route turns into view state: the outbound half
   * derives a URL from these same fields, so anything set here must also be
   * readable back out or a deep link decays on the first re-render.
   */
  hydrateFromRoute: async (route, opts) => {
    const instanceUrl = instanceUrlOf(get().config);
    const fail = (message: string) =>
      set({ routeError: { message, instanceUrl }, routeHydrating: false });
    const done = (patch: Partial<SessionState>) =>
      set({ ...patch, routeHydrating: false, routeError: null });

    /** Resolves an id, reporting a 409 candidate list or a "not found" message via fail(). */
    const resolveOrFail = async (
      id: string,
      isValid: (r: ResolvedId) => boolean,
      label: string,
    ): Promise<ResolvedId | null> => {
      const { resolved, candidates } = await resolveRouteId(id);
      if (!resolved || !isValid(resolved)) {
        fail(candidates ? ambiguousIdMessage(id, candidates) : `No ${label} ${id.slice(0, 8)} on this instance.`);
        return null;
      }
      return resolved;
    };

    // Cleared up front so every branch but 'folder' starts from a clean slate —
    // otherwise a stale id from a previously visited folder keeps winning in
    // routeForState() after the user has navigated somewhere else entirely.
    set({ routeHydrating: true, routeError: null, routeFolderId: null });

    /** Opens a session's transcript, optionally focused on one turn or event. */
    const openSession = async (
      sessionId: string,
      focus: { promptEventId?: string; eventId?: string },
    ): Promise<void> => {
      set({ loadingHistorical: true });
      const { events: recorded, metrics } = await fetchSessionEvents(sessionId).finally(() => set({ loadingHistorical: false }));
      // A live session with sessionRecording off exists only in memory.
      const events = recorded.length > 0
        ? recorded
        : get().events.filter((e) => e.sessionId === sessionId);

      if (events.length === 0) {
        fail(`No session ${sessionId.slice(0, 8)} on this instance.`);
        return;
      }

      const mode = opts.view ? viewModeForName(opts.view) : 'sessions';
      const base: Partial<SessionState> = {
        historicalEvents: events,
        sessionTimeMetrics: metrics,
        activeSessionId: sessionId,
        awaitingGlove: null,
      };

      // Logs and Flow render the live store keyed by activeSessionId; historicalEvents
      // is still set above as a fallback source (see useEventStore.ts) for sessions
      // that aren't present in the live WebSocket-fed store, e.g. a deep link opened
      // after the server restarted or long after the session ended.
      if (isSessionView(mode)) {
        done({
          ...base,
          viewMode: mode,
          ...viewModeFlags(mode),
          viewingSessionId: null,
          scrollToEventId: focus.eventId ?? focus.promptEventId ?? null,
          ...(mode === 'stream'
            ? { logsOverride: true, dashboardOverride: false, splitOverrides: {} }
            : {}),
        });
        return;
      }

      let turnPromptEventId: string | null = null;
      let expanded = get().expandedLogEventIds;

      if (focus.promptEventId) {
        const turn = extractTurn(events, focus.promptEventId);
        if (!turn) {
          fail(`Turn ${focus.promptEventId.slice(0, 8)} is not in session ${sessionId.slice(0, 8)}.`);
          return;
        }
        // The addressed id may be a collapsed duplicate; the turn names the survivor.
        turnPromptEventId = turn.promptEventId;
        if (expanded !== 'all') {
          expanded = new Set([...expanded, ...pairFor(turn.promptEventId, events)]);
        }
      } else if (focus.eventId && !events.some((e) => e.id === focus.eventId)) {
        fail(`Event ${focus.eventId.slice(0, 8)} is not in session ${sessionId.slice(0, 8)}.`);
        return;
      }

      done({
        ...base,
        viewMode: 'sessions',
        ...viewModeFlags('sessions'),
        viewingSessionId: sessionId,
        selectedTurnPromptEventId: turnPromptEventId,
        bookmarksScrollToEventId: focus.eventId ?? turnPromptEventId,
        expandedLogEventIds: expanded,
      });
    };

    switch (route.kind) {
      case 'dashboard': {
        const mode = opts.view ? viewModeForName(opts.view) : 'dashboard';
        const cur = get();
        done({
          viewMode: mode,
          ...viewModeFlags(mode),
          viewingSessionId: null,
          selectedTurnPromptEventId: null,
          selectedHighlightId: null,
          ...(mode === 'dashboard' ? { dashboardOverride: true, logsOverride: false, splitOverrides: {} } : {}),
          ...(mode === 'stream' ? { logsOverride: true, dashboardOverride: false, splitOverrides: {} } : {}),
          // A network deep link names its glove session and selection; any
          // other view leaves the last choice alone for the next visit.
          // A link naming a glove chooses it for every tab, as the picker does.
          ...(isNetworkView(mode) ? { netToken: opts.glove ?? null, netDest: opts.dest ?? null, netRange: opts.range ?? null } : {}),
          ...(isNetworkView(mode) && opts.glove ? gloveChoice(cur, opts.glove) : {}),
          // A session view naming a glove: that glove's Layman session, or the glove waiting for its first prompt.
          // One that does not name it (Back from such a link) no longer waits for it.
          ...(isSessionView(mode) && opts.glove ? { ...gloveChoice(cur, opts.glove), ...netTokenChange(cur, opts.glove) } : {}),
          ...(isSessionView(mode) && !opts.glove && cur.awaitingGlove ? { awaitingGlove: null } : {}),
          // An old link to the tab on an awaited glove: its Layman session once there is one, else the tab as it is.
          ...(mode === 'knowledge' ? knowledgeArrival(opts, opts.glove ? gloveLaymanSession(opts.glove, cur.sessions) : null) : {}),
        });
        return;
      }

      // A kept question: the tab reads it (and says so if Silica is off or it is not kept here).
      case 'knowledge':
        done({
          viewMode: 'knowledge',
          ...viewModeFlags('knowledge'),
          knowledgeQueryId: route.queryId,
          knowledgeActivity: false,
          viewingSessionId: null,
          selectedTurnPromptEventId: null,
          selectedHighlightId: null,
        });
        return;

      case 'session':
        // An old address of the tab on one session (links already shared): that session is its scope,
        // resolved first (an id may be a prefix, and a bad link must say so rather than ask about nothing).
        // Its events are not read, and the header's session is left alone.
        if (opts.view === 'knowledge') {
          const resolved = await resolveOrFail(route.sessionId, (r) => r.kind === 'session', 'session');
          if (!resolved) return;
          done(knowledgeArrival(opts, resolved.id));
          return;
        }
        await openSession(route.sessionId, {});
        return;

      case 'turn':
        await openSession(route.sessionId, { promptEventId: route.promptEventId });
        return;

      case 'event':
        await openSession(route.sessionId, { eventId: route.eventId });
        return;

      case 'highlight': {
        const resolved = await resolveOrFail(route.highlightId, (r) => r.kind === 'highlight', 'highlight');
        if (!resolved) return;
        // An explicit non-Prompts ?view opens the underlying turn instead of the card.
        if (opts.view && opts.view !== 'prompts' && resolved.sessionId) {
          await openSession(resolved.sessionId, { promptEventId: resolved.promptEventId });
          return;
        }
        done({
          viewMode: 'prompts',
          ...viewModeFlags('prompts'),
          selectedHighlightId: resolved.id,
        });
        return;
      }

      case 'bookmark': {
        const resolved = await resolveOrFail(
          route.bookmarkId,
          (r) => r.kind === 'bookmark' && !!r.sessionId,
          'bookmark',
        );
        if (!resolved) return;
        await openSession(resolved.sessionId!, {});
        return;
      }

      case 'folder': {
        const resolved = await resolveOrFail(
          route.folderId,
          (r) => r.kind === 'folder' || r.kind === 'highlight_folder',
          'folder',
        );
        if (!resolved) return;
        // Both folder kinds share the /f/ prefix; the resolver says which view owns it.
        const mode = resolved.kind === 'highlight_folder' ? 'prompts' : 'sessions';
        done({
          viewMode: mode,
          ...viewModeFlags(mode),
          routeFolderId: resolved.id,
          viewingSessionId: null,
        });
        return;
      }
    }
  },

  setViewingSession: (viewingSessionId) =>
    set((state) => ({
      viewingSessionId,
      historicalEvents: viewingSessionId === null ? [] : state.historicalEvents,
      sessionTimeMetrics: viewingSessionId === null ? null : state.sessionTimeMetrics,
      // A turn address only means something within the session it came from.
      selectedTurnPromptEventId:
        viewingSessionId === state.viewingSessionId ? state.selectedTurnPromptEventId : null,
      // Selecting a session explicitly means the URL should address it, not a
      // folder from an earlier deep link (routeForState() prefers routeFolderId).
      routeFolderId: viewingSessionId === null ? state.routeFolderId : null,
    })),

  setHistoricalEvents: (historicalEvents) => set({ historicalEvents }),
  setLoadingHistorical: (loadingHistorical) => set({ loadingHistorical }),

  setSessionTimeMetrics: (sessionTimeMetrics) => set({ sessionTimeMetrics }),

  setDashboardFocusedSession: (id) => set({ dashboardFocusedSession: id }),
  setDashboardSessionOrder: (order) => set({ dashboardSessionOrder: order }),
  dismissDashboardSession: (sessionId) =>
    set((state) => {
      const newDismissed = new Set(state.dashboardDismissedSessions);
      newDismissed.add(sessionId);
      // Its pane closes (and stays settled), so a session restored by new activity comes back
      // with its pane closed rather than reopening one the user put away.
      if (!state.dashboardOpenPanes.has(sessionId)) return { dashboardDismissedSessions: newDismissed };
      const dashboardOpenPanes = new Set(state.dashboardOpenPanes);
      dashboardOpenPanes.delete(sessionId);
      return { dashboardDismissedSessions: newDismissed, dashboardOpenPanes };
    }),
  setDashboardPaneOpen: (sessionId, open) =>
    set((state) => {
      if (state.dashboardOpenPanes.has(sessionId) === open && state.dashboardSettledPanes.has(sessionId)) return state;
      const dashboardOpenPanes = new Set(state.dashboardOpenPanes);
      if (open) dashboardOpenPanes.add(sessionId);
      else dashboardOpenPanes.delete(sessionId);
      return { dashboardOpenPanes, dashboardSettledPanes: new Set(state.dashboardSettledPanes).add(sessionId) };
    }),
  autoOpenDashboardPanes: (sessionIds) =>
    set((state) => {
      if (sessionIds.length === 0) return state; // the same state is no update, so no re-render
      const dashboardOpenPanes = new Set(state.dashboardOpenPanes);
      const dashboardSettledPanes = new Set(state.dashboardSettledPanes);
      for (const id of sessionIds) { dashboardOpenPanes.add(id); dashboardSettledPanes.add(id); }
      return { dashboardOpenPanes, dashboardSettledPanes };
    }),
  navigateFromDashboard: (sessionId, eventId) => set({
    viewMode: 'flowchart',
    ...viewModeFlags('flowchart'),
    returnToDashboard: true,
    activeSessionId: sessionId,
    awaitingGlove: null,
    selectedEventId: eventId,
    investigationOpen: true,
  }),
  // Clicking a Dashboard row opens that entry in Logs (not Investigation — the
  // user opens Investigation explicitly via the row's Investigate button).
  // Keeps Dashboard visible alongside Logs if there's room for both; otherwise
  // switches to a Logs-only view so the entry is never obscured.
  navigateFromDashboardToLogs: (sessionId, eventId) =>
    set((state) => {
      const bothFit = state.panelLayout.viewportWidth >= state.panelLayout.logsDockThreshold;
      return {
        viewMode: 'stream',
        ...viewModeFlags('stream'),
        returnToDashboard: !bothFit,
        activeSessionId: sessionId,
        awaitingGlove: null,
        scrollToEventId: eventId,
        dashboardOverride: bothFit,
        logsOverride: true,
        splitOverrides: {},
      };
    }),
  navigateToLogsForSession: (sessionId) =>
    set((state) => {
      const bothFit = state.panelLayout.viewportWidth >= state.panelLayout.logsDockThreshold;
      return {
        viewMode: 'stream',
        ...viewModeFlags('stream'),
        returnToDashboard: !bothFit,
        activeSessionId: sessionId,
        awaitingGlove: null,
        selectedEventId: null,
        investigationOpen: false,
        scrollToEventId: null,
        dashboardOverride: bothFit,
        logsOverride: true,
        splitOverrides: {},
      };
    }),
  clearScrollToEvent: () => set({ scrollToEventId: null }),
  returnFromDashboardDrilldown: () => set({
    viewMode: 'dashboard',
    ...viewModeFlags('dashboard'),
    returnToDashboard: false,
    investigationOpen: false,
    selectedEventId: null,
    dashboardOverride: true,
    logsOverride: false,
    splitOverrides: {},
  }),
  setAccessLogOpen: (open) => set({ accessLogOpen: open }),
  setAccessLogData: (data) => set({ accessLogData: data }),
  fetchAccessLog: async (sessionId) => {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/access-log`);
      if (res.ok) {
        const data = await res.json() as SessionAccessLog;
        set({ accessLogData: data, accessLogOpen: true });
      }
    } catch {
      // Non-fatal
    }
  },

  clearSessionSummary: () => set({ sessionSummary: null, sessionSummaryHistory: [], sessionSummaryError: null }),
  clearSessionSummaryError: () => set({ sessionSummaryError: null }),

  fetchSessionSummary: async (sessionId, model) => {
    if (sessionId) useSessionStore.getState().markSessionInvestigated(sessionId);
    set({ isSummarizingSession: true, sessionSummaryError: null });
    try {
      const res = await fetch('/api/sessions/summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, ...(model ? { model } : {}) }),
      });
      const data = await res.json() as { summary?: string; error?: string };
      if (res.ok && data.summary) {
        const entry = { summary: data.summary, generatedAt: Date.now(), sessionId: sessionId ?? null };
        set((state) => ({
          sessionSummary: data.summary!,
          sessionSummaryHistory: [...state.sessionSummaryHistory, entry],
          sessionSummaryError: null,
        }));
      } else {
        set({ sessionSummaryError: data.error ?? `HTTP ${res.status}` });
      }
    } catch (err) {
      set({ sessionSummaryError: err instanceof Error ? err.message : 'Network error' });
    } finally {
      set({ isSummarizingSession: false });
    }
  },

  setDriftState: (sessionId, driftData) =>
    set((prev) => {
      const newMap = new Map(prev.driftState);
      newMap.set(sessionId, driftData);
      return { driftState: newMap };
    }),

  setSyncStatus: (status) => set({ syncStatus: status }),
  setSyncHosts: (hosts) => set({ syncHosts: hosts }),

  setLiveStream: (sessionId, stream) =>
    set((prev) => {
      const newMap = new Map(prev.liveStreams);
      newMap.set(sessionId, stream);
      return { liveStreams: newMap };
    }),

  clearLiveStream: (sessionId) =>
    set((prev) => {
      if (!prev.liveStreams.has(sessionId)) return prev;
      const newMap = new Map(prev.liveStreams);
      newMap.delete(sessionId);
      return { liveStreams: newMap };
    }),

  markSessionInvestigated: (sessionId) =>
    set((prev) => {
      if (prev.investigatedSessions.has(sessionId)) return prev;
      const newSet = new Set(prev.investigatedSessions);
      newSet.add(sessionId);
      return { investigatedSessions: newSet };
    }),

  // Clicking Dashboard or Logs while it's already the active tab expands/collapses
  // the *other* panel (active → both shown, both shown → back to just this one).
  // Clicking the inactive tab always activates it exclusively, closing the other.
  toggleDashboardVisible: () =>
    set((state) => {
      const { showDashboard, showLogs } = state.panelLayout;
      if (showDashboard) {
        return { dashboardOverride: true, logsOverride: !showLogs, splitOverrides: {} };
      }
      return { dashboardOverride: true, logsOverride: false, splitOverrides: {} };
    }),

  toggleLogsVisible: () =>
    set((state) => {
      const { showDashboard, showLogs } = state.panelLayout;
      if (showLogs) {
        return { logsOverride: true, dashboardOverride: !showDashboard, splitOverrides: {} };
      }
      return { logsOverride: true, dashboardOverride: false, splitOverrides: {} };
    }),

  // Used when arriving at the live Dashboard/Logs view from an exclusive
  // full-page view (Flow, Sessions, Prompts) — shows only the clicked tab,
  // regardless of whatever visibility state was in effect before navigating away.
  activateOnlyLiveTab: (tab) =>
    set({
      dashboardOverride: tab === 'dashboard',
      logsOverride: tab === 'stream',
      splitOverrides: {},
    }),

  setSplitOverride: (key, value) =>
    set((state) => ({ splitOverrides: { ...state.splitOverrides, [key]: value } })),

  resetSplitOverrides: () => set({ splitOverrides: {} }),

  setPanelLayout: (panelLayout) => set({ panelLayout }),

  setExpandedLogEventIds: (expandedLogEventIds) => set({ expandedLogEventIds }),

  // Flips the whole Logs list between fully expanded and fully collapsed, based on
  // whether every row with a detail payload is currently expanded.
  toggleExpandAllLogs: (detailEventIds) =>
    set((state) => {
      const effective =
        state.expandedLogEventIds === 'all' ? new Set(detailEventIds) : state.expandedLogEventIds;
      const allExpanded = detailEventIds.length > 0 && detailEventIds.every((id) => effective.has(id));
      return { expandedLogEventIds: allExpanded ? new Set<string>() : 'all' };
    }),
}));

// A glove awaited for its first prompt that glove does not list as live (it ended without one, or a link named
// one that never existed) is waited for no longer, or every tab would wait forever.
useNetStore.subscribe((net) => {
  const { awaitingGlove } = useSessionStore.getState();
  if (awaitingGlove && gloveLive(awaitingGlove, net) === false) useSessionStore.setState({ awaitingGlove: null });
});
