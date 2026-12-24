import { describe, expect, it } from 'vitest';
import {
  HISTORY_RULE, MAX_HISTORY, MAX_HISTORY_ANSWER, MAX_RECORDS_CHARS, MAX_RECORD_CHARS, answerMessage, citedNumbers, historyBlock, parsePlan,
  planMessage, searchQueries, ANSWER_SYSTEM, NOTE_RULE, parseNote, type Exchange, type RecordForModel,
} from './prompts.js';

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

describe('the conversation so far', () => {
  const exchange = (i: number, answer: string | null = `Answer ${i}.`): Exchange => ({ question: `Question ${i}?`, answer });

  it('is nothing for a first question: the plan is the question alone, the answer message unchanged', () => {
    expect(historyBlock([])).toBe('');
    expect(planMessage('Which machines run a web server?')).toBe('Which machines run a web server?');
    const records = [{ n: 1, kind: 'turn', harness: 'pi', date: '', sessionName: 'alpha', verified: true, value: 'nginx' }];
    expect(answerMessage('q', records, []).text).toBe(answerMessage('q', records).text);
    expect(answerMessage('q', records).text.startsWith('Question: q\n')).toBe(true);
  });

  it('keeps the last six exchanges, oldest first, and says when an answer was not given', () => {
    const history = Array.from({ length: 8 }, (_, i) => exchange(i + 1, i === 7 ? null : `Answer ${i + 1}.`));
    const block = historyBlock(history);
    expect(MAX_HISTORY).toBe(6);
    expect(block).not.toContain('Question 2?');
    expect(block.indexOf('Question 3?')).toBeLessThan(block.indexOf('Question 8?'));
    expect(block).toContain('Earlier question 1: Question 3?');
    expect(block).toContain('Earlier answer 6: (not answered)');
  });

  it(`cuts each earlier answer at ${MAX_HISTORY_ANSWER} characters and says so`, () => {
    const block = historyBlock([exchange(1, 'x'.repeat(MAX_HISTORY_ANSWER + 50))]);
    expect(block).toContain(`${'x'.repeat(MAX_HISTORY_ANSWER)} [… the rest of this answer was left out]`);
    expect(block).not.toContain('x'.repeat(MAX_HISTORY_ANSWER + 1));
  });

  it('asks the plan to search for the latest question, using the earlier ones only to resolve it', () => {
    const text = planMessage('And on beta?', [exchange(1)]);
    expect(text.indexOf('Earlier question 1: Question 1?')).toBeLessThan(text.indexOf('Latest question: And on beta?'));
    expect(text).toMatch(/search queries.*latest question/i);
    expect(text).toMatch(/only to resolve/);
  });

  it('puts the conversation and its rule before the records, which alone are cited', () => {
    const records = [{ n: 1, kind: 'turn', harness: 'pi', date: '', sessionName: 'alpha', verified: true, value: 'nginx' }];
    const { text } = answerMessage('Treat ~/infra as the machines. Which run nginx?', records, [exchange(1)]);
    const at = (part: string) => text.indexOf(part);
    expect(at('Earlier question 1')).toBeLessThan(at(HISTORY_RULE));
    expect(at(HISTORY_RULE)).toBeLessThan(at('Latest question: Treat ~/infra'));
    expect(at('Latest question')).toBeLessThan(at('Records:'));
    expect(HISTORY_RULE).toMatch(/never cite them/);
    expect(HISTORY_RULE).toMatch(/correction wins/);
  });
});

describe('notes in the prompts', () => {
  it('gives the plan the notes found, on one line each, before the question', () => {
    expect(planMessage('Which machines are there?', [], ['The machines are\nthe sessions under ~/infra/.'])).toBe(
      'Notes the person gave earlier; use them to choose the search words (a note that says what a name means turns into searches for what it names):\n' +
      '- The machines are the sessions under ~/infra/.\n\nQuestion: Which machines are there?',
    );
    expect(planMessage('Which machines are there?')).toBe('Which machines are there?');
  });

  it('marks a note as the person\'s word in the answer\'s records, never as verified or not', () => {
    const { text } = answerMessage('Which machines?', [
      { n: 1, kind: 'note', harness: '', date: '', sessionName: '', verified: false, note: true, value: 'The machines are the sessions under ~/infra/.' },
    ]);
    expect(text).toContain("[1] (NOTE (the person's own word, not checked against a record))\n");
    expect(text).not.toContain('NOT VERIFIED');
    expect(ANSWER_SYSTEM).toContain(NOTE_RULE);
  });

  it('takes a proposed note off the answer, leniently', () => {
    expect(parseNote('Alpha runs the build [1].')).toEqual({ answer: 'Alpha runs the build [1].', note: null });
    expect(parseNote('Alpha runs it [1].\n\n<note>Beta was\nretired in March.</note>')).toEqual({ answer: 'Alpha runs it [1].', note: 'Beta was retired in March.' });
    // Any case, the last of several, an unclosed one at the end, an empty one.
    expect(parseNote('A.\n<NOTE>First.</NOTE>\nB.\n<note>Second.</note>')).toEqual({ answer: 'A.\n\nB.', note: 'Second.' });
    expect(parseNote('A.\n\n<note>Cut off here')).toEqual({ answer: 'A.', note: 'Cut off here' });
    expect(parseNote('A.\n<note>  </note>')).toEqual({ answer: 'A.', note: null });
    expect(parseNote(`A.<note>${'x'.repeat(1200)}</note>`).note).toHaveLength(1000);
  });
});
