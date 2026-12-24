/**
 * An answer's citations: `[3]`, `[1, 4]`, `[2][5]` (the forms the server counts as cited,
 * `citedNumbers` in `knowledge/prompts.ts`), turned into links to the sources. Pure.
 *
 * A number with no such fact stays text, and nothing inside code (a fenced or indented block, or an
 * inline span) is a citation: `arr[1]` in an answer's code is an index.
 */
import type { KnowledgeFact } from './knowledge-types.js';
import { buildPath, buildUrl, type LaymanRoute } from './layman-url.js';
import { factLabel } from './knowledge-format.js';

export type CitePart = { text: string } | { cite: number };

const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;
// Not followed by `(`: `[1](…)` is a markdown link the model wrote, not a citation.
const GROUP = /\[(\d+(?:\s*,\s*\d+)*)\](?!\()/g;

type Segment = { text: string } | { group: number[] };

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const INDENTED = /^(?: {4}|\t)/;

/**
 * Text outside fences and inline spans, cut into prose and indented code blocks, alternating
 * (prose first). A line indented 4 spaces or a tab opens a code block after a blank line, unless the
 * text above is a list, whose continuation lines are indented too.
 */
function splitIndented(text: string): string[] {
  const out: string[] = [''];
  let code = false;
  let blank = true;
  let inList = false;
  for (const line of text.split(/(?<=\n)/)) {
    const empty = line.trim() === '';
    const indented = !empty && INDENTED.test(line);
    if (code && !empty && !indented) { code = false; out.push(''); }
    else if (!code && indented && blank && !inList) { code = true; out.push(''); }
    out[out.length - 1] += line;
    if (!empty && !indented) inList = LIST_ITEM.test(line);
    blank = empty;
  }
  return out;
}

/** The text as plain runs and citation groups (`[1, 4]`) naming at least one known fact. */
function segments(text: string, known: (n: number) => boolean): Segment[] {
  const out: Segment[] = [];
  const prose = (chunk: string) => {
    let at = 0;
    for (const m of chunk.matchAll(GROUP)) {
      const numbers = m[1].split(',').map((x) => Number(x.trim()));
      if (!numbers.some(known)) continue;
      out.push({ text: chunk.slice(at, m.index) }, { group: numbers });
      at = m.index! + m[0].length;
    }
    out.push({ text: chunk.slice(at) });
  };
  text.split(CODE).forEach((chunk, i) => {
    // split() with one capture group: odd chunks are fences and inline spans; within the rest, odd parts are indented code.
    if (i % 2 === 1) out.push({ text: chunk });
    else splitIndented(chunk).forEach((part, j) => (j % 2 === 1 ? out.push({ text: part }) : prose(part)));
  });
  return out;
}

/** The text split into plain parts and cited numbers, adjacent text merged. */
export function citationParts(text: string, known: (n: number) => boolean): CitePart[] {
  const out: CitePart[] = [];
  const push = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && 'text' in last) last.text += t;
    else out.push({ text: t });
  };
  for (const s of segments(text, known)) {
    if ('text' in s) { push(s.text); continue; }
    push('[');
    s.group.forEach((n, j) => {
      if (j > 0) push(', ');
      if (known(n)) out.push({ cite: n });
      else push(String(n));
    });
    push(']');
  }
  return out;
}

/** The fragment a citation link carries, read back by the markdown renderer's link component. */
export const CITE_HREF = '#cite-';

/**
 * The part of an exchange's id its citation links carry: a conversation shows several answers, each
 * with its own [1], so a link names its exchange as well as its number (`#cite-<exchange>-<n>`).
 */
export const citeExchange = (id: string): string => id.slice(0, 8).replace(/[^A-Za-z0-9]/g, '');

/**
 * The answer as markdown with each known citation's number a link to `#cite-<exchange>-<n>`. The
 * brackets around it are escaped text, so they cannot pair with the link.
 */
export function linkCitations(text: string, known: (n: number) => boolean, exchange: string): string {
  const href = `${CITE_HREF}${exchange}-`;
  return segments(text, known).map((s) => ('text' in s
    ? s.text
    : `\\[${s.group.map((n) => (known(n) ? `[${n}](${href}${n})` : String(n))).join(', ')}\\]`)).join('');
}

/** The cited number in a link's address for this exchange, or null for any other link (another exchange's too). */
export function citeOf(href: string | undefined, exchange: string): number | null {
  const prefix = `${CITE_HREF}${exchange}-`;
  if (!href?.startsWith(prefix)) return null;
  const tail = href.slice(prefix.length);
  return /^\d+$/.test(tail) && Number(tail) > 0 ? Number(tail) : null;
}

/** Where a fact's **Open turn** goes: its turn (an interim or tools fact too), else its session. */
export function factRoute(fact: Pick<KnowledgeFact, 'sessionId' | 'promptEventId'> & { note?: KnowledgeFact['note'] }): LaymanRoute | null {
  // A note's place is the conversation it was said in, when it was said in one.
  if (fact.note?.queryId) return { kind: 'knowledge', queryId: fact.note.queryId };
  if (!fact.sessionId) return null;
  if (fact.promptEventId) return { kind: 'turn', sessionId: fact.sessionId, promptEventId: fact.promptEventId };
  return { kind: 'session', sessionId: fact.sessionId };
}

export function factPath(fact: Pick<KnowledgeFact, 'sessionId' | 'promptEventId'> & { note?: KnowledgeFact['note'] }): string | null {
  const r = factRoute(fact);
  return r ? buildPath(r) : null;
}

/** Copy on an answer: the question, the answer, and the cited sources' titles and addresses. */
export function answerCopyText(
  q: { question: string; answer: string | null; facts: ReadonlyArray<Pick<KnowledgeFact, 'n' | 'kind' | 'key' | 'title' | 'value' | 'sessionName' | 'cited' | 'sessionId' | 'promptEventId'>> },
  instanceUrl: string,
): string {
  const cited = q.facts.filter((f) => f.cited).sort((a, b) => a.n - b.n);
  const sources = cited.map((f) => {
    const r = factRoute(f);
    // A session fact's label names a field; without its row's second line it needs the session's name.
    const of = f.kind === 'session' && f.sessionName ? ` (${f.sessionName})` : '';
    return `[${f.n}] ${factLabel(f)}${of}${r ? ` ${buildUrl(instanceUrl, r)}` : ''}`;
  });
  return [q.question, q.answer ?? '', sources.length ? sources.join('\n') : ''].filter(Boolean).join('\n\n') + '\n';
}
