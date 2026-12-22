/**
 * What the Knowledge pipeline says to the model and how it reads the replies. Pure. The model
 * plans search queries and writes the answer; it never decides what a record says (Silica checks
 * that), and it is told to use only the numbered records.
 */

export const PLAN_SYSTEM =
  'You turn a question into search queries for a keyword search (BM25, no synonyms) over records of ' +
  'conversations with AI assistants. Reply with JSON only: {"queries": ["…"]}. One to three queries, ' +
  'each two to six plain words likely to occur in the records; include a synonym or the singular/plural ' +
  'form where it helps. No operators.';

export const ANSWER_SYSTEM =
  'Answer the question using only the numbered records below, which are excerpts of earlier conversations ' +
  'between a person and AI assistants. Cite the records you use as [n] after the sentence they support. ' +
  'Follow any format the question asks for (a list with one item per thing asked about, a table, steps). ' +
  'When the records answer only part of the question, answer that part in the requested format, then say ' +
  'what the records do not cover. Only when they hold nothing relevant, say so plainly and say what they do ' +
  'contain. Records marked NOT VERIFIED could not be checked against the original and must be reported as ' +
  'unverified if you use them. Do not use knowledge from outside the records. Be concise.';

/**
 * The plan reply's token limit. The reply is a line of JSON, but a reasoning model thinks first and
 * its thinking counts: at 200 a local thinking model ran out before writing any JSON. It stops by
 * itself once it has answered (about 270 tokens there), so a roomy limit costs nothing.
 */
export const PLAN_MAX_TOKENS = 1_000;

/** Most search queries per question, the question itself included. */
export const MAX_QUERIES = 4;
/** Most characters of one record sent to the model, and of all of them. */
export const MAX_RECORD_CHARS = 6_000;
export const MAX_RECORDS_CHARS = 60_000;

/**
 * The model's queries from its reply, read leniently: a code fence or words around the object
 * are fine. Null when no list of strings can be found.
 */
export function parsePlan(text: string): string[] | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { queries?: unknown };
    if (!Array.isArray(parsed.queries)) return null;
    const queries = parsed.queries.filter((q): q is string => typeof q === 'string' && q.trim() !== '').map((q) => q.trim());
    return queries.length ? queries : null;
  } catch {
    return null;
  }
}

/** The question first, then the model's queries, without repeats (by their words, ignoring case), at most `MAX_QUERIES`. */
export function searchQueries(question: string, planned: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of [question, ...planned]) {
    const words = q.trim().replace(/\s+/g, ' ');
    const norm = words.toLowerCase();
    if (!words || seen.has(norm)) continue;
    seen.add(norm);
    out.push(words);
    if (out.length === MAX_QUERIES) break;
  }
  return out;
}

export interface RecordForModel {
  n: number;
  /** `turn`, `messages`, `tools` or `session field`. */
  kind: string;
  harness: string;
  /** A date, or empty. */
  date: string;
  sessionName: string;
  verified: boolean;
  value: string;
}

/**
 * The answer step's user message: the question, then each record with its number and where it
 * is from. A record is cut at `MAX_RECORD_CHARS` and the whole at `MAX_RECORDS_CHARS`; what was
 * cut is said in the message, so the model does not take a part for the whole.
 */
export function answerMessage(question: string, records: RecordForModel[]): { text: string; sent: number } {
  const parts = [`Question: ${question}`, '', 'Records:'];
  let length = parts.join('\n').length;
  let sent = 0;
  for (const r of records) {
    const value = r.value.length > MAX_RECORD_CHARS
      ? `${r.value.slice(0, MAX_RECORD_CHARS)}\n[… the rest of this record, ${r.value.length - MAX_RECORD_CHARS} characters, was left out]`
      : r.value;
    const where = [r.kind, r.harness, r.date, `session "${r.sessionName}"`].filter(Boolean).join(', ');
    const block = `\n[${r.n}] (${where}${r.verified ? '' : ', NOT VERIFIED'})\n${value}`;
    if (length + block.length > MAX_RECORDS_CHARS) break;
    parts.push(block);
    length += block.length + 1;
    sent++;
  }
  if (sent < records.length) parts.push(`\n[${records.length - sent} more records were left out for length.]`);
  return { text: parts.join('\n'), sent };
}

/** The record numbers an answer cites: `[3]`, `[1, 4]`, `[2][5]`. */
export function citedNumbers(answer: string): Set<number> {
  const cited = new Set<number>();
  for (const m of answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const n of m[1].split(',')) cited.add(Number(n.trim()));
  }
  return cited;
}
