import { describe, expect, it } from 'vitest';
import { ActivityReader, scopesOverlap, type ActivityScope } from './activity.js';
import { QueryStore, type KnowledgeQuery } from './queries.js';
import { emptyOutcome, type KnowledgeFact } from './pipeline.js';
import { makeDb, seed } from './testing.js';

const ALL: ActivityScope = { sessions: null, from: null, to: null };

function setup() {
  const db = makeDb();
  seed(db, { id: 's-garden', name: 'Garden notes', turns: [['Water?', 'Weekly.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix it', 'Done.']] });
  const insert = db.prepare('INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, ?, ?, ?, ?, ?)');
  const event = (id: string, session: string, type: string, at: number, toolName: string, toolInput: unknown) =>
    insert.run(id, session, type, at, session === 's-code' ? 'claude-code' : 'pi', JSON.stringify({ toolName, toolInput }));
  const queries = new QueryStore(db);
  const ask = (id: string, askedAt: number, scope: Partial<KnowledgeQuery['scope']>, facts: Array<Partial<KnowledgeFact>> = []) =>
    queries.create({
      id, askedAt, question: `Question ${id}`, threadId: id, parentId: null, reanswerOf: null, modelChoice: '',  scope: { ...ALL, interim: false, tools: false, ...scope },
      ...emptyOutcome(), status: 'done', facts: facts as KnowledgeFact[],
    });
  return { reader: new ActivityReader(db), event, ask };
}

describe('scopesOverlap', () => {
  it('shares a session (all shares every one) and the time ranges meet, `to` exclusive', () => {
    expect(scopesOverlap(ALL, { sessions: ['a'], from: 5, to: 6 })).toBe(true);
    expect(scopesOverlap({ sessions: ['a'], from: null, to: null }, ALL)).toBe(true);
    expect(scopesOverlap({ sessions: ['a'], from: null, to: null }, { sessions: ['b'], from: null, to: null })).toBe(false);
    expect(scopesOverlap({ sessions: ['a', 'b'], from: null, to: null }, { sessions: ['b'], from: null, to: null })).toBe(true);
    expect(scopesOverlap({ sessions: null, from: 0, to: 10 }, { sessions: null, from: 10, to: 20 })).toBe(false);
    expect(scopesOverlap({ sessions: null, from: 0, to: 11 }, { sessions: null, from: 10, to: 20 })).toBe(true);
    expect(scopesOverlap({ sessions: null, from: 30, to: null }, { sessions: null, from: null, to: 20 })).toBe(false);
  });

  it('an empty choice overlaps nothing', () => {
    expect(scopesOverlap(ALL, { sessions: [], from: null, to: null })).toBe(false);
  });
});

describe('ActivityReader', () => {
  it('merges both kinds newest first, confirming each call with extensionOf', () => {
    const { reader, event, ask } = setup();
    event('e1', 's-garden', 'tool_call_completed', 1_000, 'silica_lookup', { query: 'water tomato' });
    event('e2', 's-code', 'tool_call_failed', 3_000, 'mcp__plugin_silica_silica__silica_submit', { target: 'turns/a/b#turn' });
    event('e3', 's-code', 'tool_call_pending', 4_000, 'Bash', { command: 'npx silica verify --all' });
    // Mentions silica but is not a call of it: SQLite lets these through, extensionOf drops them.
    event('n1', 's-code', 'tool_call_completed', 5_000, 'Bash', { command: 'cat ~/silica/README.md' });
    event('n2', 's-code', 'tool_call_completed', 5_500, 'Read', { file_path: '/x/silica.config.yaml' });
    event('n3', 's-code', 'agent_response', 5_600, 'silica_lookup', { query: 'not a call' });
    // Delegated: its own completed event is listed instead.
    event('n4', 's-code', 'tool_call_delegated', 5_700, 'silica_status', {});
    ask('q1', 2_000, {}, [
      { kind: 'note', verdict: { level: 'unverified', verified: false, problem: 'expired', detail: '', checkedAt: '', cached: false }, repaired: false },
      { verdict: { level: 're-derived', verified: true, detail: '', checkedAt: '', cached: false }, repaired: false },
      { verdict: { level: 'unverified', verified: false, problem: 'deadline', detail: '', checkedAt: '', cached: false }, repaired: false },
    ]);
    const rows = reader.read(ALL);
    expect(rows.map((r) => r.id)).toEqual(['e3', 'e2', 'q1', 'e1']);
    expect(rows[0]).toEqual({ kind: 'call', id: 'e3', at: 4_000, sessionId: 's-code', harness: 'claude-code', action: 'verify', via: 'shell', subject: 'all facts', result: 'open' });
    expect(rows[1]).toMatchObject({ action: 'submit', via: 'mcp', subject: 'turns/a/b#turn', result: 'failed' });
    expect(rows[2]).toEqual({
      kind: 'question', id: 'q1', at: 2_000, question: 'Question q1', status: 'done', error: null,
      // Each fact's kind is kept, so Activity counts a lapsed note as Checks does (Note expired).
      facts: [
        { kind: 'note', verdict: { level: 'unverified', problem: 'expired' }, repaired: false },
        { verdict: { level: 're-derived' }, repaired: false }, { verdict: { level: 'unverified', problem: 'deadline' }, repaired: false },
      ],
    });
    expect(rows[3]).toMatchObject({ action: 'lookup', via: 'tool', subject: 'water tomato', result: 'ok', harness: 'pi' });
  });

  it('lists a decided call as it ended, and a Windows command in any case', () => {
    const { reader, event } = setup();
    event('d1', 's-code', 'tool_call_denied', 1_000, 'mcp__plugin_silica_silica__silica_submit', { target: 't' });
    event('d2', 's-code', 'tool_call_approved', 2_000, 'silica_lookup', { query: 'q' });
    event('d3', 's-code', 'tool_call_completed', 3_000, 'PowerShell', { command: 'SILICA.EXE lookup x' });
    expect(reader.read(ALL).map((r) => [r.id, r.kind === 'call' ? r.result : ''])).toEqual([['d3', 'ok'], ['d2', 'open'], ['d1', 'denied']]);
  });

  it('narrows calls by session and time, and questions by overlap', () => {
    const { reader, event, ask } = setup();
    event('e1', 's-garden', 'tool_call_completed', 1_000, 'silica_lookup', { query: 'a' });
    event('e2', 's-code', 'tool_call_completed', 2_000, 'silica_lookup', { query: 'b' });
    ask('q-all', 3_000, {});
    ask('q-code', 3_100, { sessions: ['s-code'] });
    ask('q-may', 3_200, { from: 1_500, to: 2_500 });
    const ids = (scope: ActivityScope) => reader.read(scope).map((r) => r.id);
    expect(ids(ALL)).toEqual(['q-may', 'q-code', 'q-all', 'e2', 'e1']);
    expect(ids({ sessions: ['s-garden'], from: null, to: null })).toEqual(['q-may', 'q-all', 'e1']);
    expect(ids({ sessions: null, from: 0, to: 1_500 })).toEqual(['q-code', 'q-all', 'e1']);
    expect(ids({ sessions: null, from: 1_000, to: 2_000 })).toEqual(['q-may', 'q-code', 'q-all', 'e1']);
  });

  it('stops at the limit, after merging', () => {
    const { reader, event, ask } = setup();
    for (let i = 0; i < 5; i++) event(`e${i}`, 's-garden', 'tool_call_completed', 1_000 + i, 'silica_status', {});
    // Asked later, about records from 5,000 on: outside a range that ends at 2,000, whenever asked.
    for (let i = 0; i < 5; i++) ask(`q${i}`, 2_000 + i, { from: 5_000 });
    expect(reader.read(ALL, 3).map((r) => r.id)).toEqual(['q4', 'q3', 'q2']);
    expect(reader.read({ sessions: ['s-garden'], from: null, to: 2_000 }, 2).map((r) => r.id)).toEqual(['e4', 'e3']);
  });
});
