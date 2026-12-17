import { describe, expect, it } from 'vitest';
import { activityLine, factCounts } from './knowledge-activity.js';
import type { ActivityCall, ActivityQuestion } from './knowledge-types.js';

const name = (id: string) => (id === 's-garden' ? 'Garden notes' : id.slice(0, 8));
const at = Date.UTC(2026, 11, 12, 14, 2);
const fact = (level: string, repaired = false, problem?: string) => ({ verdict: { level, ...(problem ? { problem } : {}) }, repaired });

describe('factCounts', () => {
  it('counts by the legend’s words, in its order, Not verified once for both its states', () => {
    expect(factCounts([fact('re-derived'), fact('re-derived', true), fact('re-derived'), fact('terms-present'), fact('unverified', false, 'deadline')]))
      .toBe('5 records · 2 verified · 1 updated · 2 not verified');
    expect(factCounts([fact('unverified', false, 'not-covered')])).toBe('1 record · 1 not in the store');
  });
});

describe('activityLine', () => {
  const question: ActivityQuestion = { kind: 'question', id: 'q1', at, question: 'What did we decide about watering tomatoes?', status: 'done', error: null, facts: [fact('re-derived'), fact('re-derived', true)] };
  const call: ActivityCall = { kind: 'call', id: 'e1', at, sessionId: 's-garden', harness: 'pi', action: 'lookup', via: 'tool', subject: 'water tomato', result: 'ok' };

  it('names Layman as the actor of a question, with its counts', () => {
    expect(activityLine(question, name, 'UTC')).toEqual({
      key: 'q:q1', when: '12 Dec 14:02', actor: 'Layman', harness: '', layman: true, action: 'question', via: 'the Knowledge tab',
      what: 'What did we decide about watering tomatoes?', result: '2 records · 1 verified · 1 updated', tone: 'ok',
    });
  });

  it('says how a question ended when it found nothing, failed or runs', () => {
    expect(activityLine({ ...question, facts: [] }, name).result).toBe('nothing found');
    expect(activityLine({ ...question, status: 'failed', error: 'Silica is not reachable at http://127.0.0.1:8787/mcp. Start it with: silica mcp --http' }, name))
      .toMatchObject({ result: 'failed: Silica is not reachable at http://127.0.0.1:8787/mcp.', tone: 'warn' });
    expect(activityLine({ ...question, status: 'failed', error: 'no stop' }, name).result).toBe('failed: no stop');
    expect(activityLine({ ...question, status: 'running' }, name)).toMatchObject({ result: 'running', tone: 'muted' });
  });

  it('names the session and its harness as the actor of a call', () => {
    expect(activityLine(call, name, 'UTC')).toEqual({
      key: 'e:e1', when: '12 Dec 14:02', actor: 'Garden notes', harness: 'pi', layman: false, action: 'lookup',
      via: 'the harness’s Silica tool', what: 'water tomato', result: 'ok', tone: 'ok',
    });
    expect(activityLine({ ...call, harness: 'claude-code', via: 'mcp', result: 'failed' }, name)).toMatchObject({ harness: 'Claude Code', via: 'a Silica MCP tool', result: 'failed', tone: 'warn' });
    expect(activityLine({ ...call, result: 'denied' }, name)).toMatchObject({ result: 'denied', tone: 'warn' });
    expect(activityLine({ ...call, via: 'shell', result: 'open' }, name)).toMatchObject({ via: expect.stringContaining('read from the command line'), result: 'no result recorded', tone: 'muted' });
  });
});
