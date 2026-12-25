/**
 * The Knowledge tab's scope: what the store's selection asks about, and the same in words. Pure.
 *
 * The tab owns its scope: `knowledgeSessions` (null: every session) and nothing else. The header's
 * session never enters it, because a question asked of the header's session while the Sessions button
 * said nothing about it was a question asked of one session by someone who believed they asked all.
 */
import type { NetRange } from './netobs-types.js';
import type { KnowledgeScope } from './knowledge-types.js';

export interface KnowledgeSelection {
  knowledgeSessions: string[] | null;
  knowledgeRange: NetRange | null;
  knowledgeInterim: boolean;
  knowledgeTools: boolean;
  knowledgeThorough: boolean;
}

export function scopeOf(sel: KnowledgeSelection): KnowledgeScope {
  return {
    // An empty list is never stored (`setKnowledgeSessions`); it is read as all here too.
    sessions: sel.knowledgeSessions && sel.knowledgeSessions.length > 0 ? [...sel.knowledgeSessions] : null,
    from: sel.knowledgeRange?.from ?? null,
    to: sel.knowledgeRange?.to ?? null,
    interim: sel.knowledgeInterim,
    tools: sel.knowledgeTools,
    thorough: sel.knowledgeThorough,
  };
}

/**
 * Why a Thorough question would be refused, or null: its scope reaches more sessions (with a turn in
 * it) than `silica.thoroughSessions`. The server's rule and words (`thoroughRefusal` in its
 * `knowledge/scope.ts`), so the ask box says before asking what the server would answer.
 */
export const thoroughRefusal = (sessions: number, cap: number): string | null =>
  sessions > cap ? `Thorough reads each session in turn: narrow the scope to ${cap} ${cap === 1 ? 'session' : 'sessions'} or fewer.` : null;

/** Equal for equal scopes: what the scope's counts are fetched again on. */
export function scopeKey(scope: KnowledgeScope): string {
  return JSON.stringify([scope.sessions, scope.from, scope.to, scope.interim, scope.tools]);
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
    scope.thorough ? 'Thorough' : '',
  ].filter(Boolean).join(' · ');
}
