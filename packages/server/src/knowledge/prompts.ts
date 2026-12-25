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

/**
 * How the model proposes a note. A proposal is only shown to the person, who saves it with a click
 * (Remember); nothing is saved from the model's word.
 */
export const NOTE_RULE =
  "When the person's latest message states a definition, a correction or a fact about their records that " +
  'should hold for later questions (for example "treat the sessions under ~/infra/ as the machines on the ' +
  'network", or "beta was retired in March"), end the answer with one block <note>…</note> holding one or two ' +
  'sentences that restate it in general terms, as the person would say it. Otherwise add no such block. Never ' +
  'propose a note for something only the records say.';

export const ANSWER_SYSTEM =
  'Answer the question using only the numbered records below, which are excerpts of earlier conversations ' +
  'between a person and AI assistants. Cite the records you use as [n] after the sentence they support. ' +
  'Follow any format the question asks for (a list with one item per thing asked about, a table, steps). ' +
  'When the records answer only part of the question, answer that part in the requested format, then say ' +
  'what the records do not cover. Only when they hold nothing relevant, say so plainly and say what they do ' +
  'contain. Records marked NOT VERIFIED could not be checked against the original and must be reported as ' +
  'unverified if you use them. Records marked NOTE are what the person told you earlier: their own word, not ' +
  'checked against a record. Follow a NOTE that defines or corrects something, cite it like a record, and say ' +
  'that it is their note where the answer rests on it. Do not use knowledge from outside the records. Be concise.\n\n' +
  NOTE_RULE;

/**
 * A Thorough question's part: one batch of the records, answered alone. Other batches are answered
 * apart and combined (`COMBINE_SYSTEM`), so a part says nothing about what it is not shown, and one
 * with nothing relevant says `NOTHING` (`isNothing`) so the combine is not told "the records do not
 * cover…" by every part that happened not to hold the answer. It proposes no note: the combine does.
 */
export const PARTIAL_SYSTEM =
  'You are given one part of the records for a question; the other parts are answered separately and the ' +
  'answers combined afterwards. The records are numbered excerpts of earlier conversations between a person ' +
  'and AI assistants. State what these records say that bears on the question, citing each record you use as ' +
  '[n] after the sentence it supports, in the format the question asks for (a list with one item per thing ' +
  'asked about, a table, steps). Say nothing about records you are not shown or about what may be missing. ' +
  'If none of these records bears on the question, reply with exactly NOTHING. Records marked NOT VERIFIED ' +
  'could not be checked against the original and must be reported as unverified if you use them. Records ' +
  "marked NOTE are what the person told you earlier: their own word, not checked against a record; follow a " +
  'NOTE that defines or corrects something and cite it like a record. Do not use knowledge from outside the ' +
  'records. Be concise.';

/** A Thorough question's last call: the parts' answers, not the records, into one answer. */
export const COMBINE_SYSTEM =
  'You are given a question and partial answers to it, each written from a different part of the records ' +
  '(numbered excerpts of earlier conversations between a person and AI assistants, which you are not shown). ' +
  'Combine them into one answer in the format the question asks for (a list with one item per thing asked ' +
  'about, a table, steps). Keep every citation [n] exactly as the parts give it, after the sentence it ' +
  'supports: never renumber, drop or invent one. Merge what the parts say about the same thing, keep what ' +
  'each part says, and add nothing they do not say. When the parts answer only part of the question, answer ' +
  'that part, then say what they do not cover; only when no part found anything relevant, say so plainly. ' +
  'Keep "unverified" where a part says it. Records marked NOTE below are what the person told you earlier: ' +
  'follow a NOTE that defines or corrects something, cite it like a record, and say that it is their note ' +
  'where the answer rests on it. Be concise.\n\n' +
  NOTE_RULE;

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

/** Earlier exchanges carried into a follow-up, at most (the nearest), and each answer's length. */
export const MAX_HISTORY = 6;
export const MAX_HISTORY_ANSWER = 2_000;

/** An earlier exchange of the conversation, as the model is told it. */
export interface Exchange {
  question: string;
  /** Null when it was not answered. */
  answer: string | null;
}

/**
 * The conversation so far, oldest first: the last `MAX_HISTORY` exchanges, each answer cut at
 * `MAX_HISTORY_ANSWER` characters (saying so). Empty for a first question.
 */
export function historyBlock(history: Exchange[]): string {
  const recent = history.slice(-MAX_HISTORY);
  if (recent.length === 0) return '';
  const lines = ['Earlier in this conversation (oldest first):'];
  recent.forEach((e, i) => {
    const answer = e.answer === null || e.answer.trim() === ''
      ? '(not answered)'
      : e.answer.length > MAX_HISTORY_ANSWER
        ? `${e.answer.slice(0, MAX_HISTORY_ANSWER)} [… the rest of this answer was left out]`
        : e.answer;
    lines.push('', `Earlier question ${i + 1}: ${e.question}`, `Earlier answer ${i + 1}: ${answer}`);
  });
  return lines.join('\n');
}

/**
 * The plan step's user message: the question alone, or for a follow-up the conversation so far and
 * the latest question, with the instruction to search for the latest one only.
 */
export function planMessage(question: string, history: Exchange[] = [], notes: string[] = []): string {
  const block = historyBlock(history);
  const given = notes.length === 0 ? '' : [
    'Notes the person gave earlier; use them to choose the search words (a note that says what a name means ' +
      'turns into searches for what it names):',
    ...notes.map((n) => `- ${oneLine(n)}`),
  ].join('\n') + '\n\n';
  if (!block) return given ? `${given}Question: ${question}` : question;
  return `${given}${block}\n\nLatest question: ${question}\n\n` +
    'Turn the latest question into search queries. Use the earlier questions and answers only to resolve ' +
    'what the latest question refers to (a name, "it", "those"), never to search for them again.';
}

/** A note on one line, for a list in a prompt. */
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Most characters of a proposed note kept: a note holds 1,000 at most. */
export const MAX_PROPOSED_NOTE = 1_000;

/**
 * Takes the `<note>…</note>` block off an answer, read leniently (any case, the last block if the
 * model wrote several, an unclosed one at the very end): the answer without it, and the proposed
 * note's text (one line, at most `MAX_PROPOSED_NOTE` characters), or null when there is none.
 */
export function parseNote(text: string): { answer: string; note: string | null } {
  const blocks = [...text.matchAll(/<note>([\s\S]*?)(?:<\/note>|$)/gi)];
  if (blocks.length === 0) return { answer: text, note: null };
  const answer = text.replace(/<note>[\s\S]*?(?:<\/note>|$)/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  const note = oneLine(blocks[blocks.length - 1][1]).slice(0, MAX_PROPOSED_NOTE);
  return { answer, note: note === '' ? null : note };
}

/** Said to the answer step with the conversation so far: what the earlier answers are and are not. */
export const HISTORY_RULE =
  'The earlier answers above are not records: never cite them and do not take them as facts. The latest ' +
  'question may correct or redefine something said earlier; where it does, the correction wins.';

export interface RecordForModel {
  n: number;
  /** `turn`, `messages`, `tools` or `session field`. */
  kind: string;
  harness: string;
  /** A date, or empty. */
  date: string;
  sessionName: string;
  verified: boolean;
  /** A note: the person's own word, marked so instead of verified or not. */
  note?: boolean;
  /** What batches keep together (a Thorough question's session); absent is a group of its own. */
  group?: string;
  value: string;
}

/**
 * The answer step's user message: for a follow-up the conversation so far and `HISTORY_RULE`, then
 * the question, then each record with its number and where it is from. A record is cut at
 * `MAX_RECORD_CHARS` and the records at `MAX_RECORDS_CHARS` (the conversation is not counted: it
 * is cut by `historyBlock`); what was cut is said in the message, so the model does not take a part
 * for the whole.
 */
export function answerMessage(question: string, records: RecordForModel[], history: Exchange[] = []): { text: string; sent: number } {
  const head = headLines(question, history);
  const parts = ['', 'Records:'];
  let length = [head[head.length - 1], ...parts].join('\n').length;
  let sent = 0;
  for (const r of records) {
    const block = recordBlock(r);
    if (length + block.length > MAX_RECORDS_CHARS) break;
    parts.push(block);
    length += block.length + 1;
    sent++;
  }
  if (sent < records.length) parts.push(`\n[${records.length - sent} more records were left out for length.]`);
  return { text: [...head, ...parts].join('\n'), sent };
}

/** The lines before the records: the conversation so far and `HISTORY_RULE` for a follow-up, then the question. */
function headLines(question: string, history: Exchange[]): string[] {
  const block = historyBlock(history);
  return block ? [block, '', HISTORY_RULE, '', `Latest question: ${question}`] : [`Question: ${question}`];
}

/** One record as the model is shown it: its number, where it is from, and its text cut at `MAX_RECORD_CHARS`. */
export function recordBlock(r: RecordForModel): string {
  const value = r.value.length > MAX_RECORD_CHARS
    ? `${r.value.slice(0, MAX_RECORD_CHARS)}\n[… the rest of this record, ${r.value.length - MAX_RECORD_CHARS} characters, was left out]`
    : r.value;
  const where = r.note
    ? "NOTE (the person's own word, not checked against a record)"
    : [r.kind, r.harness, r.date, `session "${r.sessionName}"`].filter(Boolean).join(', ') + (r.verified ? '' : ', NOT VERIFIED');
  return `\n[${r.n}] (${where})\n${value}`;
}

/**
 * A Thorough question's records cut into batches that `answerMessage` sends whole: each batch is the
 * notes (in every batch, since they say what the question's words mean) and then whole groups (a
 * group is one session's records, `group`) in order, a group split at a record only when it alone
 * does not fit. No record is split, the order is kept, and the numbers are the records' own, so the
 * citations of every part are the question's. One batch means the ordinary answer step.
 */
export function batchRecords(question: string, records: RecordForModel[]): RecordForModel[][] {
  const notes = records.filter((r) => r.note);
  const others = records.filter((r) => !r.note);
  const size = (r: RecordForModel) => recordBlock(r).length + 1;
  // What answerMessage counts before the records: the question line and the "Records:" heading.
  const start = [`Latest question: ${question}`, '', 'Records:'].join('\n').length + notes.reduce((n, r) => n + size(r), 0);
  const groups: RecordForModel[][] = [];
  const groupOf = (r: RecordForModel) => r.group ?? `#${r.n}`;
  for (const r of others) {
    const last = groups[groups.length - 1];
    if (last && groupOf(last[0]) === groupOf(r)) last.push(r);
    else groups.push([r]);
  }
  const batches: RecordForModel[][] = [];
  let batch: RecordForModel[] = [];
  let length = start;
  const close = () => {
    if (batch.length > 0) batches.push([...notes, ...batch]);
    batch = [];
    length = start;
  };
  for (const group of groups) {
    const whole = group.reduce((n, r) => n + size(r), 0);
    if (length + whole > MAX_RECORDS_CHARS) close();
    for (const r of group) {
      const n = size(r);
      if (length + n > MAX_RECORDS_CHARS) close();
      batch.push(r);
      length += n;
    }
  }
  close();
  return batches.length > 0 ? batches : [notes];
}

/** Whether a part found nothing (`PARTIAL_SYSTEM`'s `NOTHING`, read leniently: any case, a full stop, a fence). */
export const isNothing = (reply: string): boolean => /^[`*\s]*nothing[.!\s`*]*$/i.test(reply);

/**
 * Parts' answers in groups, in order, each of at least two parts (but perhaps the last) and else as
 * many as fit `MAX_RECORDS_CHARS` together (the size a batch of records is held to). So every round
 * of combining at least halves the parts, and a group is over that size only when two parts are. One
 * group: they go to one combine.
 */
export function combineGroups(parts: string[]): string[][] {
  const groups: string[][] = [];
  let length = 0;
  for (const p of parts) {
    // The part and the `Part n:` line and blank lines combineMessage puts around it.
    const size = p.length + 12;
    const last = groups[groups.length - 1];
    if (last && (last.length < 2 || length + size <= MAX_RECORDS_CHARS)) {
      last.push(p);
      length += size;
    } else {
      groups.push([p]);
      length = size;
    }
  }
  return groups;
}

/**
 * A Thorough question's combine message: the conversation so far for a follow-up, the question, the
 * person's notes as numbered records, and the parts' answers (never the records themselves).
 */
export function combineMessage(question: string, parts: string[], notes: RecordForModel[], history: Exchange[] = []): string {
  const lines = [...headLines(question, history)];
  if (notes.length > 0) lines.push('', 'Notes:', ...notes.map(recordBlock));
  lines.push('', `Partial answers (${parts.length}), each from a different part of the records:`);
  if (parts.length === 0) lines.push('', '(No part found anything that bears on the question.)');
  parts.forEach((p, i) => lines.push('', `Part ${i + 1}:`, p.trim()));
  return lines.join('\n');
}

/** The record numbers an answer cites: `[3]`, `[1, 4]`, `[2][5]`. */
export function citedNumbers(answer: string): Set<number> {
  const cited = new Set<number>();
  for (const m of answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const n of m[1].split(',')) cited.add(Number(n.trim()));
  }
  return cited;
}
