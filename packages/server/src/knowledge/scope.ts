/**
 * A query's scope as Silica `within` prefixes (docs/extensions/silica.md → "Scope"). Pure: the
 * manifest says which sessions the store holds and when each turn was asked, so no session is
 * read. Prefixes are whole path segments in Silica (`turns/a` holds `turns/a/x`, never
 * `turns/ab`), so a session's folder can be named without its trailing `/` being significant.
 */
import type { Manifest, ManifestSession } from './store-files.js';

/**
 * What a question is asked about. Times are ms; `sessions: null` is all of them; `to: null` is now.
 * `to` is exclusive: the Calendar ends a day at the next midnight, which belongs to the next day.
 */
export interface KnowledgeScope {
  sessions: string[] | null;
  from: number | null;
  to: number | null;
  /** Also search the turns' interim messages. */
  interim: boolean;
  /** Also search the names of the tools the turns used. */
  tools: boolean;
  /**
   * Read each session in the scope in turn and answer in parts (`silica.thoroughSessions` at most).
   * Absent (a question kept before Thorough) is false.
   */
  thorough?: boolean;
}

/** Silica refuses a lookup whose `within` holds more (`MAX_WITHIN` in its `core/src/lookup.ts`). */
export const MAX_PREFIXES = 2000;

export const TOO_WIDE = 'Narrow the time range or choose fewer sessions.';

export interface ScopePrefixes {
  /** For the turn lookup: the turns, and the messages and tools when asked for. */
  turns: string[];
  /** For the session lookup: the sessions' concepts. */
  sessions: string[];
  /** Sessions in the store with a turn in scope. */
  sessionCount: number;
  /** Turns in scope. */
  turnCount: number;
  /** Chosen sessions the store does not hold. */
  missing: number;
  /** More than Silica takes in one lookup. */
  tooWide: boolean;
}

/** Whether a scope reaches every session at every time: then the bare folders are the prefixes. */
export const isWhole = (scope: KnowledgeScope): boolean => scope.sessions === null && scope.from === null && scope.to === null;

export const inRange = (at: number, scope: Pick<KnowledgeScope, 'from' | 'to'>): boolean =>
  (scope.from === null || at >= scope.from) && (scope.to === null || at < scope.to);

/** The kinds a scope searches, with whether a turn has one (a turn's messages and tools are files only when it has any). */
function kinds(scope: KnowledgeScope): Array<{ folder: string; has: (t: ManifestSession['turns'][number]) => boolean }> {
  return [
    { folder: 'turns', has: () => true },
    ...(scope.interim ? [{ folder: 'interim', has: (t: ManifestSession['turns'][number]) => t.interim }] : []),
    ...(scope.tools ? [{ folder: 'tools', has: (t: ManifestSession['turns'][number]) => t.tools }] : []),
  ];
}

export function withinFor(scope: KnowledgeScope, manifest: Manifest): ScopePrefixes {
  const result: ScopePrefixes = { turns: [], sessions: [], sessionCount: 0, turnCount: 0, missing: 0, tooWide: false };
  const asked = kinds(scope);
  if (isWhole(scope)) {
    for (const e of Object.values(manifest.sessions)) {
      if (e.turns.length === 0) continue;
      result.sessionCount++;
      result.turnCount += e.turns.length;
    }
    if (result.sessionCount > 0) {
      result.turns = asked.map((k) => `${k.folder}/`);
      result.sessions = ['sessions/'];
    }
    return result;
  }

  const ids = scope.sessions ?? Object.keys(manifest.sessions);
  for (const id of new Set(ids)) {
    const e = manifest.sessions[id];
    if (!e) {
      result.missing++;
      continue;
    }
    const inside = e.turns.filter((t) => inRange(t.at, scope));
    if (inside.length === 0) continue;
    result.sessionCount++;
    result.turnCount += inside.length;
    result.sessions.push(`sessions/${e.dir}`);
    const whole = inside.length === e.turns.length;
    for (const k of asked) {
      const turns = inside.filter(k.has);
      if (turns.length === 0) continue;
      if (whole) result.turns.push(`${k.folder}/${e.dir}/`);
      else for (const t of turns) result.turns.push(`${k.folder}/${e.dir}/${t.file}`);
    }
  }
  result.tooWide = result.turns.length > MAX_PREFIXES || result.sessions.length > MAX_PREFIXES;
  return result;
}

/**
 * The sessions a scope reaches that have a turn in it, newest first (by their latest turn in it): the
 * order a Thorough question reads them in. Their count is `withinFor`'s `sessionCount`.
 */
export function sessionsInScope(scope: KnowledgeScope, manifest: Manifest): string[] {
  const ids = scope.sessions ?? Object.keys(manifest.sessions);
  const found: Array<{ id: string; at: number }> = [];
  for (const id of new Set(ids)) {
    const turns = manifest.sessions[id]?.turns.filter((t) => inRange(t.at, scope)) ?? [];
    if (turns.length > 0) found.push({ id, at: turns.reduce((m, t) => Math.max(m, t.at), 0) });
  }
  return found.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).map((f) => f.id);
}

/** Why a Thorough question is refused, or null: its scope reaches more sessions than the setting allows. */
export const thoroughRefusal = (sessions: number, cap: number): string | null =>
  sessions > cap ? `Thorough reads each session in turn: narrow the scope to ${cap} ${cap === 1 ? 'session' : 'sessions'} or fewer.` : null;
