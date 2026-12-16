/**
 * The Knowledge tab's scope: what the store's selection asks about, and the same in words. Pure.
 *
 * The session part follows the header's choice (`activeSessionId`: one session, or none for all)
 * unless several were chosen in the tab (`knowledgeSessions`). A glove awaited before its first
 * prompt has no Layman session yet: its scope is empty, never every session (CLAUDE.md, "One
 * session across the tabs").
 */
import type { NetRange } from './netobs-types.js';
import type { KnowledgeScope } from './knowledge-types.js';

export interface KnowledgeSelection {
  activeSessionId: string | null;
  awaitingGlove: string | null;
  knowledgeSessions: string[] | null;
  knowledgeRange: NetRange | null;
  knowledgeInterim: boolean;
  knowledgeTools: boolean;
}

export function scopeOf(sel: KnowledgeSelection): KnowledgeScope {
  const sessions = sel.knowledgeSessions && sel.knowledgeSessions.length > 0
    ? [...sel.knowledgeSessions]
    : sel.activeSessionId ? [sel.activeSessionId]
      : sel.awaitingGlove ? []
        : null;
  return {
    sessions,
    from: sel.knowledgeRange?.from ?? null,
    to: sel.knowledgeRange?.to ?? null,
    interim: sel.knowledgeInterim,
    tools: sel.knowledgeTools,
  };
}

/** Equal for equal scopes: what the scope's counts are fetched again on. */
export function scopeKey(scope: KnowledgeScope): string {
  return JSON.stringify([scope.sessions, scope.from, scope.to, scope.interim, scope.tools]);
}

/** A scope with no session in it: an awaited glove, or nothing chosen. */
export function isEmptyScope(scope: KnowledgeScope): boolean {
  return scope.sessions !== null && scope.sessions.length === 0;
}

/** The session part in words: "All sessions", the session's name, or "3 sessions". */
export function sessionsWords(sessions: string[] | null, name: (id: string) => string): string {
  if (sessions === null) return 'All sessions';
  if (sessions.length === 0) return 'No sessions';
  if (sessions.length === 1) return name(sessions[0]);
  return `${sessions.length.toLocaleString('en-US')} sessions`;
}

function parts(ms: number, zone?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: zone,
  }).formatToParts(ms)) out[p.type] = p.value;
  return out;
}

const isMidnight = (p: Record<string, string>) => (p.hour === '00' || p.hour === '24') && p.minute === '00' && p.second === '00';
const DAY_MS = 86_400_000;

/**
 * A time range in words: "2 Nov to 8 Nov" for whole days (the Calendar's, whose end is the next
 * midnight), "2 Nov" for one day, "2 Nov 14:02 to 9 Nov 08:00" otherwise, "since 2 Nov" until now.
 * The year is added when the range is not in `now`'s year.
 */
export function rangeWords(range: NetRange | null, zone?: string, now = Date.now()): string {
  if (range === null) return 'all time';
  const thisYear = parts(now, zone).year;
  const from = parts(range.from, zone);
  const day = (p: Record<string, string>) => `${p.day} ${p.month}${p.year === thisYear ? '' : ` ${p.year}`}`;
  const stamp = (p: Record<string, string>) => `${day(p)} ${p.hour}:${p.minute}`;
  if (range.to === null) return `since ${isMidnight(from) ? day(from) : stamp(from)}`;
  const to = parts(range.to, zone);
  if (isMidnight(from) && isMidnight(to)) {
    // The end is exclusive: a range to 9 Nov 00:00 is through 8 Nov. Half a day back is that day in any zone.
    const last = parts(range.to - DAY_MS / 2, zone);
    return day(last) === day(from) ? day(from) : `${day(from)} to ${day(last)}`;
  }
  return `${stamp(from)} to ${stamp(to)}`;
}

/** "Garden notes · 2 Nov to 8 Nov · with messages": a scope in one line. */
export function scopeWords(scope: KnowledgeScope, name: (id: string) => string, zone?: string, now = Date.now()): string {
  const range = scope.from === null ? null : { from: scope.from, to: scope.to };
  const also = [scope.interim ? 'messages' : '', scope.tools ? 'tool names' : ''].filter(Boolean);
  return [
    sessionsWords(scope.sessions, name),
    rangeWords(range, zone, now),
    also.length ? `with ${also.join(' and ')}` : '',
  ].filter(Boolean).join(' · ');
}
