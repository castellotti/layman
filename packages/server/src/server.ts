import Fastify from 'fastify';
import { leanEvent } from './events/lean.js';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { existsSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import { PendingApprovalManager } from './hooks/pending.js';
import { EventStore } from './events/store.js';
import type { FileAccess, UrlAccess } from './events/types.js';
import { SessionGate } from './hooks/gate.js';
import { HookInstaller, findOrphanedProjectHooks, repairOrphanedProjectHooks } from './hooks/installer.js';
import { registerHookHandler } from './hooks/handler.js';
import { registerClineHookHandler } from './cline/handler.js';
import { registerOpenWebUIHookHandler } from './openwebui/handler.js';
import { AnalysisEngine, modelState } from './analysis/engine.js';
import { DriftMonitor } from './drift/monitor.js';
import { LiveStreamStore, type LiveStream } from './stream/live.js';
import { resolveEndpoint } from './analysis/providers/openai-compat.js';
import type BetterSqlite3 from 'better-sqlite3';
import { filterPii, filterEventPii, IP_CATEGORIES, redactValue, redactString } from './pii/filter.js';
import { PII_CATEGORIES, PII_GROUPS } from './pii/categories.js';
import { scanPii, executePurge } from './pii/purge.js';
import { updateConfig, saveConfig, resolveHookUrl } from './config/config.js';
import { openDatabase, type Database } from './db/database.js';
import { closeWithin } from './http-close.js';
import { registerWebUi } from './web-ui.js';
import { DatabaseBackups, copyOpen } from './db/backups.js';
import { fromOwnPage, registerDbBackupRoutes, registerDbRebuildRoutes, registerDbRecoveryRoutes, type RecoveryControl } from './db/recovery-routes.js';
import { lastSwap, type RecordedCounts } from './db/swap.js';
import { DatabaseHealth, isCorruption, requireCheck, type DbHealth } from './db/health.js';
import { ensureHostIdentity } from './sync/identity.js';
import { SyncJournal } from './sync/journal.js';
import { SyncApplier } from './sync/applier.js';
import { PeerStore } from './sync/tokens.js';
import { readKept, type SyncKept } from './sync/replacement.js';
import { SyncPusher, createHttpSyncClient, type SyncClient } from './sync/pusher.js';
import { SyncPuller } from './sync/puller.js';
import { SyncState } from './sync/state.js';
import { registerSyncRoutes } from './sync/routes.js';
import { hostsWithStats, updateHostStats } from './sync/stats.js';
import { RemoteSessionRegistry } from './sync/presence.js';
import type { PresencePayload } from './sync/protocol.js';
import { SessionRecorder, countRecordedSessionsByAgentType, recordedActivityProbe, recordedSubagentsProbe } from './db/recorder.js';
import { BookmarkStore } from './db/bookmarks.js';
import { HighlightStore } from './db/highlights.js';
import { TurnStore } from './turns/store.js';
import { registerTurnRoutes } from './routes/turns.js';
import { NetObs } from './netobs/index.js';
import { registerNetRoutes } from './netobs/routes.js';
import { registerStyxRoutes } from './styx/routes.js';
import { expandHome, laymanDataDir, laymanDbPath, settingDir, silicaDir, silicaStoreDir } from './config/paths.js';
import { KnowledgeGenerator } from './knowledge/generator.js';
import { registerKnowledgeRoutes } from './knowledge/routes.js';
import { QueryStore } from './knowledge/queries.js';
import { NoteStore, noteExpires } from './knowledge/notes.js';
import { notePath } from './knowledge/render.js';
import type { FactNote } from './knowledge/pipeline.js';
import { ActivityReader } from './knowledge/activity.js';
import { containerState, SILICA_TOKEN_ENV, SilicaClient, startCommand } from './knowledge/silica-client.js';
import { resolveInstanceUrl } from './export/urls.js';
import { tildeHostPath, toHostPath } from './netobs/discovery.js';
import { SqliteNetHistory } from './netobs/persist.js';
import { registerTtsRoutes } from './routes/tts.js';
import { registerFsBrowseRoutes } from './routes/fs-browse.js';
import { searchEvents, parseSearchQuery, matchesSearchTerms } from './db/search.js';
import { computeTimeMetrics } from './db/time-metrics.js';
import type { SearchRequest } from './db/search.js';
import type { ConfigUpdate, LaymanConfig } from './config/schema.js';
import { VibeSessionWatcher } from './vibe/watcher.js';
import { PiSessionWatcher, recordedCursorFrom } from './pi/watcher.js';
import { PiUsageReader } from './pi/usage.js';
import { ClaudeCodeSessionWatcher } from './claude/watcher.js';
import { NativeVibeSource, NativePiSource, GloveSource } from './monitor/sources.js';
import { recoverSessionGaps, importHistoricalSessions } from './hooks/recovery.js';
import { assembleContext, eventSubject, summarizeEventForContext, type ConversationItem } from './analysis/context.js';
import type { ServerMessage, ClientMessage, SessionStatus, SetupStatus } from './types/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const { version: SERVER_VERSION } = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8')) as { version: string };

function mergeDeclined(status: SetupStatus, declinedClients: string[], openWebUiUrl?: string): SetupStatus {
  status.claudeCodeDeclined = declinedClients.includes('claude-code');
  for (const c of status.optionalClients) {
    c.declined = declinedClients.includes(c.id);
    if (c.id === 'open-webui') {
      c.detected = !!(openWebUiUrl?.trim());
    }
  }
  return status;
}

/**
 * Annotate the setup status with recorded-session counts per harness. Each
 * client's id is also its stored agent_type ('claude-code', 'codex', 'cline',
 * 'pi', 'opencode', 'mistral-vibe', 'open-webui'), so the map keys line up
 * directly. Lets the UI show that a harness's history is preserved even when
 * the harness is no longer installed on this machine.
 */
function mergeRecordedCounts(status: SetupStatus, counts: Record<string, number>): SetupStatus {
  status.claudeCodeRecordedSessions = counts['claude-code'] ?? 0;
  for (const c of status.optionalClients) {
    c.recordedSessionCount = counts[c.id] ?? 0;
  }
  return status;
}

export interface LaymanServer {
  /** @param port the first port to try, instead of the config's: a restart keeps the one it had. */
  start(port?: number): Promise<void>;
  /** Stops everything and closes the database, so its file can be moved. */
  stop(): Promise<void>;
  getPort(): number;
  /** What the database holds, or null when it cannot be read. */
  recordedCounts(): RecordedCounts | null;
  /** What a database about to take this one's place needs of it for multi-host sync, or null when it cannot be read. */
  syncKept(): SyncKept | null;
}

/** How long a stopping server waits for requests in progress (a model's answer can take minutes). */
const STOP_GRACE_MS = 5_000;

/**
 * Create and start the server. When start-up itself meets a damaged database (the migrations, the
 * host statistics, a store's constructor), the daily check was not due, so nothing has looked at
 * it: require one and start again, once. Without this every restart would fail the same way until
 * the next check is due.
 */
export async function startServerRepairing(
  config: LaymanConfig,
  opts: { port?: number; recovery?: RecoveryControl } = {},
): Promise<LaymanServer> {
  for (let retried = false; ; retried = true) {
    let server: LaymanServer | null = null;
    try {
      server = createServer(config, opts.recovery);
      await server.start(opts.port);
      return server;
    } catch (err) {
      await server?.stop().catch(() => {});
      if (retried || !isCorruption(err)) throw err;
      console.error(`[db] Starting met a damaged database: ${(err as Error).message}. Checking it and starting again.`);
      requireCheck(laymanDbPath());
    }
  }
}

/** @param recovery puts back a database that was set aside (`supervisor.ts`); without it there is no such route. */
export function createServer(config: LaymanConfig, recovery?: RecoveryControl): LaymanServer {
  const dbHealth = new DatabaseHealth({ dbPath: laymanDbPath() });
  const db = openDatabase((opened) => dbHealth.attach(opened));
  try {
    return buildServer(config, db, dbHealth, recovery);
  } catch (err) {
    db.close();
    throw err;
  }
}

function buildServer(config: LaymanConfig, db: Database, dbHealth: DatabaseHealth, recovery?: RecoveryControl): LaymanServer {
  const fastify = Fastify({
    logger: {
      level: 'warn',
    },
    // Default 1MB body limit is too small for PostToolUse payloads, which
    // embed full tool output (large file reads, command stdout, etc.).
    bodyLimit: 10 * 1024 * 1024,
  });
  const closeFastify = closeWithin(fastify, STOP_GRACE_MS, () => {
    for (const ws of wsClients) (ws as { terminate?: () => void }).terminate?.();
  });
  let stopping = false;

  const eventStore = new EventStore();
  const pendingManager = new PendingApprovalManager(config.hookTimeout);
  const analysisEngine = new AnalysisEngine(config.analysis);
  const gate = new SessionGate();
  const startTime = Date.now();
  // DriftMonitor is initialized here with a placeholder broadcast function.
  // The real broadcast is wired up after wsClients is defined below.
  let driftMonitor: DriftMonitor;

  // Wire PII filter — checks config on every event so toggling takes effect immediately.
  // `glove.showIpAddresses` keeps IP addresses in gloved sessions only: the addresses a sandbox
  // reached are what the network views exist to show. Not "has a session name" — a renamed
  // Claude Code session has one too, and is no sandbox.
  const ipKeep = () => (getConfig().glove.showIpAddresses ? IP_CATEGORIES : undefined);
  const piiKeep = (sessionId: string) => (eventStore.isGloved(sessionId) ? ipKeep() : undefined);
  eventStore.setDataFilter((data, sessionId) => {
    if (getConfig().piiFilter) return filterPii(data, piiKeep(sessionId));
    return data;
  });
  // Layman's-terms explanations bypass EventData entirely (attachLaymans), so they need
  // their own filter hook to get the same redaction as everything else leaving the store.
  eventStore.setStringFilter((text, sessionId) => (getConfig().piiFilter ? redactString(text, piiKeep(sessionId)) : text));

  // In-memory queue of prompts to be relayed to OpenCode by the plugin.
  interface PendingPrompt { id: string; sessionId: string; prompt: string; queuedAt: number }
  const promptQueue: PendingPrompt[] = [];

  let activeConfig = config;
  const getConfig = (): LaymanConfig => activeConfig;
  // Redacts a session's cwd for anything leaving the process (client display,
  // persisted storage, or LLM prompts) when the PII filter is enabled. Kept
  // separate from EventStore's own dataFilter because some internal-only
  // consumers (e.g. the OpenCode prompt relay) need the literal filesystem
  // path to function and must not be redacted.
  const filterCwd = (cwd: string): string => getConfig().piiFilter ? redactString(cwd) : cwd;

  // Curation (folders, bookmarks, highlights) is editable only on its origin
  // host (multi-host sync §3.6). A null host_id is a pre-sync local row and is
  // treated as local; a not-yet-recorded id lets the route's own 404 answer.
  const isLocalCuration = (
    table: 'bookmarks' | 'bookmark_folders' | 'highlights' | 'highlight_folders',
    id: string,
  ): boolean => {
    const row = db.prepare(`SELECT host_id FROM ${table} WHERE id = ?`).get(id) as { host_id: string | null } | undefined;
    if (!row) return true;
    return !row.host_id || row.host_id === getConfig().sync.hostId;
  };
  const READONLY_CURATION = { error: 'This item belongs to another host and is read-only here' };

  const resolvedServerUrl = (): string => resolveHookUrl(activeConfig);

  const makeInstaller = (): HookInstaller =>
    new HookInstaller({
      serverUrl: resolvedServerUrl(),
      hookTimeout: activeConfig.hookTimeout,
    });

  /**
   * Directories Layman is tracking, as absolute paths that exist.
   * Hook-repair routes are restricted to these so they cannot be used to
   * rewrite settings files at an arbitrary path on disk.
   */
  const trackedCwds = (): string[] => {
    const raw = [
      ...eventStore.getSessions().map((s) => s.cwd),
      ...bookmarkStore.listRecordedSessions().map((s) => s.cwd),
    ];
    const dirs = new Set(raw.filter(Boolean).map(expandHome));
    return [...dirs].filter((dir) => existsSync(dir));
  };

  /**
   * Resolves the `cwd` parameter against the tracked set.
   * Returns every tracked directory when omitted, or null when the requested
   * directory is not one Layman knows about.
   */
  const resolveTrackedCwds = (cwd?: string): string[] | null => {
    const tracked = trackedCwds();
    if (!cwd) return tracked;
    const target = resolve(expandHome(cwd));
    return tracked.some((dir) => resolve(dir) === target) ? [target] : null;
  };

  // Passive-watcher sources: the native root always, plus glove sandbox roots
  // when enabled. Native precedes glove so it wins any path collision. The glove
  // source emits Vibe, pi and Claude Code roots (`observe/<id>/transcripts/`); each
  // watcher filters roots() to the agent type it parses, so the shared source
  // instance feeds all three.
  const gloveSource = new GloveSource(() => {
    const glove = getConfig().glove;
    return glove.enabled ? expandHome(glove.home) : null;
  });
  // Network views of gloved sessions: `observe/<id>/net/` under the same home,
  // with grants from glove's registry and session.json (netobs/discovery.ts).
  const netObs = new NetObs({
    getGloveHome: () => {
      const glove = getConfig().glove;
      return glove.enabled && glove.network.enabled ? expandHome(glove.home) : null;
    },
    // Only `request` (record: full) is agent-derived text; see netobs/store.ts.
    stringFilter: (text) => (getConfig().piiFilter ? redactString(text, ipKeep()) : text),
    controlEnabled: () => getConfig().glove.network.controlEnabled,
    getGeoPath: () => {
      const p = getConfig().glove.network.geoipDbPath.trim();
      return p ? expandHome(p) : '';
    },
    getVpnDomains: () => getConfig().glove.network.vpnDomains ?? [],
    // Rollups kept across restarts (netobs/persist.ts), only while recording is on,
    // never synced. The history is first used when polling starts.
    history: {
      enabled: () => getConfig().sessionRecording,
      load: () => netHistory().load(),
      save: (rows) => netHistory().save(rows),
    },
    onHistoryError: (err) => dbHealth.report(err, 'Network history'),
  });
  let netHistoryImpl: SqliteNetHistory | null = null;
  const netHistory = () => (netHistoryImpl ??= new SqliteNetHistory(db, () => getConfig().sessionRecording));
  const vibeWatcher = new VibeSessionWatcher(eventStore, gate, getConfig, [
    new NativeVibeSource(),
    gloveSource,
  ]);
  /** On a sync remote whose database was replaced: when. Central may already hold anything from before that. */
  const sentBefore = (): number | null => (getConfig().sync.role === 'remote' ? lastSwap(laymanDbPath())?.at ?? null : null);
  let recordedCursorStmt: BetterSqlite3.Statement<unknown[]> | null = null;
  // What a passive watcher's restart replay must skip: shared by the pi and gloved Claude Code watchers.
  const recordedCursor = (sessionId: string) => {
    // Only a recorded session can be recorded twice; with recording off the replay is what shows it.
    if (!getConfig().sessionRecording) return null;
    recordedCursorStmt ??= db.prepare(`SELECT json_extract(data_json, '$.transcriptEventId') AS tid, json_extract(data_json, '$.transcriptAt') AS tat
      FROM recorded_events WHERE session_id = ?`);
    const rows = recordedCursorStmt.all(sessionId) as Array<{ tid: string | null; tat: number | null }>;
    const cursor = recordedCursorFrom(rows, (id) => redactString(id));
    const sent = sentBefore();
    return sent === null ? cursor : { ...cursor, legacyThrough: Math.max(sent, cursor.legacyThrough ?? sent) };
  };
  const piWatcher = new PiSessionWatcher(eventStore, gate, getConfig, [
    new NativePiSource(),
    gloveSource,
  ], recordedCursor);
  // Gloved Claude Code only: native Claude Code is recorded over hooks, so it has no source here.
  const claudeCodeWatcher = new ClaudeCodeSessionWatcher(eventStore, gate, getConfig, [gloveSource], recordedCursor);

  // Persistent storage
  // Establish this host's identity before any recorded-data write, so the sync
  // journal triggers can stamp rows with the local host id (see sync/identity.ts).
  ensureHostIdentity(config, db, undefined, (err) => dbHealth.report(err, 'Host statistics'));
  const bookmarkStore = new BookmarkStore(db);
  const highlightStore = new HighlightStore(db);
  const turnStore = new TurnStore(db, eventStore, bookmarkStore);
  const recorder = new SessionRecorder(
    db,
    () => getConfig().sessionRecording,
    () => getConfig().piiFilter,
    (err) => dbHealth.report(err, 'Recording an event'),
  );
  recorder.attach(eventStore);
  eventStore.setHistoryProbe(recordedActivityProbe(db));
  eventStore.setSubagentProbe(recordedSubagentsProbe(db));
  // History import and JSON import write straight to SQLite, never through EventStore,
  // so they get the store's redaction here. History import marks a glove root's sessions gloved.
  recorder.setImportFilter((event) => {
    if (!getConfig().piiFilter) return event;
    return filterEventPii(event, piiKeep(event.sessionId));
  });

  // ─── Multi-host sync ──────────────────────────────────────────────────────
  // Journal reads and applier writes go straight through SQLite (never through
  // EventStore); the pusher runs only in the 'remote' role. See CLAUDE.md → Multi-host sync.
  const syncJournal = new SyncJournal(db);
  const syncApplier = new SyncApplier(db);
  const syncPeers = new PeerStore(db);
  const remoteRegistry = new RemoteSessionRegistry();
  let syncPusher: SyncPusher | null = null;
  let syncPuller: SyncPuller | null = null;

  function syncPresence(): PresencePayload {
    const sessions = eventStore.getSessions();
    return {
      activeSessionIds: sessions.filter((s) => gate.isActive(s.sessionId)).map((s) => s.sessionId),
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        cwd: filterCwd(s.cwd),
        agentType: s.agentType,
        sessionName: s.sessionName,
        lastSeen: s.lastSeen,
        ...(s.quiet ? { quiet: true } : {}),
      })),
    };
  }

  // Set by the Knowledge routes: a Settings change may change every note's end (`silica.noteDays`).
  let knowledgeConfigChanged: () => void = () => {};

  // Injectable so tests can drive the pusher without a network; overridden in
  // reconcileSync() to a real HTTP client bound to the current config.
  let makeSyncClient: (() => SyncClient) | null = null;

  function reconcileSync(): void {
    // A settings change that arrives while stopping must not start it again.
    if (stopping) return;
    const wantRemote = getConfig().sync.role === 'remote'
      && !!getConfig().sync.centralUrl
      && !!getConfig().sync.token
      && getConfig().sessionRecording;
    if (wantRemote && !syncPusher) {
      const client = (makeSyncClient ?? (() => createHttpSyncClient(getConfig, SERVER_VERSION)))();
      syncPusher = new SyncPusher(db, client, getConfig, {
        onError: (err) => dbHealth.report(err, 'Sync push'),
        laymanVersion: SERVER_VERSION,
        getPresence: syncPresence,
        onStatus: () => broadcastSyncStatus(),
        log: (msg) => console.log(`[sync] ${msg}`),
      });
      syncPusher.start();
    } else if (!wantRemote && syncPusher) {
      syncPusher.stop();
      syncPusher = null;
    }

    // Mirror pull runs only for a remote with mirror enabled.
    const wantMirror = wantRemote && getConfig().sync.mirror;
    if (wantMirror && !syncPuller) {
      const client = (makeSyncClient ?? (() => createHttpSyncClient(getConfig, SERVER_VERSION)))();
      syncPuller = new SyncPuller(db, client, getConfig, {
        onError: (err) => dbHealth.report(err, 'Sync pull'),
        laymanVersion: SERVER_VERSION,
        onStatus: () => broadcastSyncStatus(),
        log: (msg) => console.log(`[sync] ${msg}`),
      });
      syncPuller.start();
    } else if (!wantMirror && syncPuller) {
      syncPuller.stop();
      syncPuller = null;
    }
  }

  // Track connected WebSocket clients (@fastify/websocket v10: handler arg is the socket directly)
  const wsClients = new Set<{ readyState: number; send: (data: string) => void }>();

  function broadcast(message: ServerMessage): void {
    const json = JSON.stringify(message);
    for (const client of wsClients) {
      if (client.readyState === 1 /* OPEN */) {
        client.send(json);
      }
    }
  }

  /** The backup's path as the user's own machine names it. */
  const dbHealthDto = (h: DbHealth): DbHealth => ({ ...h, backup: h.backup && tildeHostPath(h.backup) });
  dbHealth.on('changed', (h: DbHealth) => broadcast({ type: 'db:health', health: dbHealthDto(h) }));

  /**
   * The last net for damage met where nothing catches it (a timer, a watcher's poll): report it and
   * carry on, because exiting only brings the same error back after the restart. better-sqlite3 has
   * rolled back by the time it throws. Every other error still ends the process, as Node would.
   */
  function onUncaught(err: unknown): void {
    if (dbHealth.report(err, 'Background work')) return;
    console.error(err);
    process.exit(1);
  }

  /**
   * Work nothing waits for. `stop()` closes the database under it, which ends it at its next
   * statement: an import or a scan is repeated at the next start. That must not end the process.
   */
  function detached(where: string, work: Promise<unknown>): void {
    work.catch((err: unknown) => {
      if (db.open && !dbHealth.report(err, where)) console.error(`[layman] ${where} failed:`, err);
    });
  }

  const backups = new DatabaseBackups({
    db, dbPath: laymanDbPath(), health: dbHealth,
    scheduled: () => getConfig().databaseBackups && getConfig().sessionRecording,
  });

  // Now that broadcast exists, create the DriftMonitor
  driftMonitor = new DriftMonitor(eventStore, analysisEngine, pendingManager, getConfig, broadcast);

  // ─── Sync status/host broadcasts (throttled) ──────────────────────────────
  // Status is high-churn during a backfill; hosts change per applied batch.
  let syncStatusTimer: ReturnType<typeof setTimeout> | null = null;
  function broadcastSyncStatus(): void {
    if (syncStatusTimer) return;
    syncStatusTimer = setTimeout(() => {
      syncStatusTimer = null;
      if (!syncPusher || !db.open) return;
      const pull = syncPuller?.status();
      broadcast({ type: 'sync:status', status: { ...syncPusher.status(), ...(pull ? { pull } : {}) } });
    }, 1000);
  }
  let syncHostsTimer: ReturnType<typeof setTimeout> | null = null;
  function broadcastSyncHosts(): void {
    if (syncHostsTimer) return;
    syncHostsTimer = setTimeout(() => {
      syncHostsTimer = null;
      if (db.open) broadcast({ type: 'sync:hosts', hosts: hostsWithStats(db) });
    }, 5000);
  }
  // The push apply defers per-batch stats (deferStats) to avoid an O(n²) recompute
  // during a large remote's backfill. Refresh the pushing host's counters on a
  // per-host debounce instead, so a burst of batches recomputes once, not per batch.
  const hostStatsTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleHostStats(hostId: string): void {
    if (hostStatsTimers.has(hostId)) return;
    hostStatsTimers.set(hostId, setTimeout(() => {
      hostStatsTimers.delete(hostId);
      if (!db.open) return;
      try { updateHostStats(db, hostId); } catch (err) { dbHealth.report(err, 'Host statistics'); }
      broadcastSyncHosts();
    }, 3000));
  }
  // A remote applying central's data and a central applying a push both change
  // host counters; refresh the pushing host's counters (throttled) and the table.
  syncApplier.on('applied', (info: { originHostId: string }) => scheduleHostStats(info.originHostId));

  // Remote presence changes (a session appearing, its lastSeen advancing, and
  // above all the active→idle flip once a stale remote stops pushing) reach an
  // already-connected dashboard only if central re-sends the sessions list. A
  // push drives the first two, but the idle flip fires purely on elapsed time
  // with no push behind it, so a sweep re-evaluates it. Signature-guarded so an
  // unchanged sweep emits nothing, and self-terminating once no remote session
  // is active (a later push restarts it).
  const REMOTE_PRESENCE_SWEEP_MS = 2000;
  let remotePresenceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRemoteSig = '';
  function refreshRemotePresence(): void {
    const sessions = buildSessionsList();
    const remote = sessions.filter(s => s.remote);
    const sig = remote.map(s => `${s.hostId}:${s.sessionId}:${s.active ? 1 : 0}:${s.lastSeen}`).join('|');
    if (sig !== lastRemoteSig) {
      lastRemoteSig = sig;
      broadcast({ type: 'sessions:list', sessions });
    }
    if (remotePresenceTimer) { clearTimeout(remotePresenceTimer); remotePresenceTimer = null; }
    if (remote.some(s => s.active)) {
      remotePresenceTimer = setTimeout(refreshRemotePresence, REMOTE_PRESENCE_SWEEP_MS);
    }
  }

  // ─── Sync log compaction/retention (both roles, every 10 min) ─────────────
  // Never touches entity tables. On a remote, drops own-origin entries already
  // acked by central; on a central, drops entries past the retention window.
  const SYNC_MAINTENANCE_MS = 10 * 60 * 1000;
  let syncMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
  function runSyncMaintenance(): void {
    const cfg = getConfig();
    // What is recorded after a rebuild's copy is found by its journal lines.
    if (cfg.sync.role === 'standalone' || recovery?.rebuild.active()) return;
    const localHostId = cfg.sync.hostId;
    if (cfg.sync.role === 'remote') {
      const acked = new SyncState(db).get('push_acked_seq');
      syncJournal.compact({ localHostId, pushAckedSeq: acked === null ? null : Number(acked) });
    } else if (cfg.sync.role === 'central') {
      syncJournal.compact({ localHostId, retentionMs: cfg.sync.logRetentionDays * 24 * 60 * 60 * 1000 });
    }
  }

  // ─── Live token streaming ─────────────────────────────────────────────────
  const liveStreams = new LiveStreamStore();
  // Deltas never pass through EventStore, so they never meet its PII filter.
  // Wire the same redaction in here — see LiveStreamStore.setStringFilter for
  // why it is applied to the accumulated buffer rather than to each delta.
  liveStreams.setStringFilter((text) => (getConfig().piiFilter ? redactString(text) : text));
  liveStreams.start();

  /**
   * Coalesce stream broadcasts to ~10 Hz per session.
   *
   * A local model on a fast GPU generates far quicker than a browser can
   * usefully repaint, and the producer already batches. Re-amplifying that to
   * one frame per delta would saturate the socket and the React render loop for
   * no visible gain. The trailing timer guarantees the final state of a burst is
   * always sent, so the last tokens before a pause are never left unrendered.
   */
  const STREAM_BROADCAST_INTERVAL_MS = 100;
  const streamPending = new Map<string, LiveStream>();
  const streamTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function flushStream(sessionId: string): void {
    const stream = streamPending.get(sessionId);
    streamPending.delete(sessionId);
    streamTimers.delete(sessionId);
    if (stream) broadcast({ type: 'stream:update', sessionId, stream });
  }

  liveStreams.on('stream:update', (stream: LiveStream) => {
    streamPending.set(stream.sessionId, stream);
    if (streamTimers.has(stream.sessionId)) return;
    streamTimers.set(
      stream.sessionId,
      setTimeout(() => flushStream(stream.sessionId), STREAM_BROADCAST_INTERVAL_MS),
    );
  });

  liveStreams.on('stream:end', (sessionId: string) => {
    // Drop any coalesced partial: it is superseded by the committed
    // agent_response, and delivering it after the end would resurrect the row.
    const timer = streamTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    streamTimers.delete(sessionId);
    streamPending.delete(sessionId);
    broadcast({ type: 'stream:end', sessionId });
  });

  // Build sessions list annotated with active flag from the gate
  function buildSessionsList() {
    const local = eventStore.getSessions().map(s => ({
      ...s,
      cwd: filterCwd(s.cwd),
      active: gate.isActive(s.sessionId),
    }));
    // Merge live remote sessions reported by enrolled peers (central role). Local
    // first, then remote by recency, so the dashboard leads with this machine.
    return [...local, ...remoteRegistry.list()];
  }

  // ─── Full-session investigation context ───────────────────────────────────
  // Context assembly priority for analyze/laymans/ask: (1) the selected event verbatim
  // (handled by callers), (2) a window of surrounding events, (3) a rolling summary of
  // everything older than that window. The summary is cached per session and refreshed
  // in the background — it never blocks the caller, so the first investigation in a long
  // session simply lacks it until the background summarization completes.
  // The split itself (what comes before the event, the conversation, the window) is
  // pure and tested in analysis/context.ts.
  const sessionSummaryCache = new Map<string, string>();
  // Keyed per window (below), so one long session adds an entry for every window it is
  // investigated at: bounded, oldest first, and one summarisation per window at a time.
  const SESSION_SUMMARY_CACHE_MAX = 200;
  const sessionSummaryInFlight = new Set<string>();

  /**
   * The session's events around `eventId`. The live store when it holds the event; else the
   * recorded session, so an event evicted from the ring is read among its own neighbours,
   * never against a live tail that came after it (assembleContext treats an id it cannot
   * find as the latest).
   */
  function getSessionEventsForContext(sessionId: string, eventId: string): import('./events/types.js').TimelineEvent[] {
    const live = eventStore.getAll().filter((e) => e.sessionId === sessionId);
    if (live.some((e) => e.id === eventId)) return live;
    const recorded = bookmarkStore.getEventsForSession(sessionId);
    return recorded.length > 0 ? recorded : live;
  }

  function buildSessionContext(sessionId: string, eventId: string, modelOverride?: string): {
    recentEvents: Array<{ type: string; summary: string }>;
    conversation: ConversationItem[];
    sessionSummary?: string;
  } {
    const { recentEvents, conversation, older } = assembleContext(getSessionEventsForContext(sessionId, eventId), eventId);
    if (older.length === 0) return { recentEvents, conversation };

    // Keyed by session and the last summarised event, so an earlier event's window is not
    // answered with a later one's summary (or the reverse).
    const key = `${sessionId}:${older[older.length - 1].id}`;
    const cached = sessionSummaryCache.get(key);
    if (!cached && !sessionSummaryInFlight.has(key)) {
      sessionSummaryInFlight.add(key);
      void analysisEngine.summarizeSession(older.map(summarizeEventForContext), process.cwd(), modelOverride)
        .then((result) => {
          sessionSummaryCache.set(key, result.summary);
          while (sessionSummaryCache.size > SESSION_SUMMARY_CACHE_MAX) {
            sessionSummaryCache.delete(sessionSummaryCache.keys().next().value!);
          }
        })
        .catch(() => {})
        .finally(() => sessionSummaryInFlight.delete(key));
    }

    return { recentEvents, conversation, sessionSummary: cached };
  }

  // Forward store events to WebSocket
  eventStore.on('event:new', (event) => {
    broadcast({ type: 'event:new', event });
  });

  eventStore.on('sessions:changed', () => {
    broadcast({ type: 'sessions:list', sessions: buildSessionsList() });
  });

  eventStore.on('event:update', (event) => {
    broadcast({ type: 'event:update', eventId: event.id, updates: event });
  });

  // Forward pending manager events to WebSocket
  pendingManager.on('pending:new', (approval) => {
    broadcast({
      type: 'approval:pending',
      approval: {
        id: approval.id,
        eventName: approval.eventName,
        toolName: approval.toolName,
        toolInput: approval.toolInput,
        sessionId: approval.sessionId,
        timestamp: approval.timestamp,
        analysis: approval.analysis,
      },
    });
  });

  pendingManager.on('pending:updated', (approval) => {
    // Re-send the approval with updated analysis
    broadcast({
      type: 'approval:pending',
      approval: {
        id: approval.id,
        eventName: approval.eventName,
        toolName: approval.toolName,
        toolInput: approval.toolInput,
        sessionId: approval.sessionId,
        timestamp: approval.timestamp,
        analysis: approval.analysis,
      },
    });
  });

  pendingManager.on('pending:resolved', (approvalId, decision) => {
    broadcast({ type: 'approval:resolved', approvalId, decision });
  });

  // Forward gate events to WebSocket
  gate.on('session:activated', (sessionId: string) => {
    broadcast({ type: 'session:activated', sessionId });
  });

  gate.on('session:deactivated', (sessionId: string) => {
    broadcast({ type: 'session:deactivated', sessionId });
  });

  async function registerPlugins(): Promise<void> {
    await fastify.register(cors, {
      origin: true,
      credentials: true,
    });

    // A route that meets damage answers 500 as before, and the database gets checked.
    fastify.addHook('onError', async (_request, _reply, error) => { dbHealth.report(error, 'A request'); });

    // Compress only big frames: a glove session's net:snapshot is ~1 KB per flow (500 flows
    // ≈ 520 KB) and repetitive JSON, while the frequent small frames (deltas, events) are not
    // worth the CPU. Browsers negotiate permessage-deflate on their own.
    await fastify.register(websocket, { options: { perMessageDeflate: { threshold: 8 * 1024 } } });

    // Multi-host sync routes (gzip request decompression scoped to them).
    await registerSyncRoutes(fastify, {
      db,
      getConfig,
      journal: syncJournal,
      applier: syncApplier,
      peers: syncPeers,
      getPusher: () => syncPusher,
      getPuller: () => syncPuller,
      registry: remoteRegistry,
      // Remote live-tail events ride the same event:new frame as local ones; the
      // client looks host up via the session, so TimelineEvent stays unchanged.
      onLiveEvents: (events) => {
        for (const event of events) broadcast({ type: 'event:new', event });
        refreshRemotePresence();
      },
      laymanVersion: SERVER_VERSION,
    });

    await registerWebUi(fastify);
  }

  function registerRoutes(): void {
    // Turn model + data egress (see docs: addressable URLs)
    registerTurnRoutes(fastify, { turnStore, bookmarkStore, getConfig });

    // Network views of glove sessions. Trace joins them to the Layman sessions
    // GloveSource named after the glove session (sessionName = token).
    const sessionsNamedStmt = db.prepare('SELECT session_id FROM recorded_sessions WHERE session_name = ?');
    // The glove pi transcripts GloveSource exports: the files the pi watcher tails.
    const piUsage = new PiUsageReader(() => gloveSource.roots());
    registerNetRoutes(fastify, {
      netObs,
      trace: {
        sessionsNamed: (token) => [...new Set([
          ...eventStore.getSessions().filter((s) => s.sessionName === token).map((s) => s.sessionId),
          ...(sessionsNamedStmt.all(token) as Array<{ session_id: string }>).map((r) => r.session_id),
        ])],
        session: (sessionId) => turnStore.listTurnsWithEvents(sessionId),
        events: (sessionId) => turnStore.eventsFor(sessionId),
      },
      tokens: (token, range) => piUsage.sum(token, range),
    });

    // Styx: the matrix feed (docs/extensions/styx.md). Reads Layman's own records only.
    const sessionNameStmt = db.prepare('SELECT session_name FROM recorded_sessions WHERE session_id = ?');
    const recordedStmt = db.prepare('SELECT 1 FROM recorded_sessions WHERE session_id = ?');
    const gloveTokenFor = (sessionId: string, live: ReadonlyMap<string, string | undefined>): string | null => {
      // Live sessions know their name; only one not live is looked up in the recording.
      const name = live.has(sessionId) ? live.get(sessionId)
        : (sessionNameStmt.get(sessionId) as { session_name: string | null } | undefined)?.session_name;
      return name && netObs.store.has(name) ? name : null;
    };
    const liveNames = () => new Map(eventStore.getSessions().map((s) => [s.sessionId, s.sessionName] as const));
    const startedAt = Date.now();
    registerStyxRoutes(fastify, {
      enabled: () => getConfig().styx?.enabled === true,
      godotDir: () => settingDir(getConfig().styx?.godotDir ?? '', join(laymanDataDir(), 'styx', 'godot')),
      store: netObs.store,
      gloveTokenOf: (id) => gloveTokenFor(id, liveNames()),
      sessionExists: (id) => eventStore.getSessions().some((s) => s.sessionId === id) || recordedStmt.get(id) !== undefined,
      events: (id) => turnStore.eventsFor(id),
      memory: (id) => {
        const all = eventStore.getAll();
        // Memory holds every event since startup, until the ring starts dropping the oldest.
        return { events: all.filter((e) => e.sessionId === id), since: eventStore.full && all.length > 0 ? all[0].timestamp : startedAt };
      },
      liveStandardSessions: () => {
        const live = liveNames();
        return [...live.keys()].filter((id) => gloveTokenFor(id, live) === null);
      },
    });

    // Silica: the knowledge store made from Layman's records, and questions asked of it (docs/extensions/silica.md).
    const knowledgeNotes = new NoteStore(db);
    const knowledgeGenerator = new KnowledgeGenerator({
      db,
      notes: () => knowledgeNotes.list(),
      noteDays: () => getConfig().silica.noteDays,
      eventsFor: (id) => turnStore.eventsFor(id),
      storeDir: () => silicaStoreDir(getConfig().silica.storeDir),
      silicaDir,
      settings: () => {
        const { harnesses, includeRemoteHosts } = getConfig().silica;
        return { harnesses, includeRemoteHosts };
      },
      baseUrl: () => resolveInstanceUrl(getConfig()),
      hostPath: toHostPath,
      tokenEnv: () => (process.env[SILICA_TOKEN_ENV] ? SILICA_TOKEN_ENV : undefined),
    });
    // Before the Silica container starts (it waits for Layman's health check): a token set since the
    // store was made must be in the deployment file, or Silica refuses to listen.
    try {
      knowledgeGenerator.refreshDeployment();
    } catch (err) {
      fastify.log.warn({ err }, 'Could not update the Silica deployment file');
    }
    // The only address the knowledge code sends a request to is `silica.url`.
    const silicaClient = new SilicaClient(() => ({ url: getConfig().silica.url, token: getConfig().silica.token }));
    const silicaContainer = () => containerState(process.env, getConfig().silica);
    const knowledgeQueries = new QueryStore(db);
    knowledgeQueries.failRunning('Layman restarted while this question was running.');
    turnStore.resolveKnowledge(() => getConfig().silica.enabled);
    knowledgeConfigChanged = registerKnowledgeRoutes(fastify, {
      enabled: () => getConfig().silica.enabled,
      generator: knowledgeGenerator,
      analysis: () => getConfig().analysis,
      broadcast,
      showPath: tildeHostPath,
      hostPath: toHostPath,
      recordedHarnesses: () => countRecordedSessionsByAgentType(db),
      silica: { url: () => silicaClient.url(), probe: () => silicaClient.probe(), container: silicaContainer },
      queries: knowledgeQueries,
      notes: knowledgeNotes,
      noteDays: () => getConfig().silica.noteDays,
      activity: new ActivityReader(db),
      filterText: (text) => (getConfig().piiFilter ? redactString(text) : text),
      pipeline: () => {
        const { facts, maxAnswerTokens, expandQueries, thoroughSessions } = getConfig().silica;
        let notesByConcept: Map<string, FactNote> | undefined;
        return {
          store: { prepare: (scope) => knowledgeGenerator.prepare(scope), repair: (found) => knowledgeGenerator.repair(found) },
          silica: silicaClient,
          // A question is asked by the person in front of the page: it goes ahead of background analysis.
          model: () => (modelState(getConfig().analysis).configured
            ? { complete: (system, user, options) => analysisEngine.complete(system, user, options, 'high') }
            : null),
          settings: () => ({ facts, maxAnswerTokens, expandQueries, thoroughSessions }),
          startCommand: () => startCommand(tildeHostPath(knowledgeGenerator.deploymentPath()), silicaContainer() !== null),
          noteOf: (concept) => {
            // Read once per question, when its first note fact is located.
            notesByConcept ??= new Map(knowledgeNotes.list().map((n) => [
              notePath(n.id).replace(/\.md$/, ''),
              { id: n.id, expiresAt: noteExpires(n.updatedAt, getConfig().silica.noteDays), queryId: n.queryId },
            ]));
            return notesByConcept.get(concept) ?? null;
          },
        };
      },
    });

    // Text-to-speech pass-through to speaches (speaches has CORS off by default)
    registerTtsRoutes(fastify, { getConfig });
    registerFsBrowseRoutes(fastify);

    // The database's own health: the last check, a check now, and closing its notice (db/health.ts).
    fastify.get('/api/db/health', async () => dbHealthDto(dbHealth.get()));
    fastify.post('/api/db/check', async (_request, reply) => {
      try {
        return dbHealthDto(dbHealth.check());
      } catch (err) {
        return reply.status(503).send({ error: (err as Error).message });
      }
    });
    fastify.post<{ Body: { checkedAt?: number } | null }>('/api/db/health/dismiss', async (request, reply) => {
      const checkedAt = request.body?.checkedAt;
      if (typeof checkedAt !== 'number') return reply.status(400).send({ error: 'checkedAt is required' });
      return dbHealthDto(dbHealth.dismiss(checkedAt));
    });

    if (recovery) {
      registerDbRebuildRoutes(fastify, recovery, {
        getConfig, damaged: () => dbHealth.get().state === 'damaged', copy: (dest, signal) => copyOpen(db, dest, signal),
      });
      registerDbRecoveryRoutes(fastify, recovery, { getConfig });
      registerDbBackupRoutes(fastify, recovery, {
        getConfig,
        live: {
          backups,
          eventsSince({ at, counts }) {
            try {
              const count = (where: string, ...args: number[]) =>
                (db.prepare(`SELECT COUNT(*) AS n FROM recorded_events ${where}`).get(...args) as { n: number }).n;
              // Imported and synced events keep their old times: the difference in number shows those.
              return Math.max(count('WHERE timestamp > ?', at), counts ? count('') - counts.events : 0);
            } catch (err) {
              dbHealth.report(err, 'Counting events');
              return null;
            }
          },
        },
      });
    }

    // Health check
    fastify.get('/api/health', async () => ({ status: 'ok', version: SERVER_VERSION }));

    // PII categories — returns the full list of PII categories for the UI
    fastify.get('/api/pii-categories', async () => ({
      categories: PII_CATEGORIES,
      groups: PII_GROUPS,
    }));

    // PII purge — scan all SQLite data for PII matches
    fastify.post('/api/pii-purge/scan', async () => {
      return scanPii(db);
    });

    // Recording recovery — on-demand gap fill across all stored sessions
    fastify.post('/api/recovery/scan', async () => {
      return recoverSessionGaps(db, eventStore);
    });

    // Historical session import — discover and import transcript files
    fastify.post<{ Body: { missingOnly?: boolean } | null }>('/api/import/history', async (request) => {
      return importHistoricalSessions(db, eventStore, recorder, {
        enrichExisting: request.body?.missingOnly !== true,
        gloveRoots: gloveSource.roots(),
      });
    });

    // PII purge — execute redaction on all SQLite data
    fastify.post<{ Body: { deleteBackups?: boolean } | null }>('/api/pii-purge/execute', async (request, reply) => {
      const deleteBackups = request.body?.deleteBackups === true;
      if (deleteBackups && (!fromOwnPage(request, getConfig()) || recovery?.busy())) {
        return reply.status(403).send({ error: 'The backups can only be deleted from Layman\'s own page, and not while the database is being changed.' });
      }
      // It holds a copy from before the purge.
      await recovery?.rebuild.cancel();
      const result = { ...executePurge(db), deletedBackups: deleteBackups ? await backups.deleteAll() : 0 };
      // Broadcast refreshed bookmarks since names may have been redacted
      broadcast({
        type: 'bookmarks:state',
        folders: bookmarkStore.listFolders(),
        bookmarks: bookmarkStore.listAllBookmarks(),
      });
      return result;
    });

    // Status
    fastify.get('/api/status', async (): Promise<SessionStatus> => {
      return {
        connected: true,
        pendingCount: pendingManager.size,
        eventCount: eventStore.size,
        uptime: Math.floor((Date.now() - startTime) / 1000),
      };
    });

    // Events
    fastify.get<{ Querystring: { offset?: string; limit?: string } }>(
      '/api/events',
      async (request) => {
        const offset = parseInt(request.query.offset ?? '0', 10);
        const limit = parseInt(request.query.limit ?? '50', 10);
        return {
          events: eventStore.getPage(offset, Math.min(limit, 200)),
          total: eventStore.size,
          offset,
          limit,
        };
      }
    );

    fastify.get<{ Params: { id: string } }>('/api/events/:id', async (request, reply) => {
      const event = eventStore.get(request.params.id);
      if (!event) return reply.status(404).send({ error: 'Event not found' });
      return event;
    });

    // Access log
    fastify.get<{ Params: { sessionId: string } }>(
      '/api/sessions/:sessionId/access-log',
      async (request) => {
        const { sessionId } = request.params;
        const live = eventStore.getAccessLog(sessionId);
        let result: { files: FileAccess[]; urls: UrlAccess[] };
        if (live.files.length > 0 || live.urls.length > 0) {
          result = live;
        } else {
          // Fall back to reconstructing from persisted events for historical sessions
          const events = bookmarkStore.getEventsForSession(sessionId);
          const files: FileAccess[] = [];
          const urls: UrlAccess[] = [];
          for (const ev of events) {
            if (ev.data.fileAccess) files.push(...ev.data.fileAccess);
            if (ev.data.urlAccess) urls.push(...ev.data.urlAccess);
          }
          result = { files, urls };
        }
        return getConfig().piiFilter ? redactValue(result, piiKeep(sessionId)) : result;
      }
    );

    fastify.get('/api/access-log', async () => {
      const sessions = eventStore.getSessions();
      const logs: Record<string, { files: unknown[]; urls: unknown[] }> = {};
      const applyPii = getConfig().piiFilter;
      for (const s of sessions) {
        const log = eventStore.getAccessLog(s.sessionId);
        logs[s.sessionId] = applyPii ? redactValue(log, piiKeep(s.sessionId)) as typeof log : log;
      }
      return logs;
    });

    // Pending approvals
    fastify.get('/api/pending', async () => {
      return { pending: pendingManager.getPendingDTO() };
    });

    fastify.post<{
      Params: { id: string };
      Body: { decision: 'allow' | 'deny' | 'ask'; reason?: string; updatedInput?: Record<string, unknown> };
    }>('/api/pending/:id/decide', async (request, reply) => {
      const { id } = request.params;
      const { decision, reason, updatedInput } = request.body;

      const resolved = pendingManager.resolveApproval(id, { decision, reason, updatedInput });
      if (!resolved) {
        return reply.status(404).send({ error: 'Approval not found or already resolved' });
      }
      return { ok: true };
    });

    // Config
    fastify.get('/api/config', async () => {
      return activeConfig;
    });

    fastify.post<{ Body: ConfigUpdate }>('/api/config', async (request) => {
      activeConfig = updateConfig(request.body);
      analysisEngine.configure(activeConfig.analysis);
      pendingManager.setHookTimeout(activeConfig.hookTimeout);
      saveConfig(activeConfig);
      reconcileSync();
      broadcast({ type: 'session:config', config: activeConfig });
      knowledgeConfigChanged();
      return activeConfig;
    });

    // Analysis
    fastify.post<{
      Params: { eventId: string };
      Body: { depth?: 'quick' | 'detailed' };
    }>('/api/analysis/:eventId', async (request, reply) => {
      const event = eventStore.get(request.params.eventId) ?? bookmarkStore.getEventById(request.params.eventId);
      if (!event) return reply.status(404).send({ error: 'Event not found' });

      const depth = request.body.depth ?? 'quick';
      try {
        broadcast({ type: 'analysis:start', eventId: event.id });
        const ctx = buildSessionContext(event.sessionId, event.id);
        const result = await analysisEngine.analyze({
          ...eventSubject(event),
          cwd: process.cwd(),
          depth,
          recentEvents: ctx.recentEvents,
          conversation: ctx.conversation,
          sessionSummary: ctx.sessionSummary,
        });
        eventStore.attachAnalysis(event.id, result);
        broadcast({ type: 'analysis:result', eventId: event.id, result });
        return result;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        broadcast({ type: 'analysis:error', eventId: event.id, error: errorMsg });
        return reply.status(500).send({ error: errorMsg });
      }
    });

    fastify.post<{
      Params: { eventId: string };
      Body: {
        question: string;
        model?: string;
        laymansTerms?: string;
        failureReason?: string;
        previousQuestions?: Array<{ question: string; answer: string }>;
      };
    }>('/api/analysis/:eventId/ask', async (request, reply) => {
      const event = eventStore.get(request.params.eventId) ?? bookmarkStore.getEventById(request.params.eventId);
      if (!event) return reply.status(404).send({ error: 'Event not found' });

      const ctx = buildSessionContext(event.sessionId, event.id, request.body.model);

      try {
        const result = await analysisEngine.ask(request.body.question, {
          ...eventSubject(event),
          previousAnalysis: event.analysis,
          laymansTerms: request.body.laymansTerms ?? event.laymans?.explanation,
          failureReason: request.body.failureReason ?? (event.data.error as string | undefined),
          previousQuestions: request.body.previousQuestions,
          recentSessionEvents: ctx.recentEvents,
          conversation: ctx.conversation,
          sessionSummary: ctx.sessionSummary,
          cwd: process.cwd(),
          modelOverride: request.body.model,
        }, 'high');
        recorder.recordQA(event.id, event.sessionId, {
          question: request.body.question,
          answer: result.text,
          model: result.model,
          tokensIn: result.tokens.input,
          tokensOut: result.tokens.output,
          latencyMs: result.latencyMs,
        });
        return { answer: result.text, tokens: result.tokens, latencyMs: result.latencyMs, model: result.model };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: errorMsg });
      }
    });

    // Session summary — generates a plain-English summary of the entire session.
    fastify.post<{
      Body: { sessionId?: string; model?: string };
    }>('/api/sessions/summary', async (request, reply) => {
      const { sessionId, model } = request.body;
      const allEvents = eventStore.getAll();
      let sessionEvents = sessionId
        ? allEvents.filter((e) => e.sessionId === sessionId)
        : allEvents;

      // Fall back to DB for historical sessions not in the live store
      if (sessionEvents.length === 0 && sessionId) {
        sessionEvents = bookmarkStore.getEventsForSession(sessionId);
      }

      if (sessionEvents.length === 0) {
        return reply.status(404).send({ error: 'No events found for session' });
      }

      // Build compact event list for summary
      const eventSummaries = sessionEvents.slice(-100).map((e) => ({
        type: e.type,
        summary: e.data.toolName
          ? `${e.data.toolName}: ${JSON.stringify(e.data.toolInput ?? {}).slice(0, 150)}`
          : (e.data.prompt as string | undefined)?.slice(0, 150) ?? e.type,
        toolName: e.data.toolName as string | undefined,
      }));

      // Try live sessions first, then recorded sessions for cwd. Filtered
      // before use since it's embedded verbatim in the LLM prompt below.
      const liveCwd = eventStore.getSessions().find((s) => !sessionId || s.sessionId === sessionId)?.cwd;
      const dbCwd = sessionId ? bookmarkStore.getRecordedSession(sessionId)?.cwd : undefined;
      const cwd = filterCwd(liveCwd ?? dbCwd ?? process.cwd());

      try {
        const result = await analysisEngine.summarizeSession(eventSummaries, cwd, model, 'high');
        return result;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: errorMsg });
      }
    });

    // Model discovery — lists available models for the configured or specified provider.
    // Accepts optional ?provider= and ?endpoint= overrides.
    fastify.get<{ Querystring: { endpoint?: string; provider?: string } }>('/api/models', async (request, reply) => {
      const provider = request.query.provider ?? activeConfig.analysis.provider;

      // Anthropic: return hardcoded model list (no public model list API)
      if (provider === 'anthropic') {
        return {
          models: [
            'haiku',
            'sonnet',
            'opus',
            'claude-haiku-4-5-20251001',
            'claude-sonnet-4-6',
            'claude-opus-4-6',
          ],
        };
      }

      // OpenAI provider uses the official OpenAI API
      const defaultEndpoint = provider === 'openai' ? 'https://api.openai.com/v1' : undefined;
      const rawEndpoint = request.query.endpoint ?? activeConfig.analysis.endpoint ?? defaultEndpoint;
      if (!rawEndpoint) {
        return reply.status(400).send({ error: 'No endpoint configured. Set an endpoint URL first.' });
      }

      const endpoint = resolveEndpoint(rawEndpoint.replace(/\/+$/, ''));
      const modelsUrl = endpoint.endsWith('/v1') ? `${endpoint}/models` : `${endpoint}/v1/models`;

      // Determine API key: use configured key, or fall back to provider-specific env vars
      const apiKey = activeConfig.analysis.apiKey
        ?? (provider === 'openai' ? process.env.OPENAI_API_KEY : undefined)
        ?? process.env.LAYMAN_API_KEY
        ?? 'not-needed';

      try {
        const res = await fetch(modelsUrl, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          return reply.status(res.status).send({ error: `Models endpoint returned HTTP ${res.status}` });
        }
        const data = await res.json() as { data?: { id: string }[] } | { models?: { id?: string; name?: string }[] };
        // Normalise: OpenAI format { data: [{id}] } or Ollama { models: [{name}] }
        const ids: string[] =
          'data' in data && Array.isArray(data.data)
            ? data.data.map((m) => m.id)
            : 'models' in data && Array.isArray(data.models)
              ? data.models.map((m) => m.id ?? m.name ?? '').filter(Boolean)
              : [];
        return { models: ids };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.status(502).send({ error: `Could not reach ${modelsUrl}: ${msg}` });
      }
    });

    // Shutdown
    fastify.post('/api/shutdown', async (_request, reply) => {
      reply.send({ ok: true });
      setImmediate(() => {
        void fastify.close();
        process.exit(0);
      });
    });

    // Setup status — check if hooks and slash command are installed
    fastify.get('/api/setup/status', async () => {
      const installer = makeInstaller();
      const status = mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl);
      return mergeRecordedCounts(status, countRecordedSessionsByAgentType(db));
    });

    // Orphaned project-level hooks — leftovers from before Layman installed
    // globally. claude-code merges them with the global set, so every hook
    // fires twice. Read-only.
    fastify.get<{ Querystring: { cwd?: string } }>('/api/setup/orphaned-hooks', async (request, reply) => {
      const dirs = resolveTrackedCwds(request.query.cwd);
      if (dirs === null) {
        return reply.status(400).send({ error: 'cwd is not a directory Layman is tracking' });
      }
      const reports = dirs.flatMap((dir) => findOrphanedProjectHooks(dir, resolvedServerUrl()));
      return { reports };
    });

    // Repair — removes only Layman's own hook entries, preserving foreign hooks
    // and every other key. Restricted to tracked session directories so the
    // route cannot be used to rewrite settings anywhere on disk.
    fastify.post<{ Body?: { cwd?: string } }>('/api/setup/repair-hooks', async (request, reply) => {
      const dirs = resolveTrackedCwds(request.body?.cwd);
      if (dirs === null) {
        return reply.status(400).send({ error: 'cwd is not a directory Layman is tracking' });
      }
      const repaired = dirs.flatMap((dir) => repairOrphanedProjectHooks(dir, resolvedServerUrl()));
      if (repaired.length > 0) {
        fastify.log.info(
          `Removed ${repaired.reduce((n, r) => n + r.hookCount, 0)} orphaned Layman hook(s) from ${repaired.length} file(s)`,
        );
      }
      return { repaired };
    });

    // Setup install — install selected clients (by id array) or all if omitted
    fastify.post<{ Body: { clients?: string[] } }>('/api/setup/install', async (request) => {
      const installer = makeInstaller();
      const { clients } = request.body ?? {};
      if (clients && clients.length > 0) {
        for (const id of clients) installer.installClient(id);
        // Remove newly-installed clients from declinedClients
        activeConfig = updateConfig({
          declinedClients: (activeConfig.declinedClients ?? []).filter((c) => !clients.includes(c)),
        });
        saveConfig(activeConfig);
        broadcast({ type: 'session:config', config: activeConfig });
      } else {
        installer.install();
        installer.installCommand();
        installer.installOptionalClientCommands();
        installer.installCodexHooks();
        installer.installClineHooks();
      }
      return mergeRecordedCounts(
        mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl),
        countRecordedSessionsByAgentType(db),
      );
    });

    // Setup install single client
    fastify.post<{ Params: { client: string } }>('/api/setup/install/:client', async (request) => {
      const { client } = request.params;
      const installer = makeInstaller();
      installer.installClient(client);
      activeConfig = updateConfig({
        declinedClients: (activeConfig.declinedClients ?? []).filter((c) => c !== client),
      });
      saveConfig(activeConfig);
      broadcast({ type: 'session:config', config: activeConfig });
      return mergeRecordedCounts(
        mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl),
        countRecordedSessionsByAgentType(db),
      );
    });

    // Setup uninstall single client
    fastify.post<{ Params: { client: string } }>('/api/setup/uninstall/:client', async (request) => {
      const { client } = request.params;
      const installer = makeInstaller();
      installer.uninstallClient(client);
      return mergeRecordedCounts(
        mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl),
        countRecordedSessionsByAgentType(db),
      );
    });

    // Record declined clients
    fastify.post<{ Body: { clients: string[] } }>('/api/setup/decline', async (request) => {
      const { clients } = request.body ?? {};
      if (clients && clients.length > 0) {
        activeConfig = updateConfig({
          declinedClients: [...new Set([...(activeConfig.declinedClients ?? []), ...clients])],
        });
        saveConfig(activeConfig);
        broadcast({ type: 'session:config', config: activeConfig });
      }
      return { ok: true };
    });

    // Remove a client from the declined list (without installing it)
    fastify.post<{ Params: { client: string } }>('/api/setup/undecline/:client', async (request) => {
      const { client } = request.params;
      activeConfig = updateConfig({
        declinedClients: (activeConfig.declinedClients ?? []).filter((c) => c !== client),
      });
      saveConfig(activeConfig);
      broadcast({ type: 'session:config', config: activeConfig });
      return mergeDeclined(makeInstaller().getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl);
    });

    // Open WebUI: install filter function via the Open WebUI REST API.
    // Accepts optional { url, apiKey } in the request body so the client can pass the current
    // form values without waiting for a config:update WebSocket round-trip first.
    fastify.post<{ Body?: { url?: string; apiKey?: string } }>(
      '/api/setup/openwebui/install',
      async (request, reply) => {
        const url = (request.body?.url ?? activeConfig.openWebUiUrl)?.trim();
        const apiKey = (request.body?.apiKey ?? activeConfig.openWebUiApiKey)?.trim();
        if (!url) return reply.status(400).send({ error: 'openWebUiUrl not configured' });
        const installer = makeInstaller();
        try {
          await installer.installOpenWebUIFunction(url, apiKey ?? '');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return reply.status(400).send({ error: msg });
        }
        return mergeRecordedCounts(
        mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl),
        countRecordedSessionsByAgentType(db),
      );
      },
    );

    // Open WebUI: uninstall filter function
    fastify.post('/api/setup/openwebui/uninstall', async (_request, reply) => {
      const url = activeConfig.openWebUiUrl?.trim();
      const apiKey = activeConfig.openWebUiApiKey?.trim();
      if (!url) return reply.status(400).send({ error: 'openWebUiUrl not configured' });
      const installer = makeInstaller();
      try {
        await installer.uninstallOpenWebUIFunction(url, apiKey ?? '');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.status(400).send({ error: msg });
      }
      return mergeRecordedCounts(
        mergeDeclined(installer.getStatus(), activeConfig.declinedClients ?? [], activeConfig.openWebUiUrl),
        countRecordedSessionsByAgentType(db),
      );
    });

    // Open WebUI: probe common URLs in parallel to auto-detect a running instance
    fastify.post('/api/setup/openwebui/detect', async (_request, reply) => {
      const candidates = [
        'http://host.docker.internal:3000',
        'http://host.docker.internal:8080',
        'http://localhost:3000',
        'http://localhost:8080',
      ];
      const results = await Promise.all(
        candidates.map(async (url) => {
          try {
            const res = await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(2000) });
            if (res.ok) {
              const data = await res.json().catch(() => ({})) as { version?: string };
              return { detected: true as const, url, version: data.version ?? null };
            }
          } catch { /* not reachable */ }
          return null;
        })
      );
      const found = results.find((r) => r !== null) ?? null;
      return reply.send(found ?? { detected: false, url: null, version: null });
    });

    // Send a prompt to an OpenCode session.
    // Strategy: try the OpenCode HTTP API directly (available when started with --port),
    // then fall back to queuing it for the plugin to relay via `opencode run`.
    fastify.post<{
      Params: { sessionId: string };
      Body: { prompt: string };
    }>('/api/sessions/:sessionId/prompt', async (request, reply) => {
      const { sessionId } = request.params;
      const { prompt } = request.body;

      if (!prompt?.trim()) {
        return reply.status(400).send({ error: 'prompt is required' });
      }

      const session = eventStore.getSessions().find((s) => s.sessionId === sessionId);
      if (!session) {
        return reply.status(404).send({ error: 'Session not found' });
      }
      // Harnesses whose integration polls the prompt queue and can inject the
      // result back into a running session. Everything else has no way to
      // receive a prompt it did not solicit.
      if (session.agentType !== 'opencode' && session.agentType !== 'pi') {
        return reply.status(400).send({
          error: `Prompt submission is not supported for ${session.agentType} sessions`,
        });
      }

      // pi has no HTTP surface of its own; its extension polls the queue and
      // calls pi.sendUserMessage(), which is strictly simpler than OpenCode's
      // HTTP-or-subprocess dance below.
      if (session.agentType === 'pi') {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        promptQueue.push({ id, sessionId, prompt: prompt.trim(), queuedAt: Date.now() });
        return { ok: true, method: 'queued' };
      }

      // Try OpenCode HTTP API first (only works when started with --port).
      // session.cwd is intentionally NOT passed through filterCwd here: this
      // is a same-host request to the local OpenCode process, which needs
      // the literal filesystem path to route the prompt — a redacted "~/..."
      // value would not resolve correctly. Never log or surface this URL.
      if (session.opencodeUrl) {
        try {
          const res = await fetch(
            `${session.opencodeUrl}/session/${sessionId}/prompt_async?directory=${encodeURIComponent(session.cwd)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ parts: [{ type: 'text', text: prompt.trim() }] }),
              signal: AbortSignal.timeout(5000),
            }
          );
          if (res.ok) return { ok: true, method: 'http' };
        } catch {
          // fall through to queue
        }
      }

      // Queue for plugin relay — the plugin polls this endpoint and submits via opencode run.
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      promptQueue.push({ id, sessionId, prompt: prompt.trim(), queuedAt: Date.now() });
      return { ok: true, method: 'queued' };
    });

    // ─── Prompt relay ─────────────────────────────────────────────────────
    // Polled by any harness integration that can inject a prompt into a running
    // session (the OpenCode plugin and the pi extension today).
    //
    // The `/api/opencode/*` spellings predate pi and are kept as aliases: an
    // OpenCode plugin installed before this change is a file on the user's disk
    // that we do not control the update timing of, and it polls the old path
    // forever until they reinstall.

    function takePendingPrompt(sessionIdsCsv: string) {
      const ids = sessionIdsCsv.split(',').filter(Boolean);
      if (ids.length === 0) return null;
      // Evict stale prompts (older than 10 minutes)
      const cutoff = Date.now() - 10 * 60 * 1000;
      while (promptQueue.length > 0 && promptQueue[0].queuedAt < cutoff) {
        promptQueue.shift();
      }
      const idx = promptQueue.findIndex((p) => ids.includes(p.sessionId));
      if (idx < 0) return null;
      return promptQueue[idx];
    }

    function dequeuePrompt(id: string) {
      const idx = promptQueue.findIndex((p) => p.id === id);
      if (idx >= 0) promptQueue.splice(idx, 1);
      return { ok: true };
    }

    for (const path of ['/api/prompts/pending', '/api/opencode/pending-prompt']) {
      fastify.get<{ Querystring: { sessionIds?: string } }>(
        path,
        async (request) => takePendingPrompt(request.query.sessionIds ?? ''),
      );
    }

    for (const path of ['/api/prompts/pending/:id', '/api/opencode/pending-prompt/:id']) {
      fastify.delete<{ Params: { id: string } }>(
        path,
        async (request) => dequeuePrompt(request.params.id),
      );
    }

    // Activate a session for monitoring
    fastify.post('/api/activate', async (request) => {
      // The session_id may come from the hook body (PreToolUse detection)
      // or from a direct curl call (no session_id in body).
      // For direct curl, we extract session_id from the most recent hook event.
      const body = request.body as { session_id?: string } | null;
      let sessionId = body?.session_id;

      if (!sessionId) {
        // Find the most recently seen session that isn't already activated
        const sessions = eventStore.getSessions();
        const recent = sessions.find((s) => !gate.isActive(s.sessionId));
        sessionId = recent?.sessionId;
      }

      if (!sessionId) {
        // Activate the most recent session we've seen from hooks
        // (the curl command itself triggers a PreToolUse hook with the session_id,
        // and the handler detects the activation pattern before this route is hit)
        return { ok: true, message: 'Session will be activated on next hook event' };
      }

      gate.activate(sessionId);
      return { ok: true, sessionId };
    });

    // Deactivate a session
    fastify.post<{ Body: { session_id?: string } | null }>('/api/deactivate', async (request) => {
      const body = request.body;
      const sessionId = body?.session_id;
      if (sessionId) {
        gate.deactivate(sessionId);
        return { ok: true, sessionId };
      }
      return { ok: false, error: 'session_id required' };
    });

    // Bookmark folders
    fastify.get('/api/bookmarks/folders', async () => {
      return { folders: bookmarkStore.listFolders() };
    });

    fastify.post<{ Body: { name: string } }>('/api/bookmarks/folders', async (request) => {
      const folder = bookmarkStore.createFolder(request.body.name);
      broadcast({ type: 'bookmarks:folder:created', folder });
      return { folder };
    });

    fastify.patch<{ Params: { id: string }; Body: { name?: string } }>('/api/bookmarks/folders/:id', async (request, reply) => {
      const { id } = request.params;
      const { name } = request.body;
      if (!isLocalCuration('bookmark_folders', id)) return reply.status(403).send(READONLY_CURATION);
      if (name !== undefined) {
        const folder = bookmarkStore.renameFolder(id, name);
        if (!folder) return reply.status(404).send({ error: 'Folder not found' });
        broadcast({ type: 'bookmarks:folder:updated', folder });
        return { folder };
      }
      return reply.status(400).send({ error: 'No valid fields to update' });
    });

    fastify.delete<{ Params: { id: string } }>('/api/bookmarks/folders/:id', async (request, reply) => {
      if (!isLocalCuration('bookmark_folders', request.params.id)) return reply.status(403).send(READONLY_CURATION);
      bookmarkStore.deleteFolder(request.params.id);
      // Bookmarks that were inside this folder are now unfiled (folder_id set to
      // NULL server-side via ON DELETE SET NULL). Clients reassign folderId
      // locally off this single event — see removeFolder in sessionStore.ts.
      broadcast({ type: 'bookmarks:folder:deleted', folderId: request.params.id });
      return { ok: true };
    });

    fastify.post<{ Body: { ids: string[] } }>('/api/bookmarks/folders/reorder', async (request) => {
      bookmarkStore.reorderFolders(request.body.ids);
      const folders = bookmarkStore.listFolders();
      for (const folder of folders) {
        broadcast({ type: 'bookmarks:folder:updated', folder });
      }
      return { ok: true };
    });

    // Bookmarks
    fastify.get('/api/bookmarks', async () => {
      return { bookmarks: bookmarkStore.listAllBookmarks() };
    });

    fastify.post<{ Body: { sessionId: string; name: string; folderId?: string | null } }>('/api/bookmarks', async (request) => {
      const { sessionId, name, folderId } = request.body;
      const bookmark = bookmarkStore.createBookmark(sessionId, name, folderId);
      broadcast({ type: 'bookmarks:created', bookmark });
      return { bookmark };
    });

    fastify.patch<{
      Params: { id: string };
      Body: { name?: string; folderId?: string | null; sortOrder?: number };
    }>('/api/bookmarks/:id', async (request, reply) => {
      const { id } = request.params;
      const { name, folderId, sortOrder } = request.body;
      if (!isLocalCuration('bookmarks', id)) return reply.status(403).send(READONLY_CURATION);
      let bookmark = null;
      if (name !== undefined) {
        bookmark = bookmarkStore.renameBookmark(id, name);
      }
      if (folderId !== undefined || sortOrder !== undefined) {
        bookmark = bookmarkStore.moveBookmark(id, folderId ?? null, sortOrder);
      }
      if (!bookmark) return reply.status(404).send({ error: 'Bookmark not found' });
      broadcast({ type: 'bookmarks:updated', bookmark });
      return { bookmark };
    });

    fastify.delete<{ Params: { id: string } }>('/api/bookmarks/:id', async (request, reply) => {
      if (!isLocalCuration('bookmarks', request.params.id)) return reply.status(403).send(READONLY_CURATION);
      bookmarkStore.deleteBookmark(request.params.id);
      broadcast({ type: 'bookmarks:deleted', bookmarkId: request.params.id });
      return { ok: true };
    });

    fastify.post<{ Body: { folderId: string | null; ids: string[] } }>('/api/bookmarks/reorder', async (request) => {
      bookmarkStore.reorderBookmarks(request.body.folderId, request.body.ids);
      const bookmarks = bookmarkStore.listAllBookmarks();
      for (const bookmark of bookmarks) {
        broadcast({ type: 'bookmarks:updated', bookmark });
      }
      return { ok: true };
    });

    // Recorded sessions. `?host=<hostId|local>` filters by origin host.
    fastify.get<{ Querystring: { host?: string } }>('/api/bookmarks/sessions', async (request) => {
      const sessions = bookmarkStore.listRecordedSessions();
      const host = request.query.host;
      if (!host) return { sessions };
      const wanted = host === 'local' ? getConfig().sync.hostId : host;
      return { sessions: sessions.filter((s) => (s.hostId ?? getConfig().sync.hostId) === wanted) };
    });

    fastify.get<{ Params: { sessionId: string }; Querystring: { limit?: string; lean?: string } }>('/api/bookmarks/sessions/:sessionId/events', async (request, reply) => {
      const { sessionId } = request.params;
      const session = bookmarkStore.getRecordedSession(sessionId);
      if (!session) return reply.status(404).send({ error: 'Session not found' });
      // `?limit=N` returns only the most recent N events (oldest-first), for the
      // Dashboard preview's bounded tail; omitted → the full session.
      const parsedLimit = parseInt(request.query.limit ?? '', 10);
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(10000, parsedLimit) : undefined;
      const events = limit
        ? bookmarkStore.getRecentEventsForSession(sessionId, limit)
        : bookmarkStore.getEventsForSession(sessionId);
      // `?lean=1` leaves out outputs and transcripts (`leanEvent`): the activity board reads a whole
      // session and needs only what happened (about half the bytes of a real session).
      return { events: request.query.lean === '1' ? events.map(leanEvent) : events };
    });

    fastify.get<{ Params: { sessionId: string } }>('/api/bookmarks/sessions/:sessionId/qa', async (request) => {
      return { qa: bookmarkStore.getQAForSession(request.params.sessionId) };
    });

    fastify.get<{ Params: { sessionId: string }; Querystring: { idleThresholdMinutes?: string } }>('/api/bookmarks/sessions/:sessionId/time-metrics', async (request, reply) => {
      const { sessionId } = request.params;
      const session = bookmarkStore.getRecordedSession(sessionId);
      if (!session) return reply.status(404).send({ error: 'Session not found' });
      const threshold = request.query.idleThresholdMinutes
        ? Math.max(1, Math.min(60, parseInt(request.query.idleThresholdMinutes, 10) || 5))
        : (config.idleThresholdMinutes ?? 5);
      const events = bookmarkStore.getEventsForSession(sessionId);
      return computeTimeMetrics(events, threshold);
    });

    fastify.delete<{ Params: { sessionId: string } }>('/api/bookmarks/sessions/:sessionId', async (request, reply) => {
      const { sessionId } = request.params;
      const session = bookmarkStore.getRecordedSession(sessionId);
      if (!session) return reply.status(404).send({ error: 'Session not found' });
      // Deleting a non-origin session locally: write a suppression so the origin's
      // next push does not resurrect it (§3.9). The delete itself still journals,
      // so other mirrors follow it.
      if (session.hostId && session.hostId !== getConfig().sync.hostId) {
        syncJournal.suppress('session', sessionId);
      }
      bookmarkStore.deleteSession(sessionId);
      broadcast({ type: 'bookmarks:state', folders: bookmarkStore.listFolders(), bookmarks: bookmarkStore.listAllBookmarks() });
      return { ok: true };
    });

    // Search across recorded sessions
    fastify.post<{ Body: SearchRequest }>('/api/search', async (request, reply) => {
      const { query } = request.body;
      if (!query?.trim()) {
        return reply.status(400).send({ error: 'query is required' });
      }
      return searchEvents(db, request.body);
    });

    // Lightweight per-session match counts for the Sessions sidebar search — matches session
    // name, cwd, AND recorded event content (reuses the same LIKE-based search as /api/search).
    fastify.get<{ Querystring: { q?: string; host?: string } }>('/api/bookmarks/search', async (request) => {
      const q = (request.query.q ?? '').trim();
      if (!q) return { results: [] };

      const host = request.query.host;
      const hostIds = host ? [host === 'local' ? getConfig().sync.hostId : host] : undefined;

      const eventMatches = searchEvents(db, { query: q, fields: ['allText'], limit: 1, hostIds }).sessions;
      const matchCounts = new Map<string, number>(eventMatches.map((s) => [s.sessionId, s.matchCount]));

      const terms = parseSearchQuery(q);
      const localHost = getConfig().sync.hostId;
      for (const session of bookmarkStore.listRecordedSessions()) {
        if (hostIds && (session.hostId ?? localHost) !== hostIds[0]) continue;
        const nameMatch = matchesSearchTerms(session.sessionName ?? '', terms);
        const cwdMatch = matchesSearchTerms(session.cwd ?? '', terms);
        if (nameMatch || cwdMatch) {
          const bonus = (nameMatch ? 1 : 0) + (cwdMatch ? 1 : 0);
          matchCounts.set(session.sessionId, (matchCounts.get(session.sessionId) ?? 0) + bonus);
        }
      }

      const results = Array.from(matchCounts.entries()).map(([sessionId, matchCount]) => ({ sessionId, matchCount }));
      return { results };
    });

    // Import events from a saved JSON file (e.g. from /api/events export)
    fastify.post<{ Body: { events: unknown[] } }>('/api/bookmarks/sessions/import', async (request, reply) => {
      const { events } = request.body;
      if (!Array.isArray(events) || events.length === 0) {
        return reply.status(400).send({ error: 'events must be a non-empty array' });
      }

      // Validate and cast — accept anything that looks like a TimelineEvent
      const typed = events.filter(
        (e): e is import('./events/types.js').TimelineEvent =>
          typeof e === 'object' && e !== null &&
          typeof (e as Record<string, unknown>).id === 'string' &&
          typeof (e as Record<string, unknown>).sessionId === 'string' &&
          typeof (e as Record<string, unknown>).type === 'string' &&
          typeof (e as Record<string, unknown>).timestamp === 'number'
      );

      if (typed.length === 0) {
        return reply.status(400).send({ error: 'No valid events found in payload' });
      }

      // A file from anywhere: redact it like a live event (save-current, below, is already filtered).
      recorder.saveEventsFromMemory(recorder.filterImported(typed));

      // Group by sessionId to create one bookmark per session
      const bySession = new Map<string, { events: typeof typed; agentType: string }>();
      for (const ev of typed) {
        const existing = bySession.get(ev.sessionId);
        if (existing) {
          existing.events.push(ev);
        } else {
          bySession.set(ev.sessionId, { events: [ev], agentType: ev.agentType });
        }
      }

      const dateStr = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const createdBookmarks = [];
      let idx = 1;
      for (const [sessionId, { events: sessEvents, agentType }] of bySession) {
        // Skip if already bookmarked
        const allBookmarks = bookmarkStore.listAllBookmarks();
        if (allBookmarks.some((b) => b.sessionId === sessionId)) continue;

        const name = `${dateStr} import ${idx} (${agentType === 'opencode' ? 'OC' : 'CC'} · ${sessionId.slice(0, 6)})`;
        const bookmark = bookmarkStore.createBookmark(sessionId, name);
        broadcast({ type: 'bookmarks:created', bookmark });
        createdBookmarks.push(bookmark);

        // Update last_seen on the recorded session row
        const latest = Math.max(...sessEvents.map((e) => e.timestamp));
        db.prepare('UPDATE recorded_sessions SET last_seen = MAX(last_seen, ?) WHERE session_id = ?').run(latest, sessionId);
        idx++;
      }

      // Broadcast updated bookmark list so all open tabs refresh
      broadcast({
        type: 'bookmarks:state',
        folders: bookmarkStore.listFolders(),
        bookmarks: bookmarkStore.listAllBookmarks(),
      });

      return {
        ok: true,
        importedEventCount: typed.length,
        sessionCount: bySession.size,
        bookmarksCreated: createdBookmarks.length,
      };
    });

    // Snapshot in-memory events to SQLite (must be called before container rebuild)
    fastify.post<{ Body?: { sessionId?: string } }>('/api/bookmarks/sessions/save-current', async (request) => {
      const { sessionId } = request.body ?? {};
      const allEvents = eventStore.getAll();
      const toSave = sessionId ? allEvents.filter((e) => e.sessionId === sessionId) : allEvents;
      recorder.saveEventsFromMemory(toSave);
      // Patch cwd + agentType from the live sessions map
      const updateSession = db.prepare(
        'UPDATE recorded_sessions SET cwd = ?, agent_type = ?, last_seen = ? WHERE session_id = ?'
      );
      for (const s of eventStore.getSessions()) {
        if (!sessionId || s.sessionId === sessionId) {
          updateSession.run(filterCwd(s.cwd), s.agentType, s.lastSeen, s.sessionId);
        }
      }
      const savedSessionIds = [...new Set(toSave.map((e) => e.sessionId))];
      return { ok: true, eventCount: toSave.length, sessionIds: savedSessionIds };
    });

    // Highlight folders
    fastify.get('/api/highlights/folders', async () => {
      return { folders: highlightStore.listFolders() };
    });

    fastify.post<{ Body: { name: string } }>('/api/highlights/folders', async (request, reply) => {
      const name = (request.body.name ?? '').trim();
      if (!name) return reply.status(400).send({ error: 'name is required' });
      const folder = highlightStore.createFolder(name);
      broadcast({ type: 'highlights:folder:created', folder });
      return { folder };
    });

    fastify.patch<{ Params: { id: string }; Body: { name?: string } }>('/api/highlights/folders/:id', async (request, reply) => {
      const { id } = request.params;
      const name = (request.body.name ?? '').trim();
      if (!name) return reply.status(400).send({ error: 'name is required' });
      if (!isLocalCuration('highlight_folders', id)) return reply.status(403).send(READONLY_CURATION);
      const folder = highlightStore.renameFolder(id, name);
      if (!folder) return reply.status(404).send({ error: 'Folder not found' });
      broadcast({ type: 'highlights:folder:updated', folder });
      return { folder };
    });

    fastify.delete<{ Params: { id: string } }>('/api/highlights/folders/:id', async (request, reply) => {
      if (!isLocalCuration('highlight_folders', request.params.id)) return reply.status(403).send(READONLY_CURATION);
      highlightStore.deleteFolder(request.params.id);
      // Same as bookmarks: highlights that were inside this folder are now
      // unfiled via ON DELETE SET NULL. Clients already reassign folderId
      // locally off this event — see removeHighlightFolder in sessionStore.ts.
      broadcast({ type: 'highlights:folder:deleted', folderId: request.params.id });
      return { ok: true };
    });

    fastify.post<{ Body: { ids: string[] } }>('/api/highlights/folders/reorder', async (request) => {
      const { ids } = request.body;
      highlightStore.reorderFolders(ids);
      const idSet = new Set(ids);
      for (const folder of highlightStore.listFolders().filter((f) => idSet.has(f.id))) {
        broadcast({ type: 'highlights:folder:updated', folder });
      }
      return { ok: true };
    });

    // Highlights
    fastify.get('/api/highlights', async () => {
      return { highlights: highlightStore.listAllHighlights() };
    });

    fastify.post<{ Body: { sessionId: string; promptEventId: string; responseEventId: string; name: string; folderId?: string | null } }>('/api/highlights', async (request, reply) => {
      const { sessionId, promptEventId, responseEventId, folderId } = request.body;
      const name = (request.body.name ?? '').trim();
      if (!name) return reply.status(400).send({ error: 'name is required' });
      const highlight = highlightStore.createHighlight(sessionId, promptEventId, responseEventId, name, folderId);
      broadcast({ type: 'highlights:created', highlight });
      return { highlight };
    });

    fastify.patch<{
      Params: { id: string };
      Body: { name?: string; folderId?: string | null; sortOrder?: number };
    }>('/api/highlights/:id', async (request, reply) => {
      const { id } = request.params;
      const { folderId, sortOrder } = request.body;
      const name = request.body.name !== undefined ? request.body.name.trim() : undefined;
      if (name !== undefined && name === '') return reply.status(400).send({ error: 'name cannot be empty' });
      if (!isLocalCuration('highlights', id)) return reply.status(403).send(READONLY_CURATION);
      const highlight = highlightStore.updateHighlight(id, { name, folderId, sortOrder });
      if (!highlight) return reply.status(404).send({ error: 'Highlight not found' });
      broadcast({ type: 'highlights:updated', highlight });
      return { highlight };
    });

    fastify.delete<{ Params: { id: string } }>('/api/highlights/:id', async (request, reply) => {
      if (!isLocalCuration('highlights', request.params.id)) return reply.status(403).send(READONLY_CURATION);
      highlightStore.deleteHighlight(request.params.id);
      broadcast({ type: 'highlights:deleted', highlightId: request.params.id });
      return { ok: true };
    });

    fastify.post<{ Body: { folderId: string | null; ids: string[] } }>('/api/highlights/reorder', async (request) => {
      const { folderId, ids } = request.body;
      highlightStore.reorderHighlights(folderId, ids);
      for (const highlight of highlightStore.listHighlightsByFolder(folderId)) {
        broadcast({ type: 'highlights:updated', highlight });
      }
      return { ok: true };
    });

    fastify.get<{ Params: { id: string } }>('/api/highlights/:id/events', async (request, reply) => {
      const highlight = highlightStore.getHighlight(request.params.id);
      if (!highlight) return reply.status(404).send({ error: 'Highlight not found' });
      const promptEvent = eventStore.get(highlight.promptEventId) ?? bookmarkStore.getEventById(highlight.promptEventId);
      const responseEvent = eventStore.get(highlight.responseEventId) ?? bookmarkStore.getEventById(highlight.responseEventId);
      return { promptEvent, responseEvent };
    });

    // WebSocket — @fastify/websocket v10: handler receives (socket, request) directly
    fastify.register(async (wsInstance) => {
      wsInstance.get('/ws', { websocket: true }, (socket) => {
        const ws = socket as unknown as {
          readyState: number;
          send: (data: string) => void;
          on: (event: string, handler: (...args: unknown[]) => void) => void;
        };

        wsClients.add(ws);

        // Send initial state
        ws.send(JSON.stringify({
          type: 'connected',
          serverVersion: SERVER_VERSION,
          eventCount: eventStore.size,
        } satisfies ServerMessage));

        // Send current config
        ws.send(JSON.stringify({
          type: 'session:config',
          config: activeConfig,
        } satisfies ServerMessage));

        ws.send(JSON.stringify({ type: 'db:health', health: dbHealthDto(dbHealth.get()) } satisfies ServerMessage));

        // Send recent events (last 100)
        const recentEvents = eventStore.getPage(
          Math.max(0, eventStore.size - 100),
          100
        );
        for (const event of recentEvents) {
          ws.send(JSON.stringify({ type: 'event:new', event } satisfies ServerMessage));
        }

        // Replay each active remote session's ring after the local replay, so a
        // dashboard opened mid-remote-session shows its last few events too.
        for (const event of remoteRegistry.replayEvents()) {
          ws.send(JSON.stringify({ type: 'event:new', event } satisfies ServerMessage));
        }

        // Send pending approvals
        for (const approval of pendingManager.getPendingDTO()) {
          ws.send(JSON.stringify({ type: 'approval:pending', approval } satisfies ServerMessage));
        }

        // Send current sessions list with active flags
        ws.send(JSON.stringify({
          type: 'sessions:list',
          sessions: buildSessionsList(),
        } satisfies ServerMessage));

        // Send bookmarks state
        ws.send(JSON.stringify({
          type: 'bookmarks:state',
          folders: bookmarkStore.listFolders(),
          bookmarks: bookmarkStore.listAllBookmarks(),
        } satisfies ServerMessage));

        // Send highlights state
        const allHighlights = highlightStore.listAll();
        ws.send(JSON.stringify({
          type: 'highlights:state',
          folders: allHighlights.folders,
          highlights: allHighlights.highlights,
        } satisfies ServerMessage));

        // Send multi-host sync status and the hosts table on connect.
        if (syncPusher) {
          ws.send(JSON.stringify({ type: 'sync:status', status: syncPusher.status() } satisfies ServerMessage));
        }
        ws.send(JSON.stringify({ type: 'sync:hosts', hosts: hostsWithStats(db) } satisfies ServerMessage));

        // Send current drift state for active sessions
        for (const session of buildSessionsList()) {
          const driftState = driftMonitor.getState(session.sessionId);
          if (driftState) {
            ws.send(JSON.stringify({
              type: 'drift:update',
              sessionId: session.sessionId,
              state: driftState,
            } satisfies ServerMessage));
          }
        }

        // Send any in-flight token streams. Without this, opening the dashboard
        // mid-generation shows nothing until the next delta — and if the agent
        // has just gone quiet, nothing at all.
        for (const stream of liveStreams.getAll()) {
          ws.send(JSON.stringify({
            type: 'stream:update',
            sessionId: stream.sessionId,
            stream,
          } satisfies ServerMessage));
        }

        // Network views: the glove session list only. Flow data follows a
        // net:subscribe, so a dashboard that never opens the tabs never pays for it.
        netObs.attach(ws);

        ws.on('message', (data: unknown) => {
          try {
            const message = JSON.parse(String(data)) as ClientMessage;
            // Per-socket, so it cannot go through the socket-less handler below.
            if (message.type === 'net:subscribe') {
              netObs.subscribe(ws, typeof message.token === 'string' ? message.token : null, message.range);
              return;
            }
            if (message.type === 'net:rules:apply') {
              if (typeof message.token === 'string' && typeof message.opId === 'string' && message.op && typeof message.op.kind === 'string') {
                netObs.applyFromSocket(ws, message.token, message.op, message.opId);
              }
              return;
            }
            handleClientMessage(message);
          } catch {
            // Ignore malformed messages
          }
        });

        ws.on('close', () => {
          wsClients.delete(ws);
          netObs.detach(ws);
        });
      });
    });
  }

  function handleClientMessage(message: ClientMessage): void {
    switch (message.type) {
      case 'approval:decide': {
        pendingManager.resolveApproval(message.approvalId, message.decision);
        break;
      }
      case 'analysis:request': {
        const event = eventStore.get(message.eventId) ?? bookmarkStore.getEventById(message.eventId);
        if (!event) break;

        const ctx = buildSessionContext(event.sessionId, event.id, message.model);
        void (async () => {
          try {
            broadcast({ type: 'analysis:start', eventId: message.eventId });
            const result = await analysisEngine.analyze({
              ...eventSubject(event),
              cwd: process.cwd(),
              depth: message.depth,
              recentEvents: ctx.recentEvents,
              conversation: ctx.conversation,
              sessionSummary: ctx.sessionSummary,
              modelOverride: message.model,
            }, 'high');
            eventStore.attachAnalysis(message.eventId, result);
            broadcast({ type: 'analysis:result', eventId: message.eventId, result });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            broadcast({ type: 'analysis:error', eventId: message.eventId, error: errorMsg });
          }
        })();
        break;
      }
      case 'laymans:request': {
        const event = eventStore.get(message.eventId) ?? bookmarkStore.getEventById(message.eventId);
        if (!event) break;

        const ctx = buildSessionContext(event.sessionId, event.id, message.model);
        void (async () => {
          try {
            broadcast({ type: 'laymans:start', eventId: message.eventId });
            const result = await analysisEngine.laymans(
              {
                ...eventSubject(event),
                cwd: process.cwd(),
                depth: message.depth,
                recentEvents: ctx.recentEvents,
                conversation: ctx.conversation,
                sessionSummary: ctx.sessionSummary,
                modelOverride: message.model,
              },
              activeConfig.laymansPrompt,
              'high',
            );
            eventStore.attachLaymans(message.eventId, result);
            broadcast({ type: 'laymans:result', eventId: message.eventId, result });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            broadcast({ type: 'laymans:error', eventId: message.eventId, error: errorMsg });
          }
        })();
        break;
      }
      case 'both:request': {
        const event = eventStore.get(message.eventId) ?? bookmarkStore.getEventById(message.eventId);
        if (!event) break;

        const ctx = buildSessionContext(event.sessionId, event.id, message.model);
        const req = {
          ...eventSubject(event),
          cwd: process.cwd(),
          depth: message.depth,
          recentEvents: ctx.recentEvents,
          conversation: ctx.conversation,
          sessionSummary: ctx.sessionSummary,
          modelOverride: message.model,
        };

        // Run both in parallel — the engine's concurrency limit + pacer handle rate limiting
        void (async () => {
          try {
            broadcast({ type: 'laymans:start', eventId: message.eventId });
            const result = await analysisEngine.laymans(req, activeConfig.laymansPrompt, 'high');
            eventStore.attachLaymans(message.eventId, result);
            broadcast({ type: 'laymans:result', eventId: message.eventId, result });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            broadcast({ type: 'laymans:error', eventId: message.eventId, error: errorMsg });
          }
        })();

        void (async () => {
          try {
            broadcast({ type: 'analysis:start', eventId: message.eventId });
            const result = await analysisEngine.analyze(req, 'high');
            eventStore.attachAnalysis(message.eventId, result);
            broadcast({ type: 'analysis:result', eventId: message.eventId, result });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            broadcast({ type: 'analysis:error', eventId: message.eventId, error: errorMsg });
          }
        })();
        break;
      }
      case 'analysis:ask': {
        const event = eventStore.get(message.eventId);
        if (!event) break;

        const ctx = buildSessionContext(event.sessionId, event.id);
        void (async () => {
          try {
            const result = await analysisEngine.ask(message.question, {
              ...eventSubject(event),
              recentSessionEvents: ctx.recentEvents,
              conversation: ctx.conversation,
              sessionSummary: ctx.sessionSummary,
              previousAnalysis: event.analysis,
              cwd: process.cwd(),
            }, 'high');
            // Send answer back as analysis result with answer field
            broadcast({
              type: 'analysis:result',
              eventId: message.eventId,
              result: {
                ...(event.analysis ?? {
                  meaning: '',
                  goal: '',
                  safety: { level: 'safe' as const, summary: '' },
                  security: { level: 'safe' as const, summary: '' },
                  risk: { level: 'low' as const, summary: '' },
                  model: '',
                  latencyMs: 0,
                  tokens: { input: 0, output: 0 },
                }),
                // Embed the answer in meaning field for display
                meaning: result.text,
              },
            });
          } catch {
            // Ignore analysis ask errors
          }
        })();
        break;
      }
      case 'config:update': {
        const prevDriftEnabled = activeConfig.driftMonitoring.enabled;
        const prevBlockOnRed = activeConfig.driftMonitoring.blockOnRed;
        activeConfig = updateConfig(message.config);
        analysisEngine.configure(activeConfig.analysis);
        pendingManager.setHookTimeout(activeConfig.hookTimeout);
        saveConfig(activeConfig);
        // Start/stop the push loop when role, credentials or recording change.
        reconcileSync();
        broadcast({ type: 'session:config', config: activeConfig });
        knowledgeConfigChanged();
        // Release drift blocks if drift blocking was effectively disabled
        const wasDriftBlocking = prevDriftEnabled && prevBlockOnRed;
        const isDriftBlocking = activeConfig.driftMonitoring.enabled && activeConfig.driftMonitoring.blockOnRed;
        if (wasDriftBlocking && !isDriftBlocking) {
          pendingManager.releaseDriftBlocks();
        }
        break;
      }
      case 'setup:install': {
        const resolvedHookUrl = resolvedServerUrl();
        const installer = new HookInstaller({
          serverUrl: resolvedHookUrl,
          hookTimeout: activeConfig.hookTimeout,
        });
        const clientsToInstall = message.clients;
        if (clientsToInstall && clientsToInstall.length > 0) {
          for (const id of clientsToInstall) installer.installClient(id);
          activeConfig = updateConfig({
            declinedClients: (activeConfig.declinedClients ?? []).filter((c) => !clientsToInstall.includes(c)),
          });
          saveConfig(activeConfig);
          broadcast({ type: 'session:config', config: activeConfig });
        } else {
          installer.install();
          installer.installCommand();
          installer.installOptionalClientCommands();
          installer.installCodexHooks();
          installer.installClineHooks();
        }
        break;
      }
      case 'bookmarks:get': {
        broadcast({
          type: 'bookmarks:state',
          folders: bookmarkStore.listFolders(),
          bookmarks: bookmarkStore.listAllBookmarks(),
        });
        break;
      }
      case 'drift:reset': {
        driftMonitor.resetScores(message.sessionId);
        break;
      }
      case 'drift:dismiss': {
        driftMonitor.resetScores(message.sessionId);
        pendingManager.resolveApproval(message.approvalId, {
          decision: 'allow',
          reason: 'Dismissed as false positive — drift scores reset',
        });
        break;
      }
      case 'drift:dismiss-item': {
        driftMonitor.dismissItem(message.sessionId, message.category, message.value);
        break;
      }
    }
  }

  // Register hook handler routes
  registerHookHandler(fastify, pendingManager, eventStore, analysisEngine, getConfig, gate, driftMonitor, liveStreams,
    (err) => dbHealth.report(err, 'A hook'));
  registerClineHookHandler(fastify, pendingManager, eventStore, analysisEngine, getConfig, gate);
  registerOpenWebUIHookHandler(fastify, eventStore, gate, db);

  let resolvedPort = config.port;

  return {
    async start(firstPort = config.port) {
      process.on('uncaughtException', onUncaught);
      await registerPlugins();
      registerRoutes();
      vibeWatcher.start();
      piWatcher.start();
      claudeCodeWatcher.start();
      netObs.start();
      reconcileSync();
      backups.start();
      syncMaintenanceTimer = setInterval(() => dbHealth.guard('Sync log maintenance', runSyncMaintenance), SYNC_MAINTENANCE_MS);

      // Central already holds these sessions under the ids they were recorded with: reading them from their
      // transcripts into a remote that started empty, or from a backup, would send events a second time.
      // After an Undo too: it brings back a database that lacks what was recorded in between.
      const holdImport = sentBefore() !== null;
      if (holdImport && (getConfig().recordingRecovery || getConfig().historyImport)) {
        console.log('[import] Reading transcripts at startup is off since this sync remote\'s database was replaced');
      }

      if (getConfig().recordingRecovery && getConfig().sessionRecording && !holdImport) {
        detached('The recording recovery scan', recoverSessionGaps(db, eventStore).then(({ events, sessions }) => {
          if (events > 0) console.log(`[recovery] Startup scan filled ${events} events across ${sessions} session${sessions === 1 ? '' : 's'}`);
        }));
      }

      if (getConfig().historyImport && !holdImport) {
        detached('The history import', importHistoricalSessions(db, eventStore, recorder, { gloveRoots: gloveSource.roots() }).then(({ discovered, totalEvents }) => {
          if (discovered > 0) console.log(`[import] Discovered ${discovered} historical sessions (${totalEvents} events)`);
        }));
      }

      // Try ports sequentially if default is taken
      for (let portAttempt = firstPort; portAttempt <= firstPort + 9; portAttempt++) {
        try {
          await fastify.listen({ port: portAttempt, host: config.host });
          resolvedPort = portAttempt;
          if (portAttempt !== firstPort) {
            console.log(`Port ${firstPort} in use, using port ${portAttempt}`);
          }
          break;
        } catch (err) {
          if (portAttempt === firstPort + 9) throw err;
          await fastify.close();
        }
      }
    },

    async stop() {
      stopping = true;
      const backupEnded = backups.stop();
      vibeWatcher.stop();
      piWatcher.stop();
      claudeCodeWatcher.stop();
      liveStreams.stop();
      syncPusher?.stop();
      syncPuller?.stop();
      if (syncMaintenanceTimer) clearInterval(syncMaintenanceTimer);
      try {
        // A waiting agent holds its request open for up to `hookTimeout`, and closing waits for it.
        pendingManager.close();
        await closeFastify();
      } finally {
        // The last requests are answered, so nothing starts these timers again. It saves the network history.
        dbHealth.guard('Network history', () => netObs.stop());
        if (syncStatusTimer) { clearTimeout(syncStatusTimer); syncStatusTimer = null; }
        if (syncHostsTimer) { clearTimeout(syncHostsTimer); syncHostsTimer = null; }
        if (remotePresenceTimer) { clearTimeout(remotePresenceTimer); remotePresenceTimer = null; }
        for (const t of hostStatsTimers.values()) clearTimeout(t);
        hostStatsTimers.clear();
        await backupEnded;
        db.close();
        process.off('uncaughtException', onUncaught);
      }
    },

    recordedCounts() {
      try {
        const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        return { sessions: count('recorded_sessions'), events: count('recorded_events') };
      } catch {
        return null;
      }
    },

    syncKept() {
      try {
        return readKept(db);
      } catch {
        return null;
      }
    },

    getPort() {
      return resolvedPort;
    },
  };
}
