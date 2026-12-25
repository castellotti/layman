import { describe, expect, it } from 'vitest';
import { rangeWords, scopeKey, scopeOf, scopeWords, sessionsWords, thoroughRefusal, type KnowledgeSelection } from './knowledge-scope.js';

const sel = (over: Partial<KnowledgeSelection> = {}): KnowledgeSelection => ({
  knowledgeSessions: null, knowledgeRange: null, knowledgeInterim: false, knowledgeTools: false, knowledgeThorough: false, ...over,
});
const T = (iso: string) => Date.parse(iso);
const NOW = T('2026-12-16T12:00:00Z');
const names: Record<string, string> = { a: 'Garden notes', b: 'Recipes' };
const name = (id: string) => names[id] ?? id;

describe('scopeOf', () => {
  it("is the tab's own: all sessions by default, or those chosen in the tab", () => {
    expect(scopeOf(sel())).toEqual({ sessions: null, from: null, to: null, interim: false, tools: false, thorough: false });
    expect(scopeOf(sel({ knowledgeSessions: ['a'] })).sessions).toEqual(['a']);
    expect(scopeOf(sel({ knowledgeSessions: ['b', 'c'] })).sessions).toEqual(['b', 'c']);
  });
  it('reads an empty list as all sessions', () => {
    expect(scopeOf(sel({ knowledgeSessions: [] })).sessions).toBeNull();
  });
  it('carries the range and the switches', () => {
    expect(scopeOf(sel({ knowledgeRange: { from: 10, to: null }, knowledgeInterim: true, knowledgeTools: true, knowledgeThorough: true })))
      .toEqual({ sessions: null, from: 10, to: null, interim: true, tools: true, thorough: true });
  });
  it('keys different scopes apart', () => {
    expect(scopeKey(scopeOf(sel({ knowledgeSessions: ['a'] })))).not.toBe(scopeKey(scopeOf(sel())));
    expect(scopeKey(scopeOf(sel()))).not.toBe(scopeKey(scopeOf(sel({ knowledgeTools: true }))));
  });
});

describe('scope in words', () => {
  it('names the sessions', () => {
    expect(sessionsWords(null, name)).toBe('All sessions');
    expect(sessionsWords(['a'], name)).toBe('Garden notes');
    expect(sessionsWords(['a', 'b', 'c'], name)).toBe('3 sessions');
    expect(sessionsWords([], name)).toBe('No sessions');
  });
  it('says whole days as days, the end being the next midnight', () => {
    expect(rangeWords({ from: T('2026-11-02T00:00:00Z'), to: T('2026-11-09T00:00:00Z') }, 'UTC', NOW)).toBe('2 Nov to 8 Nov');
    expect(rangeWords({ from: T('2026-11-02T00:00:00Z'), to: T('2026-11-03T00:00:00Z') }, 'UTC', NOW)).toBe('2 Nov');
  });
  it('gives times otherwise, an open end as since, and the year when it is not this one', () => {
    expect(rangeWords({ from: T('2026-11-02T14:02:00Z'), to: T('2026-11-09T08:00:00Z') }, 'UTC', NOW)).toBe('2 Nov 14:02 to 9 Nov 08:00');
    expect(rangeWords({ from: T('2026-11-02T00:00:00Z'), to: null }, 'UTC', NOW)).toBe('since 2 Nov');
    expect(rangeWords({ from: T('2025-11-02T09:30:00Z'), to: null }, 'UTC', NOW)).toBe('since 2 Nov 2025 09:30');
    expect(rangeWords(null, 'UTC', NOW)).toBe('all time');
  });
  it('puts it together in one line', () => {
    expect(scopeWords({ sessions: null, from: null, to: null, interim: false, tools: false }, name, 'UTC', NOW)).toBe('All sessions · all time');
    expect(scopeWords({ sessions: ['a'], from: T('2026-11-02T00:00:00Z'), to: T('2026-11-09T00:00:00Z'), interim: true, tools: false }, name, 'UTC', NOW))
      .toBe('Garden notes · 2 Nov to 8 Nov · with messages');
    expect(scopeWords({ sessions: ['a', 'b'], from: null, to: null, interim: true, tools: true }, name, 'UTC', NOW))
      .toBe('2 sessions · all time · with messages and tool names');
  });
});

describe('Thorough', () => {
  it('is named in the scope line', () => {
    expect(scopeWords({ sessions: null, from: null, to: null, interim: false, tools: false, thorough: true }, name)).toBe('All sessions · all time · Thorough');
    expect(scopeWords({ sessions: null, from: null, to: null, interim: false, tools: false }, name)).toBe('All sessions · all time');
  });

  it('is refused past the setting in the server\'s words', () => {
    expect(thoroughRefusal(40, 40)).toBeNull();
    // The server's thoroughRefusal (knowledge/scope.ts) says the same.
    expect(thoroughRefusal(41, 40)).toBe('Thorough reads each session in turn: narrow the scope to 40 sessions or fewer.');
  });
});
