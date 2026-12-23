/**
 * What the knowledge store is made from: Layman's recorded sessions and, per session, its
 * turns by the turn rule. Reads only; nothing here writes to SQLite or touches `EventStore`.
 */
import type { Database } from '../db/database.js';
import type { TimelineEvent } from '../events/types.js';
import { getEffectiveAgentContent } from '../events/agent-content.js';
import { safeLabel } from '../events/station.js';
import { extractTurns, TOOL_CALL_TYPES } from '../turns/extract.js';
import { folderOf, projectOf, renderSession, type StoreSession, type StoreTurn } from './render.js';
import type { ManifestSession } from './store-files.js';

/** A recorded session as the store's bookkeeping sees it, without reading its events. */
export interface SessionSummary {
  id: string;
  cwd: string;
  harness: string;
  name: string;
  started: number;
  /** `recorded_sessions.last_seen`. */
  lastSeen: number;
  /** Its recorded event count. With `lastSeen`, what decides whether the store is behind. */
  events: number;
  /** Its newest event's time, when it has any (`last_seen` is not always moved by an event). */
  lastEvent: number | null;
  /** True when this host recorded it; false for a session synced from another host. */
  local: boolean;
  /** The origin host's name; empty for this host. */
  host: string;
}

export interface StoreSettings {
  /** Harness → in the store. A harness not named is in. */
  harnesses: Record<string, boolean>;
  includeRemoteHosts: boolean;
}

interface SummaryRow {
  id: string;
  cwd: string;
  agent_type: string;
  session_name: string | null;
  started_at: number;
  last_seen: number;
  host_id: string | null;
  host_name: string | null;
  events: number;
  last_event: number | null;
}

/**
 * Every recorded session, with its event count (one grouped scan of the event index, about
 * 50 ms for 400,000 events), oldest first. A session is local when its origin is this host or
 * it has none (rows from before multi-host sync).
 */
export function listSessions(db: Database): SessionSummary[] {
  const localId = (db.prepare("SELECT value FROM sync_state WHERE key = 'hostId'").get() as { value: string | null } | undefined)?.value ?? null;
  const rows = db.prepare(`
    SELECT s.session_id AS id, s.cwd, s.agent_type, s.session_name, s.started_at, s.last_seen, s.host_id,
           h.name AS host_name, COALESCE(c.n, 0) AS events, c.last AS last_event
    FROM recorded_sessions s
    LEFT JOIN (SELECT session_id, COUNT(*) AS n, MAX(timestamp) AS last FROM recorded_events GROUP BY session_id) c
      ON c.session_id = s.session_id
    LEFT JOIN sync_hosts h ON h.host_id = s.host_id
    ORDER BY s.started_at, s.session_id
  `).all() as SummaryRow[];
  return rows.map((r) => {
    const local = r.host_id === null || r.host_id === localId;
    return {
      id: r.id,
      cwd: r.cwd,
      harness: r.agent_type,
      name: r.session_name ?? '',
      started: r.started_at,
      lastSeen: r.last_seen,
      events: r.events,
      lastEvent: r.last_event,
      local,
      host: local ? '' : (r.host_name ?? ''),
    };
  });
}

/** Whether the settings put a session in the store. */
export function inStore(s: SessionSummary, settings: StoreSettings): boolean {
  return settings.harnesses[s.harness] !== false && (s.local || settings.includeRemoteHosts);
}

/**
 * The turns of a session's events, by the turn rule (`turns/extract.ts`): task notifications
 * open no turn and duplicate prompts collapse, as everywhere else. Called with `extractTurns`
 * directly rather than through `TurnStore`, whose memo would keep every session's turns in
 * memory after a full Generate.
 */
export function storeTurns(events: TimelineEvent[]): StoreTurn[] {
  const byId = new Map(events.map((e) => [e.id, e] as const));
  return extractTurns(events).map((turn) => {
    const owned = turn.eventIds.map((id) => byId.get(id)).filter((e): e is TimelineEvent => e !== undefined);
    const interim = owned
      .filter((e) => e.type === 'agent_response' && e.id !== turn.responseEventId)
      .map((e) => getEffectiveAgentContent(e).response)
      .filter((text) => text.trim() !== '');
    const tools = owned
      .filter((e) => TOOL_CALL_TYPES.has(e.type))
      .map((e) => {
        const name = e.data.toolName ?? 'tool';
        return { name, label: safeLabel(name, e.data.toolInput) };
      });
    return {
      id: turn.promptEventId,
      n: turn.index + 1,
      at: turn.startedAt,
      prompt: turn.promptText,
      response: turn.responseText,
      interim,
      tools,
    };
  });
}

/** A session as the store holds it, from its summary and its events. */
export function storeSession(s: SessionSummary, events: TimelineEvent[]): StoreSession {
  return {
    id: s.id,
    name: s.name,
    harness: s.harness,
    project: projectOf(s.cwd),
    folder: folderOf(s.cwd),
    host: s.host,
    started: s.started,
    lastActive: Math.max(s.lastSeen, s.lastEvent ?? 0),
    turns: storeTurns(events),
  };
}

/** A session's files and its manifest entry, rendered from its summary and its events. */
export function renderStored(s: SessionSummary, events: TimelineEvent[], baseUrl: string): { files: Map<string, string>; entry: ManifestSession } {
  const { files, entry } = renderSession(storeSession(s, events), baseUrl);
  return { files, entry: { ...entry, lastSeen: s.lastSeen, events: s.events, name: s.name, host: s.host } };
}
