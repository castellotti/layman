import { describe, expect, it } from 'vitest';
import {
  HISTORY_RULE, MAX_HISTORY, MAX_HISTORY_ANSWER, MAX_RECORDS_CHARS, MAX_RECORD_CHARS, answerMessage, citedNumbers, historyBlock, parsePlan,
  planMessage, searchQueries, ANSWER_SYSTEM, NOTE_RULE, parseNote, type Exchange, type RecordForModel,
  COMBINE_SYSTEM, PARTIAL_SYSTEM, batchRecords, combineGroups, combineMessage, isNothing,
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

describe('a Thorough answer in parts', () => {
  const rec = (n: number, group: string, size: number, extra: Partial<RecordForModel> = {}): RecordForModel =>
    ({ n, kind: 'turn', harness: 'pi', date: '2026-12-01', sessionName: group, verified: true, group, value: 'x'.repeat(size), ...extra });
  const note = (n: number): RecordForModel => ({ ...rec(n, `notes/${n}`, 200), note: true });

  it('keeps the records in one batch when they fit, and then the ordinary answer runs', () => {
    const records = [rec(1, 'a', 100), rec(2, 'b', 100)];
    expect(batchRecords('Q?', records)).toEqual([records]);
  });

  it('cuts the records into batches answerMessage sends whole: no record split, order and numbers kept, a session kept together', () => {
    const notes = [note(1), note(2)];
    const records = [
      ...notes,
      // Sessions of 3 records of 5,000 characters: 4 sessions fit 60,000 only in part.
      ...['a', 'b', 'c', 'd', 'e', 'f'].flatMap((g, i) => [0, 1, 2].map((k) => rec(3 + i * 3 + k, g, 5_000))),
    ];
    const batches = batchRecords('Which machines run what?', records);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) {
      // The notes in every batch, first; every batch sent whole.
      expect(b.slice(0, 2)).toEqual(notes);
      expect(answerMessage('Which machines run what?', b).sent).toBe(b.length);
      // No session split across batches here: each fits a batch alone.
      const groups = b.slice(2).map((r) => r.group);
      for (const g of new Set(groups)) expect(batches.filter((o) => o.some((r) => r.group === g))).toHaveLength(1);
    }
    // Every record once, in order, with its own number.
    expect(batches.flatMap((b) => b.slice(2))).toEqual(records.slice(2));
  });

  it('splits a session at a record only when it does not fit a batch alone', () => {
    const records = Array.from({ length: 14 }, (_, i) => rec(i + 1, 'big', 5_000));
    const batches = batchRecords('Q?', records);
    expect(batches).toHaveLength(2);
    expect(batches.flat()).toEqual(records);
    for (const b of batches) expect(answerMessage('Q?', b).sent).toBe(b.length);
  });

  it('groups the parts for combining: as many as fit, at least two, in order', () => {
    const part = (n: number) => 'p'.repeat(n);
    expect(combineGroups([part(10), part(10), part(10)])).toEqual([[part(10), part(10), part(10)]]);
    const big = [part(25_000), part(25_000), part(25_000), part(25_000), part(25_000)];
    expect(combineGroups(big).map((g) => g.length)).toEqual([2, 2, 1]);
    // Two parts larger than a batch are still paired, so a round always halves them.
    expect(combineGroups([part(40_000), part(40_000), part(40_000)]).map((g) => g.length)).toEqual([2, 1]);
    expect(combineGroups(big).flat()).toEqual(big);
  });

  it('reads a part that found nothing leniently', () => {
    for (const yes of ['NOTHING', 'Nothing.', ' nothing\n', '**NOTHING**', '`NOTHING`']) expect(isNothing(yes)).toBe(true);
    for (const no of ['Nothing relevant here except [1].', 'alpha runs nginx [3]', '']) expect(isNothing(no)).toBe(false);
  });

  it('tells a part to say only what its records say, and the combine to keep the citations', () => {
    expect(PARTIAL_SYSTEM).toContain('exactly NOTHING');
    expect(PARTIAL_SYSTEM).toContain('Say nothing about records you are not shown');
    expect(PARTIAL_SYSTEM).not.toContain('<note>');
    expect(COMBINE_SYSTEM).toContain('Keep every citation [n] exactly as the parts give it');
    expect(COMBINE_SYSTEM).toContain(NOTE_RULE);
  });

  it('gives the combine the question, the notes, the conversation and the parts, never the records', () => {
    const history: Exchange[] = [{ question: 'Which machines are there?', answer: 'alpha and beta [2].' }];
    const text = combineMessage('And what runs on each?', ['alpha runs nginx [3].', 'beta runs postgres [7].'], [note(1)], history);
    expect(text).toContain('Earlier question 1: Which machines are there?');
    expect(text).toContain(HISTORY_RULE);
    expect(text).toContain('Latest question: And what runs on each?');
    expect(text).toContain("[1] (NOTE (the person's own word, not checked against a record))");
    expect(text).toContain('Part 1:\nalpha runs nginx [3].');
    expect(text).toContain('Part 2:\nbeta runs postgres [7].');
    expect(combineMessage('Q?', [], [])).toContain('No part found anything');
  });
});
