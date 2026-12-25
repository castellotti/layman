/**
 * The knowledge store's state as Settings → Extensions → Silica shows it. The types mirror
 * `packages/server/src/knowledge/generator.ts` and `routes.ts` (CLAUDE.md "Type duplication").
 */
import { formatBytes } from './net-format.js';
import type { KnowledgeFact, KnowledgeQuery, KnowledgeStepKind } from './knowledge-types.js';

export type StoreOp = 'generate' | 'update';

export interface StoreProgress {
  op: StoreOp;
  done: number;
  total: number;
}

export interface StoreResult {
  sessions: number;
  written: number;
  removed: number;
  unchanged: number;
}

/** Mirrors `StoreStatus`, with `dir` as the host names it (`~/…`). */
export interface StoreStatus {
  dir: string;
  exists: boolean;
  foreign: boolean;
  sessions: number;
  turns: number;
  files: number;
  bytes: number;
  generatedAt: number | null;
  updatedAt: number | null;
  behind: number;
  /** Written by an older Layman (the server's `RENDER_FORMAT`): every session is behind until Update. */
  outdated: boolean;
  /** Notes in the store. */
  notes: number;
  /** Notes the store does not match yet: the next question or Update writes them. */
  notesBehind: number;
  running: StoreProgress | null;
}

/** Mirrors `SilicaProbe` (`silica-client.ts`), with the URL tried and the start command. */
export interface SilicaState {
  url: string;
  reachable: boolean;
  /** New enough for scoped search. */
  within: boolean;
  /** Serves a store named `layman`, and can read it. */
  layman: boolean;
  error: string | null;
  start: string;
  /**
   * Silica in its container beside Layman (the compose overlay), or null; whether a saved URL or
   * token is used instead of its. Mirrors `SilicaContainer` (`silica-client.ts`).
   */
  container: { url: string; urlOverridden: boolean; tokenOverridden: boolean } | null;
}

/** `GET /api/knowledge/status`. */
export interface KnowledgeStatus {
  store: StoreStatus;
  /** The Silica service: where requests go, what the probe found, and the command that starts it. */
  silica: SilicaState;
  model: { configured: boolean; name: string };
  /** Recorded sessions per harness (agent type). */
  harnesses: Record<string, number>;
  /** The deployment file Silica is started with, as the host names it. */
  deployment: string;
  /** The store and the deployment file as absolute host paths, for Silica inside a session. */
  inSession: { store: string; deployment: string };
}

/** Harness names as Settings → Connection → Harnesses shows them, plus Open WebUI (an extension). */
const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  'mistral-vibe': 'Mistral Vibe',
  cline: 'Cline',
  pi: 'pi',
  'open-webui': 'Open WebUI',
};

export function harnessLabel(agentType: string): string {
  return HARNESS_LABELS[agentType] ?? agentType;
}

/** The harnesses with recorded sessions, in the order Settings lists harnesses, then any other by name. */
export function recordedHarnesses(counts: Record<string, number>): Array<{ id: string; label: string; sessions: number }> {
  const known = Object.keys(HARNESS_LABELS);
  const rank = (id: string) => (known.includes(id) ? known.indexOf(id) : known.length);
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([id, sessions]) => ({ id, label: harnessLabel(id), sessions }));
}

/** "1 session", "1,259 sessions". */
export const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "12 Dec 14:02": short, and the same in every locale the tests run in. */
export function shortTime(ms: number, zone?: string): string {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: zone })
    .formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')} ${get('month')} ${get('hour')}:${get('minute')}`;
}

/** A session fact's field, by the fact id after `#` in its key (`render.ts`'s `SESSION_FIELDS`). */
const SESSION_FIELD_WORDS: Record<string, string> = {
  harness: 'Harness', project: 'Project', folder: 'Folder', started: 'Started', 'last-active': 'Last active', turns: 'Turns',
};

/** A prompt shorter than this ("y", "go on") says nothing alone, so the label adds the response's start. */
const SHORT_PROMPT = 16;

/**
 * A session fact's field and value in words ("Project", "ha-plant-control"), or null when its key
 * names no field Layman writes (then the row shows the value as text, since the label cannot).
 */
export function sessionField(fact: Pick<KnowledgeFact, 'kind' | 'key' | 'value'>, zone?: string): { word: string; shown: string } | null {
  if (fact.kind !== 'session') return null;
  const field = fact.key.slice(fact.key.lastIndexOf('#') + 1);
  const word = SESSION_FIELD_WORDS[field];
  if (!word) return null;
  const v = fact.value.trim();
  const at = field === 'started' || field === 'last-active' ? Date.parse(v) : NaN;
  // A session run from the home folder has no project (`projectOf` in `render.ts`).
  const shown = !v ? '(none)' : field === 'harness' ? harnessLabel(v) : Number.isFinite(at) ? shortTime(at, zone) : v;
  return { word, shown };
}

/** `turnText`'s placeholder (`render.ts`) for a turn with no answer: not a line worth naming it by. */
const NO_RESPONSE = '_No response recorded._';

/**
 * The first line of a one-line prompt's response that has words, without its Markdown marks: the
 * body is exactly `## Prompt\n\n<prompt>\n\n## Response\n\n<response>` (`turnText` in `render.ts`),
 * so the response is found there and nowhere else (a prompt or answer may hold its own "## Response").
 */
function replyLine(value: string, prompt: string): string | null {
  const head = `## Prompt\n\n${prompt}\n\n## Response\n\n`;
  const body = value.trimStart();
  if (!body.startsWith(head)) return null;
  let fenced = false;
  for (const raw of body.slice(head.length).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) { fenced = !fenced; continue; }
    if (fenced || !line || line === NO_RESPONSE) continue;
    const text = line.replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, '').replace(/\*\*|__|`/g, '').trim();
    if (text) return text;
  }
  return null;
}

/**
 * What a source is called in the list and in Copy. A turn is its prompt's first line, and when the
 * prompt is a short reply on one line, the response's first line of words after it ("y → Done. Both
 * live cards are updated…"). A session fact is its field and value ("Project: ha-plant-control"),
 * since its title, the session's name, is the same for all five and is already on the row's second line.
 */
export function factLabel(fact: Pick<KnowledgeFact, 'kind' | 'key' | 'title' | 'value'>, zone?: string): string {
  const title = fact.title.trim();
  const field = sessionField(fact, zone);
  if (field) return `${field.word}: ${field.shown}`;
  if (fact.kind === 'turn' && title.length < SHORT_PROMPT) {
    const reply = replyLine(fact.value, title);
    if (reply) return title ? `${title} → ${reply}` : reply;
  }
  return title || fact.key;
}

/**
 * The store's one state line: "906 sessions · 5,902 turns · 2 notes · 88 MB · generated 12 Dec 14:02 ·
 * 3 sessions behind", or what to do when there is none. Notes behind are named apart: the next
 * question writes them, so they are no reason on their own to run Update.
 */
export function storeLine(s: StoreStatus, zone?: string): string {
  if (s.foreign) return 'This folder holds something else. Choose an empty folder, or one that holds a Layman store.';
  if (!s.exists) return 'No store yet.';
  const when = s.updatedAt !== null && s.generatedAt !== null && s.updatedAt > s.generatedAt
    ? `updated ${shortTime(s.updatedAt, zone)}`
    : s.generatedAt !== null ? `generated ${shortTime(s.generatedAt, zone)}` : '';
  return [
    count(s.sessions, 'session'),
    count(s.turns, 'turn'),
    s.notes > 0 ? count(s.notes, 'note') : '',
    formatBytes(s.bytes),
    when,
    s.outdated ? 'written by an earlier Layman: Update rewrites it'
      : s.behind > 0 ? `${count(s.behind, 'session')} behind` : s.notesBehind > 0 ? '' : 'in step with the records',
    s.notesBehind > 0 ? `${count(s.notesBehind, 'note')} to write at the next question` : '',
  ].filter(Boolean).join(' · ');
}

/** "412 of 1,259 sessions" while an operation runs. */
export function progressLine(p: StoreProgress): string {
  const verb = p.op === 'generate' ? 'Generating' : 'Updating';
  return p.total > 0 ? `${verb}: ${p.done.toLocaleString('en-US')} of ${count(p.total, 'session')}` : `${verb}…`;
}

/** What an operation did, in words. */
export function resultLine(op: StoreOp | undefined, r: StoreResult): string {
  if (op === 'generate') return `Generated: ${count(r.sessions, 'session')}, ${count(r.written, 'file')}.`;
  return `Updated: ${count(r.written, 'file')} written, ${r.removed.toLocaleString('en-US')} removed, ${r.unchanged.toLocaleString('en-US')} unchanged.`;
}

/** What a probe of the Silica service found, in words, and whether it is fit for questions. */
export function silicaLine(s: SilicaState): { ok: boolean; text: string } {
  if (!s.reachable) return { ok: false, text: s.error ?? `Silica is not reachable at ${s.url}.` };
  if (!s.within || !s.layman) return { ok: false, text: `Silica answers at ${s.url}, but: ${s.error ?? 'it cannot serve questions.'}` };
  return { ok: true, text: `Silica answers at ${s.url}, is new enough for scoped search, and serves Layman's store.` };
}

// ─── A question's checks ─────────────────────────────────────────────────────

/** A fact's state as the tab shows it: one key per row of the legend. */
export type KnowledgeStateKey = 'verified' | 'updated' | 'unchanged' | 'terms' | 'unverified' | 'gap' | 'note' | 'noteExpired';

export interface KnowledgeLegendEntry {
  /** The chip's word, shown as text everywhere (colour is never the only signal). */
  word: string;
  /** A glyph of its own per state. */
  glyph: string;
  /** The theme token the chip is drawn in. */
  token: 'ok' | 'info' | 'warn' | 'accent' | 'text-faint';
  /** What the state means, in one sentence. */
  sentence: string;
}

/**
 * The one place a fact's state gets its word, glyph, colour and sentence (the Checks pane, the
 * sources' chips, the user doc's table). Silica's levels: `re-derived` and `unchanged` are
 * verified; `terms-present` found only the words; anything else is not verified.
 */
export const KNOWLEDGE_LEGEND: Record<KnowledgeStateKey, KnowledgeLegendEntry> = {
  verified: { word: 'Verified', glyph: '✓', token: 'ok', sentence: 'Matches Layman’s record now.' },
  updated: { word: 'Updated', glyph: '◆', token: 'info', sentence: 'The store was out of date; Silica answered from the record and the file was corrected.' },
  unchanged: { word: 'Unchanged', glyph: '=', token: 'ok', sentence: 'Not changed since it was last checked.' },
  terms: { word: 'Not verified', glyph: '≈', token: 'warn', sentence: 'The record changed; only its words were found.' },
  unverified: { word: 'Not verified', glyph: '!', token: 'warn', sentence: 'Silica could not check it against the record.' },
  gap: { word: 'Not in the store', glyph: '–', token: 'text-faint', sentence: 'The store does not cover it.' },
  note: { word: 'Your note', glyph: '✎', token: 'accent', sentence: 'Something you told Layman; not checked against a record.' },
  noteExpired: { word: 'Note expired', glyph: '⌛', token: 'warn', sentence: 'Something you told Layman, past its date: renew it in Settings to have it taken as your word again.' },
};

/** The legend's rows in the order the user doc's table lists them. */
export const KNOWLEDGE_STATES: readonly KnowledgeStateKey[] = ['verified', 'updated', 'unchanged', 'terms', 'unverified', 'gap', 'note', 'noteExpired'];

/** Silica's `problem` values (its `PROBLEMS`), in words. */
const PROBLEM_WORDS: Record<string, string> = {
  drifted: 'The record says something else now.',
  stale: 'It was not checked recently enough.',
  expired: 'Its check has expired.',
  'source-unreachable': 'Layman’s record of it could not be read.',
  'source-not-allowed': 'The store’s policy does not allow its source.',
  'no-source': 'It names no source.',
  'extract-failed': 'Its part of the record could not be found.',
  'not-covered': 'The store does not cover it.',
  deadline: 'The check ran out of time.',
};

/**
 * A fact's state: a key of the legend. A correction Layman wrote makes a re-derived fact Updated.
 * Silica's `attested` is a note (the person's word); a note whose attestation lapsed (`expired`) is
 * expired. Any other problem with a note (no source, a store problem) is said as Silica said it, since
 * renewing would not help.
 */
export function verdictState(fact: { kind?: KnowledgeFact['kind']; verdict: Pick<KnowledgeFact['verdict'], 'level' | 'problem'>; repaired: boolean }): KnowledgeStateKey {
  const { level, problem } = fact.verdict;
  if (level === 'attested') return 'note';
  if (fact.kind === 'note' && (problem === 'expired' || !problem)) return 'noteExpired';
  if (level === 're-derived') return fact.repaired ? 'updated' : 'verified';
  if (level === 'unchanged') return 'unchanged';
  if (level === 'terms-present') return 'terms';
  if (problem === 'not-covered') return 'gap';
  return 'unverified';
}

/** A date in words ("1 Dec 2027"), in the zone given or the browser's. */
export function dayOf(ms: number, zone?: string): string {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', ...(zone ? { timeZone: zone } : {}) });
}

/** What a fact's state means for this fact: the legend's sentence, Silica's problem, or the level Layman does not know. */
export function stateSentence(fact: Pick<KnowledgeFact, 'verdict' | 'repaired'> & Partial<Pick<KnowledgeFact, 'kind' | 'note'>>, zone?: string): string {
  const key = verdictState(fact);
  if (key === 'note' && fact.note) {
    return `Something you told Layman, valid until ${dayOf(fact.note.expiresAt, zone)}; not checked against a record.`;
  }
  if (key !== 'unverified') return KNOWLEDGE_LEGEND[key].sentence;
  const { level, problem } = fact.verdict;
  if (problem) return PROBLEM_WORDS[problem] ?? `Silica said: ${problem}.`;
  if (level !== 'unverified') return `Silica said “${level}”, which Layman does not count as verified.`;
  return KNOWLEDGE_LEGEND.unverified.sentence;
}

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface StepRow {
  kind: KnowledgeStepKind;
  label: string;
  state: StepState;
  /** The step's own words (the server's), or why it did not run. */
  detail: string;
  ms: number | null;
}

const STEP_LABEL: Record<KnowledgeStepKind, string> = {
  prepare: 'Prepare', plan: 'Plan', lookup: 'Lookup', repair: 'Repair', answer: 'Answer',
};
const STEP_ORDER: readonly KnowledgeStepKind[] = ['prepare', 'plan', 'lookup', 'repair', 'answer'];
/** What the lookup step says when the scope held no turn (`pipeline.ts`). */
const NOTHING_TO_SEARCH = 'No turns in this scope';

/**
 * The five steps of a question, each with its state, in order. A step that did not run says why:
 * a question still running has it to come; one that failed did not reach it; one that ended had no
 * model (no plan, no answer), nothing to search, or nothing to answer from.
 */
export function stepRows(q: Pick<KnowledgeQuery, 'status' | 'steps' | 'facts' | 'reanswerOf'>): StepRow[] {
  const lookup = q.steps.find((s) => s.kind === 'lookup');
  const empty = lookup?.detail === NOTHING_TO_SEARCH;
  const answered = q.steps.some((s) => s.kind === 'answer');
  const why = (kind: KnowledgeStepKind): string => {
    // A re-answer runs the answer step alone, on the earlier answer's checked facts.
    if (q.reanswerOf && kind !== 'answer') return 'reused from the earlier answer';
    if (q.status === 'failed') return 'not reached';
    if (kind === 'plan') return empty ? 'nothing to search' : !answered && q.facts.length > 0 ? 'no model set' : 'searched the question as asked';
    if (kind === 'answer') return q.facts.length === 0 ? 'nothing to answer from' : 'no model set';
    return 'not run';
  };
  return STEP_ORDER.map((kind) => {
    const s = q.steps.find((x) => x.kind === kind);
    if (s) {
      const state: StepState = s.ok === null ? (q.status === 'running' ? 'running' : 'failed') : s.ok ? 'done' : 'failed';
      return { kind, label: STEP_LABEL[kind], state, detail: s.detail, ms: s.ms };
    }
    if (q.status === 'running') return { kind, label: STEP_LABEL[kind], state: 'pending', detail: '', ms: null };
    return { kind, label: STEP_LABEL[kind], state: 'skipped', detail: why(kind), ms: null };
  });
}

/** "1.9 s", "420 ms". */
export function seconds(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** The sources in the order the pane lists them: cited ones by number, then the rest by number. */
export function orderedFacts<T extends Pick<KnowledgeFact, 'n' | 'cited'>>(facts: readonly T[]): { cited: T[]; rest: T[] } {
  const byN = [...facts].sort((a, b) => a.n - b.n);
  return { cited: byN.filter((f) => f.cited), rest: byN.filter((f) => !f.cited) };
}

/** When a question was asked, relative to now: "just now", "5 min ago", "3 h ago", "2 days ago", else the day. */
export function agoWords(at: number, now: number, zone?: string): string {
  const s = Math.max(0, (now - at) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86_400) { const d = Math.floor(s / 86_400); return `${d} ${d === 1 ? 'day' : 'days'} ago`; }
  return shortTime(at, zone).split(' ').slice(0, 2).join(' ');
}
