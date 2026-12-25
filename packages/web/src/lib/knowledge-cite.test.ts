import { describe, expect, it } from 'vitest';
import { answerCopyText, citationParts, citeExchange, citeOf, factPath, linkCitations } from './knowledge-cite.js';

const known = (...ns: number[]) => (n: number) => ns.includes(n);

describe('citationParts', () => {
  it('splits single, listed and adjacent citations', () => {
    expect(citationParts('Water deeply [1], mulch [2, 3].', known(1, 2, 3))).toEqual([
      { text: 'Water deeply [' }, { cite: 1 }, { text: '], mulch [' }, { cite: 2 }, { text: ', ' }, { cite: 3 }, { text: '].' },
    ]);
    expect(citationParts('a[2][5]', known(2, 5))).toEqual([{ text: 'a[' }, { cite: 2 }, { text: '][' }, { cite: 5 }, { text: ']' }]);
  });
  it('leaves a number with no fact as text', () => {
    expect(citationParts('see [9]', known(1))).toEqual([{ text: 'see [9]' }]);
    expect(citationParts('[1, 9]', known(1))).toEqual([{ text: '[' }, { cite: 1 }, { text: ', 9]' }]);
  });
  it('never reads code or a markdown link as a citation', () => {
    expect(citationParts('use `arr[1]` here', known(1))).toEqual([{ text: 'use `arr[1]` here' }]);
    expect(citationParts('```\nx = a[1]\n```\nthen [1]', known(1))).toEqual([{ text: '```\nx = a[1]\n```\nthen [' }, { cite: 1 }, { text: ']' }]);
    expect(citationParts('[1](https://example.org)', known(1))).toEqual([{ text: '[1](https://example.org)' }]);
  });
});

describe('linkCitations', () => {
  it('makes each known number a link, its brackets escaped text', () => {
    expect(linkCitations('x [1, 9] y', known(1), 'ab12cd34')).toBe('x \\[[1](#cite-ab12cd34-1), 9\\] y');
    expect(linkCitations('no cites', known(1), 'ab12cd34')).toBe('no cites');
  });
  it('reads the number back from the link', () => {
    expect(citeOf('#cite-ab12cd34-4', 'ab12cd34')).toBe(4);
    expect(citeOf('https://x', 'ab12cd34')).toBeNull();
    expect(citeOf('#cite-ab12cd34-x', 'ab12cd34')).toBeNull();
    expect(citeOf('#cite-ab12cd34-1.5', 'ab12cd34')).toBeNull();
    // Each answer of a conversation reads back its own links only.
    expect(citeOf('#cite-ab12cd34-4', 'ef56ab78')).toBeNull();
    expect(citeExchange('2c13b652-7d85-4128')).toBe('2c13b652');
    expect(citeExchange('a-b.c_d!e')).toBe('abcd');
  });
});

describe('a fact’s address and the Copy text', () => {
  it('opens the turn, or the session for a session fact', () => {
    expect(factPath({ sessionId: 's', promptEventId: 'p' })).toBe('/s/s/t/p');
    expect(factPath({ sessionId: 's', promptEventId: null })).toBe('/s/s');
    expect(factPath({ sessionId: null, promptEventId: null })).toBeNull();
    // A note opens the conversation it was said in; one written in Settings has no place.
    expect(factPath({ sessionId: null, promptEventId: null, note: { id: 'n', expiresAt: 0, queryId: 'q-1' } })).toBe('/k/q-1');
    expect(factPath({ sessionId: null, promptEventId: null, note: { id: 'n', expiresAt: 0, queryId: null } })).toBeNull();
  });
  it('copies the question, the answer and the cited sources with their addresses', () => {
    const facts = [
      { n: 2, kind: 'turn' as const, key: 'k', value: '', title: 'Mulch', cited: true, sessionId: 's', promptEventId: 'p2' },
      { n: 1, kind: 'turn' as const, key: 'k', value: '', title: 'Watering', cited: true, sessionId: 's', promptEventId: 'p1' },
      { n: 3, kind: 'turn' as const, key: 'k', value: '', title: 'Other', cited: false, sessionId: 's', promptEventId: 'p3' },
      { n: 4, kind: 'session' as const, key: 'sessions/s#turns', value: '39', title: 'Plants', cited: true, sessionId: 's', promptEventId: null },
    ].map((f) => ({ sessionName: 'Plants', ...f }));
    expect(answerCopyText({ question: 'Q?', answer: 'A [1][2][4].', facts }, 'http://h:8880/'))
      .toBe('Q?\n\nA [1][2][4].\n\n[1] Watering http://h:8880/s/s/t/p1\n[2] Mulch http://h:8880/s/s/t/p2\n[4] Turns: 39 (Plants) http://h:8880/s/s\n');
  });
});

describe('indented code', () => {
  it('a block indented 4 spaces after a blank line is code', () => {
    expect(citationParts('Run it:\n\n    x = arr[1]\n\nas in [1].', known(1))).toEqual([
      { text: 'Run it:\n\n    x = arr[1]\n\nas in [' }, { cite: 1 }, { text: '].' },
    ]);
  });
  it('a list item’s indented continuation is not', () => {
    expect(citationParts('- water deeply\n\n    twice a week [1]', known(1))).toEqual([
      { text: '- water deeply\n\n    twice a week [' }, { cite: 1 }, { text: ']' },
    ]);
  });
  it('an indented line right under prose is not code either', () => {
    expect(citationParts('mulch\n    with straw [1]', known(1))).toEqual([{ text: 'mulch\n    with straw [' }, { cite: 1 }, { text: ']' }]);
  });
});
