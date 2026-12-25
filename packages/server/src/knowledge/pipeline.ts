/**
 * How a question is answered (docs/extensions/silica.md → "How a question is answered"):
 *
 *   prepare  bring the scope's snapshots up to date, add new turns          (Layman)
 *   plan     up to 3 more search queries from the question                   (the model; only with one)
 *   lookup   silica_lookup per search query, confined to the scope           (Silica: rank, check each fact)
 *            (one call per prefix group with all the searches, when the service takes `queries`)
 *   repair   write each corrected file Silica returned                       (Layman)
 *   answer   the answer, from the numbered facts only, citing [n]            (the model; only with one)
 *
 * Without a model the facts are the result. A failed plan or answer leaves the facts standing; a
 * failed prepare or lookup fails the query, with the reason in words.
 *
 * A follow-up (`AskOptions`) carries the conversation so far into plan and answer, and its parent's
 * cited facts into lookup (checked again with `silica_verify`, kept after the new ones). A re-answer
 * (`runReanswer`) runs the answer step alone on an earlier exchange's facts as they were checked: the
 * answers are comparable, and nothing is looked up or checked twice.
 *
 * A Thorough question (`scope.thorough`) reads each session in its scope in turn instead (at most
 * `silica.thoroughSessions`): a lookup per session for its best `THOROUGH_PER_SESSION` turn facts, and
 * its session fact when those found any. Its answer is written in parts, a batch of records each
 * (`batchRecords`), then combined from the parts' answers; one batch is the ordinary answer step.
 *
 * Every question also searches the person's notes (`notes/`, at most `NOTE_FACTS`), whatever its scope:
 * they are the person's standing word. The notes found go to the plan (to choose search words) and to
 * the answer, numbered first and marked as the person's word. The answer may end with a `<note>` block
 * proposing a new note (`parseNote`): it is kept as `proposedNote`, never saved here.
 */
import type { Completion } from '../analysis/engine.js';
import type { ApplyResult } from './apply.js';
import type { PrepareResult } from './prepare.js';
import {
  ANSWER_SYSTEM, COMBINE_SYSTEM, PARTIAL_SYSTEM, PLAN_MAX_TOKENS, PLAN_SYSTEM, answerMessage, batchRecords, citedNumbers, combineGroups, combineMessage, isNothing,
  parseNote, parsePlan, planMessage, searchQueries, type Exchange, type RecordForModel,
} from './prompts.js';
import { TOO_WIDE, sessionsInScope, thoroughRefusal, withinFor, type KnowledgeScope } from './scope.js';
import { MAX_OUTPUT } from './render.js';
import { MAX_QUERIES, SilicaError, TOO_OLD, takesQueries, takesWithin, type SilicaTool } from './silica-client.js';
import type { SilicaFact, SilicaLookup, SilicaVerifyKeys } from './silica-types.js';
import type { SessionSummary } from './source.js';
import type { Manifest } from './store-files.js';

/** Session facts a query keeps, at most: they are small fields and would otherwise crowd out the turns. */
export const SESSION_FACTS = 3;
/** An earlier answer's cited facts a follow-up carries, at most. */
export const MAX_CARRIED = 4;
/** Notes a question is given, at most: searched apart from the scope, and not counted in `silica.facts`. */
export const NOTE_FACTS = 3;
/** Where the notes are in the store. */
export const NOTES_WITHIN = ['notes/'];
/** A Thorough question's turn facts per session. */
export const THOROUGH_PER_SESSION = 3;
/** A Thorough question's facts in all, at most (the notes and a follow-up's carried facts included). */
export const MAX_THOROUGH_FACTS = 200;

export type FactKind = 'turn' | 'interim' | 'tools' | 'session' | 'note' | 'unknown';

/** What Layman's own record says of a note a fact is from (its database is the source of truth). */
export interface FactNote {
  id: string;
  /** When it stops being the person's word. */
  expiresAt: number;
  /** The exchange it was said in, else null. */
  queryId: string | null;
}
export type StepKind = 'prepare' | 'plan' | 'lookup' | 'repair' | 'answer';

/** Silica's verdict on a fact, as kept (mirrored in the web's knowledge-types.ts). */
export interface KnowledgeVerdict {
  level: string;
  verified: boolean;
  problem?: string;
  detail: string;
  checkedAt: string;
  cached: boolean;
  sourceRev?: string;
}

export interface KnowledgeFact {
  /** Its number in the answer's citations, from 1. */
  n: number;
  key: string;
  kind: FactKind;
  sessionId: string | null;
  promptEventId: string | null;
  sessionName: string;
  harness: string;
  at: number | null;
  title: string;
  value: string;
  verdict: KnowledgeVerdict;
  /** Silica found the store out of date and Layman wrote its correction. */
  repaired: boolean;
  cited: boolean;
  /** A note's record, for a fact from `notes/`; absent otherwise (or for a note deleted since). */
  note?: FactNote;
}

export interface KnowledgeStep {
  kind: StepKind;
  startedAt: number;
  /** Null while it runs. */
  ms: number | null;
  /** Null while it runs. */
  ok: boolean | null;
  detail: string;
}

/** What a query found and said: everything of the kept record but its id, time, question and scope. */
export interface QueryOutcome {
  status: 'running' | 'done' | 'failed';
  answer: string | null;
  model: string | null;
  tokens: { input: number; output: number } | null;
  latencyMs: number | null;
  steps: KnowledgeStep[];
  facts: KnowledgeFact[];
  queries: string[];
  coverage: string | null;
  /** Sessions in scope still behind after prepare (past its limit). */
  left: number;
  /** Chosen sessions the store does not hold. */
  missing: number;
  error: string | null;
  /** A note the answer proposed (`<note>…</note>`), for the person to Remember or Dismiss; else null. */
  proposedNote: string | null;
  /** What the person did with `proposedNote`; absent while it is open. */
  noteState?: 'saved' | 'dismissed';
  /** `silica_lookup` calls made (the notes' included): kept in the trace, not shown. */
  lookupCalls: number;
}

export interface PipelineDeps {
  store: {
    prepare: (scope: KnowledgeScope) => Promise<PrepareResult>;
    repair: (facts: SilicaFact[]) => Promise<ApplyResult>;
  };
  silica: {
    lookup: (args: { query: string; limit: number; within?: string[] }) => Promise<SilicaLookup>;
    /** Several searches in one call; used only when `tools()` says the service takes `queries`. */
    lookupMany: (args: { queries: string[]; limit: number; within?: string[] }) => Promise<SilicaLookup>;
    tools: () => Promise<SilicaTool[]>;
    verify: (keys: string[]) => Promise<SilicaVerifyKeys>;
  };
  /** The model that plans and answers, or null when none is configured. `model` overrides Settings'. */
  model: () => { complete: (system: string, user: string, options: { maxTokens: number; temperature?: number; model?: string }) => Promise<Completion> } | null;
  settings: () => { facts: number; maxAnswerTokens: number; expandQueries: boolean; thoroughSessions: number };
  /** The command that starts the service, for the reason when it cannot be reached. */
  startCommand: () => string;
  /** A note's record by its concept (`notes/<file>`), or null: the end date and conversation a fact shows. */
  noteOf?: (concept: string) => FactNote | null;
  now?: () => number;
}

/**
 * The parent's facts a follow-up carries: those its answer cited, but never a note (the follow-up
 * looks the notes up again, and one counted here took a turn's place in `MAX_CARRIED`).
 */
export const carriable = (facts: readonly KnowledgeFact[]): KnowledgeFact[] =>
  facts.filter((f) => f.cited && f.kind !== 'note').slice(0, MAX_CARRIED);

/** What a question is asked with besides its scope. */
export interface AskOptions {
  /** The conversation so far, oldest first (a follow-up's); empty for a first question. */
  history?: Exchange[];
  /** The parent's cited facts: checked again and kept after the new ones, at most `MAX_CARRIED`. */
  carried?: KnowledgeFact[];
  /** The model asked for; empty or absent is Settings' model. */
  model?: string;
  /** Answer in parts when the facts do not fit one prompt (a Thorough question, or a re-answer of one). */
  thorough?: boolean;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function emptyOutcome(): QueryOutcome {
  return {
    status: 'running', answer: null, model: null, tokens: null, latencyMs: null, steps: [], facts: [], queries: [],
    coverage: null, left: 0, missing: 0, error: null, proposedNote: null, lookupCalls: 0,
  };
}

/** Failed steps say why in words; Silica's own failures also say how to start it. */
function reason(err: unknown, deps: PipelineDeps): string {
  if (err instanceof SilicaError && (err.kind === 'unreachable' || err.kind === 'timeout')) {
    return `${err.message} Start it with: ${deps.startCommand()}`;
  }
  return (err as Error).message || String(err);
}

/** Merges lookups' facts: first occurrence of a key wins, taken round-robin over the lists, at most `limit`. */
export function mergeFacts(lists: SilicaFact[][], limit: number): SilicaFact[] {
  const seen = new Set<string>();
  const out: SilicaFact[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest && out.length < limit; i++) {
    for (const list of lists) {
      const fact = list[i];
      if (!fact || typeof fact.key !== 'string' || seen.has(fact.key)) continue;
      seen.add(fact.key);
      out.push(fact);
      if (out.length === limit) break;
    }
  }
  return out;
}

/** Where a fact is from in Layman's terms, through the manifest. A key it does not know is kept, without a link. */
export function locate(
  key: string,
  manifest: Manifest,
  byDir: Map<string, string>,
  summaries: Map<string, SessionSummary>,
): Pick<KnowledgeFact, 'kind' | 'sessionId' | 'promptEventId' | 'at' | 'harness' | 'sessionName'> {
  const unknown = { kind: 'unknown' as const, sessionId: null, promptEventId: null, at: null, harness: '', sessionName: '' };
  const parts = key.split('#')[0].split('/');
  if (parts[0] === 'notes' && parts.length === 2) return { ...unknown, kind: 'note' };
  const sessionId = byDir.get(parts[1] ?? '');
  const entry = sessionId ? manifest.sessions[sessionId] : undefined;
  if (!sessionId || !entry) return unknown;
  const summary = summaries.get(sessionId);
  const base = { sessionId, harness: summary?.harness ?? '', sessionName: entry.title };
  if (parts[0] === 'sessions' && parts.length === 2) return { ...base, kind: 'session', promptEventId: null, at: summary?.started ?? null };
  const kind = parts[0] === 'turns' ? 'turn' : parts[0] === 'interim' ? 'interim' : parts[0] === 'tools' ? 'tools' : null;
  const turn = kind && parts.length === 3 ? entry.turns.find((t) => t.file === parts[2]) : undefined;
  if (!kind || !turn) return unknown;
  return { ...base, kind, promptEventId: turn.id, at: turn.at };
}

const KIND_WORDS: Record<FactKind, string> = { turn: 'turn', interim: 'messages', tools: 'tools', session: 'session field', note: 'note', unknown: 'record' };

/** A run's outcome and its step machinery: each step is reported as it starts and as it ends. */
function tracker(deps: PipelineDeps, onChange: (outcome: QueryOutcome) => void) {
  const now = deps.now ?? Date.now;
  const out = emptyOutcome();
  const changed = () => onChange({ ...out, steps: out.steps.map((s) => ({ ...s })) });

  /** Runs one step, reporting it as it starts and as it ends. Throws what the step throws. */
  const step = async <T>(kind: StepKind, run: (s: KnowledgeStep) => Promise<T>): Promise<T> => {
    const s: KnowledgeStep = { kind, startedAt: now(), ms: null, ok: null, detail: '' };
    out.steps.push(s);
    changed();
    try {
      const value = await run(s);
      s.ok = true;
      return value;
    } catch (err) {
      s.ok = false;
      s.detail = reason(err, deps);
      throw err;
    } finally {
      s.ms = now() - s.startedAt;
      changed();
    }
  };
  const fail = (err: unknown): QueryOutcome => {
    out.status = 'failed';
    out.error = reason(err, deps);
    changed();
    return out;
  };
  return { out, step, fail, changed };
}

/** The model options for a step: the length, temperature and, when one was chosen, the model. */
const modelOptions = (maxTokens: number, temperature: number, model?: string) =>
  ({ maxTokens, temperature, ...(model ? { model } : {}) });

/**
 * The answer step, on `out.facts`: writes the answer, the model and its use into `out` and marks
 * the facts it cites. A failure is the step's (it says why); the facts stand. With `options.thorough`
 * and more records than one prompt holds, it is answered in parts (`answerInParts`).
 */
async function answerStep(
  question: string,
  options: AskOptions,
  model: NonNullable<ReturnType<PipelineDeps['model']>>,
  maxTokens: number,
  t: ReturnType<typeof tracker>,
): Promise<void> {
  const { out, step, changed } = t;
  const history = options.history ?? [];
  const opts = modelOptions(maxTokens, 0.2, options.model);
  try {
    await step('answer', async (s) => {
      const records: RecordForModel[] = out.facts.map((f) => ({
        n: f.n,
        kind: KIND_WORDS[f.kind],
        harness: f.harness,
        date: f.at !== null ? new Date(f.at).toISOString().slice(0, 10) : '',
        sessionName: f.sessionName,
        verified: f.verdict.verified,
        note: f.kind === 'note',
        group: f.sessionId ?? f.key,
        value: f.value,
      }));
      const batches = options.thorough ? batchRecords(question, records) : [records];
      const reply = batches.length === 1
        ? await model.complete(ANSWER_SYSTEM, answerMessage(question, records, history).text, opts)
        : await answerInParts(question, batches, records.filter((r) => r.note), history, model, opts, (detail) => {
            s.detail = detail;
            changed();
          });
      // A proposed note is kept beside the answer, never in it, and never saved here.
      const { answer, note } = parseNote(reply.text);
      out.answer = answer;
      out.proposedNote = note;
      out.model = reply.model;
      out.tokens = reply.tokens;
      out.latencyMs = reply.latencyMs;
      const cited = citedNumbers(answer);
      for (const f of out.facts) f.cited = cited.has(f.n);
      s.detail = [
        `${reply.model} · ${reply.tokens.input.toLocaleString('en-US')} in / ${reply.tokens.output.toLocaleString('en-US')} out`,
        batches.length > 1 ? `${batches.length} parts combined` : '',
      ].filter(Boolean).join(' · ');
    });
  } catch {
    // The step says why; the facts stand.
  }
}

/**
 * A Thorough answer in parts: each batch answered alone (`PARTIAL_SYSTEM`), the parts that found
 * something combined (`COMBINE_SYSTEM`) into one reply, whose tokens and time are the calls' sums.
 * `progress` is told before each part and before combining.
 */
async function answerInParts(
  question: string,
  batches: RecordForModel[][],
  notes: RecordForModel[],
  history: Exchange[],
  model: NonNullable<ReturnType<PipelineDeps['model']>>,
  opts: ReturnType<typeof modelOptions>,
  progress: (detail: string) => void,
): Promise<Completion> {
  const used = { input: 0, output: 0, ms: 0 };
  const call = async (system: string, text: string): Promise<Completion> => {
    const r = await model.complete(system, text, opts);
    used.input += r.tokens.input;
    used.output += r.tokens.output;
    used.ms += r.latencyMs;
    return r;
  };
  // A part proposes no note; only the combined answer may.
  const answerOf = (r: Completion) => parseNote(r.text).answer;
  const parts: string[] = [];
  for (const [i, batch] of batches.entries()) {
    progress(`Part ${i + 1} of ${batches.length}`);
    const part = answerOf(await call(PARTIAL_SYSTEM, answerMessage(question, batch, history).text));
    if (!isNothing(part)) parts.push(part);
  }
  progress(`Combining ${batches.length} parts`);
  // Parts too long for one combine are combined in groups first, as often as needed: the last
  // call is held to the same size as a batch of records.
  let layer = parts;
  for (let groups = combineGroups(layer); groups.length > 1; groups = combineGroups(layer)) {
    layer = [];
    for (const group of groups) {
      layer.push(group.length === 1 ? group[0] : answerOf(await call(COMBINE_SYSTEM, combineMessage(question, group, notes, history))));
    }
  }
  const combined = await call(COMBINE_SYSTEM, combineMessage(question, layer, notes, history));
  return { ...combined, tokens: { input: used.input, output: used.output }, latencyMs: used.ms };
}

/** A note fact's record from Layman's notes (the end date and conversation it shows), when it has one. */
function noteField(key: string, deps: PipelineDeps): { note?: FactNote } {
  if (!key.startsWith('notes/')) return {};
  const note = deps.noteOf?.(key.split('#')[0]);
  return note ? { note } : {};
}

/** Whether a fact key lies in the scope: under one of its `within` prefixes. */
const inScope = (key: string, prefixes: string[]) => prefixes.some((p) => key.startsWith(p));

/**
 * Checks the carried facts again (`silica_verify`): each comes back with its value as kept and the
 * verdict just given. A key Silica no longer knows is dropped. Never throws: a failed check carries
 * nothing and says why.
 */
async function carry(want: KnowledgeFact[], deps: PipelineDeps): Promise<{ facts: SilicaFact[]; note: string }> {
  if (want.length === 0) return { facts: [], note: '' };
  try {
    const report = await deps.silica.verify(want.map((f) => f.key));
    const checked = new Map((report.facts ?? []).filter((f) => typeof f.key === 'string').map((f) => [f.key as string, f] as const));
    const facts = want.flatMap((f): SilicaFact[] => {
      const c = checked.get(f.key);
      return c ? [{ key: f.key, title: c.title ?? f.title, value: f.value, ...(c.verdict ? { verdict: c.verdict } : {}) }] : [];
    });
    const gone = want.length - facts.length;
    return {
      facts,
      note: [
        facts.length ? `${plural(facts.length, 'fact')} carried from the earlier answer` : '',
        gone ? `${plural(gone, 'earlier fact')} no longer in the store` : '',
      ].filter(Boolean).join(', '),
    };
  } catch (err) {
    return { facts: [], note: `the earlier answer's facts could not be checked again (${reason(err, deps)})` };
  }
}

/** One search group's lookups: the calls a group of prefixes takes for the question's searches. */
type Search = (limit: number, within: string[]) => Promise<SilicaLookup[]>;

/**
 * Searches a group with every search: one `lookupMany` call when the service takes `queries`, else
 * one call per search, one at a time (Silica locks its state files). Both give the same facts in the
 * same order: Silica merges a call's searches round-robin by rank, the first occurrence of a key
 * winning, as `mergeFacts` does. It ranks facts without a value among them (and returns them as gaps),
 * which Layman's store never holds: every fact it renders has one.
 */
const searcher = (deps: PipelineDeps, out: QueryOutcome, many: boolean): Search => async (limit, within) => {
  if (many && out.queries.length <= MAX_QUERIES) {
    out.lookupCalls++;
    return [await deps.silica.lookupMany({ queries: out.queries, limit, within })];
  }
  const results: SilicaLookup[] = [];
  for (const query of out.queries) {
    out.lookupCalls++;
    results.push(await deps.silica.lookup({ query, limit, within }));
  }
  return results;
};

/** What a lookup step found besides the notes, and what to say of it. */
interface Found {
  records: SilicaFact[];
  /** Facts Silica left out for its answer limit. */
  cut: number;
  /** The question's own coverage with one call per search; with `queries`, Silica's over all of them. */
  coverage: string | null;
  carried: { facts: SilicaFact[]; note: string };
  /** A Thorough question's sessions read, in words; else empty. */
  read: string;
}

const factsOf = (results: SilicaLookup[]) => results.map((r) => r.facts ?? []);
const cutOf = (results: SilicaLookup[]) => results.reduce((n, r) => n + (r.truncated?.omitted?.facts ?? 0), 0);

/**
 * The ordinary lookup: the turns and the sessions searched apart (`SESSION_FACTS`), and a follow-up's
 * carried facts of its scope, at most `MAX_CARRIED` and never more than the turn slots. One the new
 * lookups found again keeps its place there and is not checked twice; the rest are checked again and
 * take the last turn slots, so the limit holds.
 */
async function quickRecords(
  prefixes: { turns: string[]; sessions: string[] },
  search: Search,
  carriedFacts: KnowledgeFact[],
  scopePrefixes: string[],
  limit: number,
  deps: PipelineDeps,
): Promise<Found> {
  const turns = await search(limit, prefixes.turns);
  const sessions = await search(SESSION_FACTS, prefixes.sessions);
  const turnFacts = mergeFacts(factsOf(turns), limit);
  const sessionFacts = mergeFacts(factsOf(sessions), SESSION_FACTS);
  const sessionKeys = new Set(sessionFacts.map((f) => f.key));
  const turnKeys = new Set(turnFacts.map((f) => f.key));
  const wanted = carriedFacts
    .filter((f) => inScope(f.key, scopePrefixes) && !sessionKeys.has(f.key))
    .slice(0, Math.min(MAX_CARRIED, limit));
  const again = new Set(wanted.filter((f) => turnKeys.has(f.key)).map((f) => f.key));
  const carried = await carry(wanted.filter((f) => !again.has(f.key)), deps);
  let others = limit - carried.facts.length - again.size;
  const kept = turnFacts.filter((f) => again.has(f.key as string) || others-- > 0);
  return {
    records: [...kept, ...sessionFacts, ...carried.facts],
    cut: cutOf([...turns, ...sessions]),
    coverage: turns[0]?.coverage ?? null,
    carried,
    read: '',
  };
}

/**
 * A Thorough lookup: each session in turn, newest first, confined to its own turns (the scope's,
 * through `withinFor`): its best `THOROUGH_PER_SESSION` turn facts, then its session fact only when
 * those found any (a session with none is left out). It stops at `budget` facts (`MAX_THOROUGH_FACTS`
 * less the notes), less the places a follow-up's carried facts keep, and says how many sessions it did
 * not read. A follow-up's carried facts that no session brought again are checked again and placed
 * last. `progress` is told after each session.
 */
async function thoroughRecords(
  order: string[],
  scope: KnowledgeScope,
  manifest: Manifest,
  search: Search,
  carriedFacts: KnowledgeFact[],
  scopePrefixes: string[],
  budget: number,
  deps: PipelineDeps,
  progress: (detail: string) => void,
): Promise<Found> {
  const records: SilicaFact[] = [];
  const seen = new Set<string>();
  let cut = 0;
  let coverage: string | null = null;
  let read = 0;
  let withFacts = 0;
  // The carried facts' places are kept first, so none is checked again only to be cut.
  const inScopeCarried = carriedFacts.filter((f) => inScope(f.key, scopePrefixes)).slice(0, MAX_CARRIED);
  const room = budget - inScopeCarried.length;
  for (const id of order) {
    if (records.length >= room) break;
    const p = withinFor({ ...scope, sessions: [id] }, manifest);
    const turns = await search(THOROUGH_PER_SESSION, p.turns);
    coverage ??= turns[0]?.coverage ?? null;
    cut += cutOf(turns);
    const turnFacts = mergeFacts(factsOf(turns), THOROUGH_PER_SESSION)
      .filter((f) => !seen.has(f.key as string))
      .slice(0, room - records.length);
    let sessionFacts: SilicaFact[] = [];
    if (turnFacts.length > 0) {
      withFacts++;
      if (records.length + turnFacts.length < room) {
        const sessions = await search(1, p.sessions);
        cut += cutOf(sessions);
        sessionFacts = mergeFacts(factsOf(sessions), 1).filter((f) => !seen.has(f.key as string));
      }
    }
    for (const f of [...turnFacts, ...sessionFacts]) {
      seen.add(f.key as string);
      records.push(f);
    }
    read++;
    progress(`${read.toLocaleString('en-US')} of ${plural(order.length, 'session')} read`);
  }
  const carried = await carry(inScopeCarried.filter((f) => !seen.has(f.key)), deps);
  const unread = order.length - read;
  return {
    records: [...records, ...carried.facts],
    cut,
    coverage,
    carried,
    read: [
      `${plural(read, 'session')} read, ${withFacts.toLocaleString('en-US')} with facts`,
      // Said, never silent: the answer is written from the sessions read.
      unread ? `stopped at ${MAX_THOROUGH_FACTS} facts: ${plural(unread, 'session')} not read` : '',
    ].filter(Boolean).join(' · '),
  };
}

export async function runQuery(
  question: string,
  scope: KnowledgeScope,
  deps: PipelineDeps,
  onChange: (outcome: QueryOutcome) => void = () => {},
  options: AskOptions = {},
): Promise<QueryOutcome> {
  const settings = deps.settings();
  const t = tracker(deps, onChange);
  const { out, step, fail, changed } = t;

  // 1. prepare
  let prepared: PrepareResult;
  try {
    prepared = await step('prepare', async (s) => {
      const r = await deps.store.prepare(scope);
      s.detail = [
        r.refreshed ? `${plural(r.refreshed, 'session')} refreshed, ${plural(r.added, 'turn')} added` : 'The store is up to date for this scope',
        r.left ? `${plural(r.left, 'more session')} behind: Update in Settings` : '',
        r.excluded ? `${plural(r.excluded, 'chosen session')} left out by the settings` : '',
      ].filter(Boolean).join('; ');
      return r;
    });
  } catch (err) {
    return fail(err);
  }
  out.left = prepared.left;
  const prefixes = withinFor(scope, prepared.manifest);
  out.missing = prefixes.missing;
  if (prefixes.tooWide) return fail(new Error(TOO_WIDE));
  const empty = prefixes.turns.length === 0;
  const thorough = scope.thorough === true;
  // Counted again after prepare, which may have added sessions the scope reaches.
  const order = thorough ? sessionsInScope(scope, prepared.manifest) : [];
  const refused = thorough ? thoroughRefusal(order.length, settings.thoroughSessions) : null;
  if (refused) return fail(new Error(refused));
  let many = false;

  // Silica is asked whether it can answer before the model is asked anything: a plan made for a
  // service that is down, or too old to confine a lookup, is the model's time wasted. A failure here
  // is the lookup step's.
  if (!empty) {
    try {
      const tools = await deps.silica.tools();
      if (!takesWithin(tools)) throw new Error(TOO_OLD);
      many = takesQueries(tools);
    } catch (err) {
      await step('lookup', async () => { throw err; }).catch(() => undefined);
      return fail(err);
    }
  }

  // The person's notes, before the plan: they may say what the question's words mean. Not confined
  // to the scope, and not a step of their own: what came back is said in the lookup step. A failure
  // leaves the question without them.
  let notes: SilicaFact[] = [];
  let notesNote = '';
  if (!empty && Object.keys(prepared.manifest.notes ?? {}).length > 0) {
    try {
      out.lookupCalls++;
      notes = ((await deps.silica.lookup({ query: question, limit: NOTE_FACTS, within: NOTES_WITHIN })).facts ?? [])
        .filter((f) => typeof f.key === 'string' && f.key.startsWith('notes/'))
        .slice(0, NOTE_FACTS);
      notesNote = notes.length ? `${plural(notes.length, 'note')} of yours` : '';
    } catch (err) {
      notesNote = `your notes could not be searched (${reason(err, deps)})`;
    }
  }

  // 2. plan
  const model = deps.model();
  let planned: string[] = [];
  if (model && settings.expandQueries && !empty) {
    await step('plan', async (s) => {
      try {
        const noteTexts = notes.map((f) => f.value ?? '').filter((v) => v.trim() !== '');
        const reply = await model.complete(PLAN_SYSTEM, planMessage(question, options.history ?? [], noteTexts), modelOptions(PLAN_MAX_TOKENS, 0, options.model));
        const queries = parsePlan(reply.text);
        if (queries) {
          planned = queries;
          s.detail = queries.map((q) => `"${q}"`).join(' · ');
        } else {
          s.detail = 'The model did not answer with search queries; searching the question as asked';
        }
      } catch (err) {
        s.detail = `The model could not be asked (${reason(err, deps)}); searching the question as asked`;
      }
    });
  }
  out.queries = searchQueries(question, planned);

  // 3. lookup
  let facts: SilicaFact[] = [];
  try {
    facts = await step('lookup', async (s) => {
      if (empty) {
        s.detail = 'No turns in this scope';
        return [];
      }
      const search = searcher(deps, out, many);
      const scopePrefixes = [...prefixes.turns, ...prefixes.sessions];
      const found = thorough
        ? await thoroughRecords(order, scope, prepared.manifest, search, options.carried ?? [], scopePrefixes, MAX_THOROUGH_FACTS - notes.length, deps, (detail) => {
            s.detail = detail;
            changed();
          })
        : await quickRecords(prefixes, search, options.carried ?? [], scopePrefixes, settings.facts, deps);
      out.coverage ??= found.coverage;
      const { records, cut, carried } = found;
      // The notes first: a definition frames the records after it. They are counted apart from the facts.
      const merged = [...notes, ...records];
      const verified = records.filter((f) => f.verdict?.verified === true).length;
      const updated = merged.filter((f) => f.storeUpdate).length;
      s.detail = [
        found.read,
        plural(records.length, 'fact'),
        `${verified.toLocaleString('en-US')} verified`,
        notesNote,
        updated ? `${updated} updated` : '',
        carried.note,
        cut ? `Silica left out ${plural(cut, 'fact')}: its answer limit is too small (start it with --max-output ${MAX_OUTPUT})` : '',
      ].filter(Boolean).join(' · ');
      return merged;
    });
  } catch (err) {
    return fail(err);
  }

  // 4. repair
  let written = new Set<string>();
  try {
    await step('repair', async (s) => {
      const corrections = facts.filter((f) => f.storeUpdate);
      if (corrections.length === 0) {
        s.detail = 'Nothing to correct';
        return;
      }
      const r = await deps.store.repair(corrections);
      written = new Set(r.written);
      s.detail = [
        r.written.length ? `${plural(r.written.length, 'file')} corrected` : '',
        ...r.skipped.map((k) => `refused ${k.path}: ${k.why}`),
      ].filter(Boolean).join('; ') || 'Nothing to correct';
    });
  } catch {
    // A correction that could not be written leaves the facts standing: Silica answered from the source.
  }

  const byDir = new Map(Object.entries(prepared.manifest.sessions).map(([id, e]) => [e.dir, id] as const));
  const summaries = new Map(prepared.sessions.map((s) => [s.id, s] as const));
  out.facts = facts.map((f, i) => {
    const key = f.key as string;
    const v = f.verdict ?? {};
    return {
      n: i + 1,
      key,
      ...locate(key, prepared.manifest, byDir, summaries),
      title: f.title ?? '',
      value: f.value ?? '',
      verdict: {
        level: v.level ?? 'unverified',
        verified: v.verified === true,
        ...(v.problem ? { problem: v.problem } : {}),
        detail: v.detail ?? '',
        checkedAt: v.checkedAt ?? '',
        cached: v.cached === true,
        ...(v.source?.rev ? { sourceRev: v.source.rev } : {}),
      },
      repaired: written.has(`${key.split('#')[0]}.md`),
      cited: false,
      ...noteField(key, deps),
    };
  });
  changed();

  // 5. answer
  if (model && out.facts.length > 0) await answerStep(question, { ...options, thorough }, model, settings.maxAnswerTokens, t);

  out.status = 'done';
  changed();
  return out;
}

/** What a re-answer reuses of the exchange it answers again. */
export type Reused = Pick<QueryOutcome, 'facts' | 'queries' | 'coverage' | 'left' | 'missing'>;

/**
 * Answers an earlier exchange's question again from its facts as they were checked (verdicts and
 * check times unchanged): only the answer step runs, so Silica is not called. Fails when no model is
 * configured or the facts are none.
 */
export async function runReanswer(
  question: string,
  source: Reused,
  deps: PipelineDeps,
  onChange: (outcome: QueryOutcome) => void = () => {},
  options: AskOptions = {},
): Promise<QueryOutcome> {
  const t = tracker(deps, onChange);
  const { out, fail, changed } = t;
  out.facts = source.facts.map((f) => ({ ...f, verdict: { ...f.verdict }, cited: false }));
  out.queries = [...source.queries];
  out.coverage = source.coverage;
  out.left = source.left;
  out.missing = source.missing;
  changed();
  const model = deps.model();
  if (!model) return fail(new Error('No model is set (Settings → Models).'));
  if (out.facts.length === 0) return fail(new Error('The earlier answer has no facts to answer from.'));
  await answerStep(question, options, model, deps.settings().maxAnswerTokens, t);
  // The question is the source's, so its proposal is the source's to settle: proposing it again here
  // would bring back a card already remembered or dismissed, and Remember would save it twice.
  out.proposedNote = null;
  out.status = out.answer === null ? 'failed' : 'done';
  if (out.answer === null) out.error = out.steps.at(-1)?.detail || 'The model did not answer.';
  changed();
  return out;
}
