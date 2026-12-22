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
import { sessionDisplayName } from './session-state.js';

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
 * sessions) when every recorded session is shown and ticked, else the ticked shown rows.
 */
export function applied(ticked: ReadonlySet<string>, shown: readonly RecordedSession[], total: number): string[] | null | 'none' {
  const ids = usedIds(ticked, shown);
  if (ids.length === 0) return 'none';
  if (ids.length === total) return null;
  return ids;
}

/** Ticked rows the filters hide: shown in the footer as not used. */
export function hiddenTicked(ticked: ReadonlySet<string>, shown: readonly RecordedSession[]): number {
  return ticked.size - usedIds(ticked, shown).length;
}

/** Select all: every row the filters show is ticked, as well as those already ticked. */
export function selectAll(ticked: ReadonlySet<string>, shown: readonly RecordedSession[]): Set<string> {
  const next = new Set(ticked);
  for (const s of shown) next.add(s.sessionId);
  return next;
}
