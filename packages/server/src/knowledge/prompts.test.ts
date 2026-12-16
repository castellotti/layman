import { describe, expect, it } from 'vitest';
import { MAX_RECORDS_CHARS, MAX_RECORD_CHARS, answerMessage, citedNumbers, parsePlan, searchQueries, type RecordForModel } from './prompts.js';

describe('parsePlan', () => {
  it('reads the queries from plain JSON, a code fence, or words around the object', () => {
    expect(parsePlan('{"queries": ["water tomato", "tomato mulch"]}')).toEqual(['water tomato', 'tomato mulch']);
    expect(parsePlan('```json\n{"queries": ["a b"]}\n```')).toEqual(['a b']);
    expect(parsePlan('Sure! {"queries": [" a b ", "", 3]} Hope that helps.')).toEqual(['a b']);
  });

  it('is null when there is no list of queries', () => {
    for (const text of ['water tomatoes', '{"queries": "a"}', '{"queries": []}', '{broken', '']) expect(parsePlan(text)).toBeNull();
  });
});

describe('searchQueries', () => {
  it('puts the question first, drops repeats and empty ones, and keeps at most four', () => {
    expect(searchQueries('What about  tomatoes?', ['what about tomatoes?', 'tomato', 'b', 'c', 'd'])).toEqual(['What about tomatoes?', 'tomato', 'b', 'c']);
    expect(searchQueries('q', [])).toEqual(['q']);
  });
});

describe('answerMessage', () => {
  const record = (n: number, value: string, verified = true): RecordForModel =>
    ({ n, kind: 'turn', harness: 'pi', date: '2026-11-02', sessionName: 'Garden notes', verified, value });

  it('numbers each record and says where it is from, and which could not be checked', () => {
    const { text, sent } = answerMessage('Watering?', [record(1, 'Daily.'), record(2, 'Weekly.', false)]);
    expect(sent).toBe(2);
    expect(text).toBe('Question: Watering?\n\nRecords:\n\n[1] (turn, pi, 2026-11-02, session "Garden notes")\nDaily.\n\n[2] (turn, pi, 2026-11-02, session "Garden notes", NOT VERIFIED)\nWeekly.');
  });

  it('cuts a long record and says so', () => {
    const { text } = answerMessage('q', [record(1, 'x'.repeat(MAX_RECORD_CHARS + 10))]);
    expect(text).toContain('[… the rest of this record, 10 characters, was left out]');
    expect(text).not.toContain('x'.repeat(MAX_RECORD_CHARS + 1));
  });

  it(`stops at ${MAX_RECORDS_CHARS} characters in all and says how many were left out`, () => {
    const records = Array.from({ length: 12 }, (_, i) => record(i + 1, 'y'.repeat(MAX_RECORD_CHARS)));
    const { text, sent } = answerMessage('q', records);
    expect(sent).toBe(9);
    expect(text.length).toBeLessThanOrEqual(MAX_RECORDS_CHARS + 100);
    expect(text).toContain('[3 more records were left out for length.]');
  });
});

describe('citedNumbers', () => {
  it('reads [n], [n, m] and [n][m]', () => {
    expect([...citedNumbers('Deep [1]. Mulch [2, 4][5]. Not [x] or [].')].sort()).toEqual([1, 2, 4, 5]);
  });
});
