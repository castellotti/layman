/**
 * The Knowledge tab's Activity list in words (pure): who made each Silica action, what it did, what
 * it was about and how it ended. The actor is the point of the view: **Layman** (the tab's own
 * questions, which never pass through a session) or the session whose agent called Silica, named as
 * the Sources rows name sessions (its name, then its harness).
 */
import type { ActivityQuestion, ActivityRow } from './knowledge-types.js';
import { count, harnessLabel, KNOWLEDGE_LEGEND, KNOWLEDGE_STATES, shortTime, verdictState } from './knowledge-format.js';

export interface ActivityLine {
  key: string;
  when: string;
  /** "Layman", or the session's name. */
  actor: string;
  /** The session's harness ("pi"); empty for Layman. */
  harness: string;
  layman: boolean;
  /** "question", "lookup", "check-store"… */
  action: string;
  /** How it was called, for the action's tip. */
  via: string;
  /** What it was about: the question, a lookup's query, a verify's keys, a submit's target. */
  what: string;
  result: string;
  tone: 'ok' | 'warn' | 'muted';
}

const VIA_WORDS: Record<'mcp' | 'tool' | 'shell', string> = {
  mcp: 'a Silica MCP tool',
  tool: 'the harness’s Silica tool',
  shell: 'the silica command on a shell tool (read from the command line)',
};

/** The legend's words in its order, each once. */
const STATE_WORDS = [...new Set(KNOWLEDGE_STATES.map((k) => KNOWLEDGE_LEGEND[k].word.toLowerCase()))];

/** "8 records · 7 verified · 1 updated": a question's facts by their state, in the legend's order. */
export function factCounts(facts: ActivityQuestion['facts']): string {
  const by = new Map<string, number>();
  for (const f of facts) {
    const word = KNOWLEDGE_LEGEND[verdictState(f)].word.toLowerCase();
    by.set(word, (by.get(word) ?? 0) + 1);
  }
  return [count(facts.length, 'record'), ...STATE_WORDS.filter((w) => by.has(w)).map((w) => count(by.get(w)!, w, w))].join(' · ');
}

/** An error's first sentence: the rest (how to start Silica…) is the question's own page. */
const firstSentence = (text: string): string => /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim();

export function activityLine(row: ActivityRow, name: (sessionId: string) => string, zone?: string): ActivityLine {
  const when = shortTime(row.at, zone);
  if (row.kind === 'question') {
    const result = row.status === 'running' ? 'running'
      : row.status === 'failed' ? `failed${row.error ? `: ${firstSentence(row.error)}` : ''}`
        : row.facts.length === 0 ? 'nothing found' : factCounts(row.facts);
    return {
      key: `q:${row.id}`, when, actor: 'Layman', harness: '', layman: true, action: 'question', via: 'the Knowledge tab',
      what: row.question, result, tone: row.status === 'failed' ? 'warn' : row.status === 'running' ? 'muted' : 'ok',
    };
  }
  return {
    key: `e:${row.id}`, when, actor: name(row.sessionId), harness: harnessLabel(row.harness), layman: false,
    action: row.action, via: VIA_WORDS[row.via], what: row.subject,
    result: row.result === 'open' ? 'no result recorded' : row.result,
    tone: row.result === 'ok' ? 'ok' : row.result === 'open' ? 'muted' : 'warn',
  };
}
