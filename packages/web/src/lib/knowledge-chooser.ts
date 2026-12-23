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
import { folderOf } from './knowledge-folder.js';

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
  /** A folder (`folderOf`'s form): its sessions and those under it; null or empty for all. */
  folder: string | null;
}

/** A folder as typed or chosen, in `folderOf`'s form, except that `~` stays `~` (every session under home). */
function folderPrefix(folder: string): string {
  const f = folder.trim();
  if (f === '~' || f === '~/' || f === '~\\') return '~';
  return folderOf(f) || (/^[\\/]+$/.test(f) ? '/' : '');
}

/**
 * Whether a session's folder is `prefix` or lies under it, on whole path segments: `~/infra` holds
 * `~/infra/alpha`, never `~/infrastructure`. Both in `folderOf`'s form (`prefix` may be typed with `\`
 * or a trailing `/`). An empty prefix holds every folder; an empty folder is under none but that.
 */
export function underFolder(folder: string, prefix: string): boolean {
  return holds(folderPrefix(prefix), folder);
}

/** `underFolder` for a prefix already in `folderPrefix`'s form. */
function holds(p: string, folder: string): boolean {
  if (p === '') return true;
  if (folder === '') return false;
  if (p === '/') return folder.startsWith('/');
  return folder === p || folder.startsWith(p + '/');
}

export interface FolderCount {
  /** In `folderOf`'s form. */
  folder: string;
  /** Sessions whose folder is it or lies under it. */
  sessions: number;
}

/**
 * Every folder the sessions ran in and each of its ancestors (`~` too, never a bare root or drive),
 * with how many sessions it holds, sorted by path: the In folder field's suggestions.
 */
export function folderTree(sessions: readonly Pick<RecordedSession, 'cwd'>[]): FolderCount[] {
  const counts = new Map<string, number>();
  for (const s of sessions) {
    let p = '';
    for (const [i, part] of folderOf(s.cwd).split('/').entries()) {
      p = i === 0 ? part : `${p}/${part}`;
      if (/^\/*$/.test(p) || /^[A-Za-z]:$/.test(p)) continue;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
  }
  return [...counts].map(([folder, n]) => ({ folder, sessions: n })).sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
}

/** The suggestions a typed text leaves: those holding it, case-blind (all for no text). */
export function folderMatches(folders: readonly FolderCount[], text: string): FolderCount[] {
  const q = text.trim().toLowerCase();
  return q ? folders.filter((f) => f.folder.toLowerCase().includes(q)) : [...folders];
}

/**
 * What Enter chooses from a typed text: the folder written exactly so (a trailing separator aside),
 * else the first suggestion holding it, else none. No text chooses none: Enter never picks a folder
 * the person did not type.
 */
export function folderForEnter(folders: readonly FolderCount[], text: string): string | null {
  const t = text.trim().replace(/(.)[\\/]+$/, '$1');
  if (!t) return null;
  return folders.find((f) => f.folder === t)?.folder ?? folderMatches(folders, t)[0]?.folder ?? null;
}

/** The filters that hide rows, in words, for the footer: "search", "search and folder", … */
export function filterWords(filters: ChooserFilters): string {
  const on = [filters.query.trim() ? 'search' : '', filters.harness ? 'harness' : '', filters.folder?.trim() ? 'folder' : ''].filter(Boolean);
  return on.length <= 1 ? (on[0] ?? 'filters') : `${on.slice(0, -1).join(', ')} and ${on[on.length - 1]}`;
}

/** The rows the filters show, in the list's order (every one, not only those drawn): all must match. */
export function shownSessions(sessions: readonly RecordedSession[], filters: ChooserFilters): RecordedSession[] {
  const q = filters.query.trim().toLowerCase();
  const folder = folderPrefix(filters.folder ?? '');
  return sessions.filter((s) => (filters.harness === null || s.agentType === filters.harness)
    && (!folder || holds(folder, folderOf(s.cwd)))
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
