/**
 * The Knowledge tab's Sessions chooser, without the DOM: which rows the filters show, and what
 * "Use these" applies. Pure.
 *
 * Only rows that are ticked **and shown** are applied: a ticked row the search hides is not used (the
 * footer says how many), because applying what the person cannot see is how a scope ends up other than
 * what they believe it is. Ticking every recorded session applies "all sessions" (null), never the list
 * of ids, which would be large and is limited by Silica.
 */
import type { RecordedSession } from './types.js';
import type { SessionInfo } from './ws-protocol.js';
import { sessionDisplayName } from './session-state.js';

/**
 * The chooser's rows: the recorded sessions, after any chosen session they do not hold yet (a live session
 * recorded after the list was read, or not recorded at all), drawn from what the live list knows of it. A
 * chosen session must be a row, or it could be neither seen nor unticked, and Use these would drop it.
 */
export function chooserRows(
  recorded: readonly RecordedSession[], chosen: readonly string[] | null, live: readonly SessionInfo[],
): { rows: RecordedSession[]; unrecorded: Set<string> } {
  const known = new Set(recorded.map((s) => s.sessionId));
  const unrecorded = new Set((chosen ?? []).filter((id) => !known.has(id)));
  const extra = [...unrecorded].map((id): RecordedSession => {
    const l = live.find((s) => s.sessionId === id);
    return { sessionId: id, cwd: l?.cwd ?? '', agentType: l?.agentType ?? '', sessionName: l?.sessionName, startedAt: 0, lastSeen: l?.lastSeen ?? 0 };
  });
  return { rows: [...extra, ...recorded], unrecorded };
}

export interface ChooserFilters {
  /** The search, matched case-blind against the name, the folder and the id. */
  query: string;
  /** One harness (`agentType`), or null for all. */
  harness: string | null;
}

/** The rows the filters show, in the list's order (every one, not only those drawn). */
export function shownSessions(sessions: readonly RecordedSession[], filters: ChooserFilters): RecordedSession[] {
  const q = filters.query.trim().toLowerCase();
  return sessions.filter((s) => (filters.harness === null || s.agentType === filters.harness)
    && (!q || `${sessionDisplayName(s.sessionName, s.cwd, s.sessionId)} ${s.cwd} ${s.sessionId}`.toLowerCase().includes(q)));
}

/** The ticked rows the filters show: what "Use these" would use. */
export function usedIds(ticked: ReadonlySet<string>, shown: readonly RecordedSession[]): string[] {
  return shown.filter((s) => ticked.has(s.sessionId)).map((s) => s.sessionId);
}

/**
 * What "Use these" applies: 'none' when no shown row is ticked (the button is disabled), null (all
 * sessions) when every row of the chooser (`total`) is shown and ticked, else the ticked shown rows.
 */
export function applied(ticked: ReadonlySet<string>, shown: readonly RecordedSession[], total: number): string[] | null | 'none' {
  const ids = usedIds(ticked, shown);
  if (ids.length === 0) return 'none';
  if (ids.length === total) return null;
  return ids;
}

/** Ticked rows the filters hide (of `rows`, the chooser's whole list): shown in the footer as not used. */
export function hiddenTicked(ticked: ReadonlySet<string>, shown: readonly RecordedSession[], rows: readonly RecordedSession[]): number {
  const seen = new Set(shown.map((s) => s.sessionId));
  return rows.filter((s) => ticked.has(s.sessionId) && !seen.has(s.sessionId)).length;
}

/** Select all: every row the filters show is ticked, as well as those already ticked. */
export function selectAll(ticked: ReadonlySet<string>, shown: readonly RecordedSession[]): Set<string> {
  const next = new Set(ticked);
  for (const s of shown) next.add(s.sessionId);
  return next;
}
