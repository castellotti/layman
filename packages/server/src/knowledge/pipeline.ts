/**
 * How a question is answered (docs/extensions/silica.md → "How a question is answered"):
 *
 *   prepare  bring the scope's snapshots up to date, add new turns          (Layman)
 *   plan     up to 3 more search queries from the question                   (the model; only with one)
 *   lookup   silica_lookup per search query, confined to the scope           (Silica: rank, check each fact)
 *   repair   write each corrected file Silica returned                       (Layman)
 *   answer   the answer, from the numbered facts only, citing [n]            (the model; only with one)
 *
 * Without a model the facts are the result. A failed plan or answer leaves the facts standing; a
 * failed prepare or lookup fails the query, with the reason in words.
 */
import type { Completion } from '../analysis/engine.js';
import type { ApplyResult } from './apply.js';
import type { PrepareResult } from './prepare.js';
import { ANSWER_SYSTEM, PLAN_MAX_TOKENS, PLAN_SYSTEM, answerMessage, citedNumbers, parsePlan, searchQueries } from './prompts.js';
import { TOO_WIDE, withinFor, type KnowledgeScope } from './scope.js';
import { MAX_OUTPUT } from './render.js';
import { SilicaError, TOO_OLD, takesWithin, type SilicaTool } from './silica-client.js';
import type { SilicaFact, SilicaLookup } from './silica-types.js';
import type { SessionSummary } from './source.js';
import type { Manifest } from './store-files.js';

/** Session facts a query keeps, at most: they are small fields and would otherwise crowd out the turns. */
export const SESSION_FACTS = 3;

export type FactKind = 'turn' | 'interim' | 'tools' | 'session' | 'unknown';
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
}

export interface PipelineDeps {
  store: {
    prepare: (scope: KnowledgeScope) => Promise<PrepareResult>;
    repair: (facts: SilicaFact[]) => Promise<ApplyResult>;
  };
  silica: {
    lookup: (args: { query: string; limit: number; within?: string[] }) => Promise<SilicaLookup>;
    tools: () => Promise<SilicaTool[]>;
  };
  /** The model that plans and answers, or null when none is configured. */
  model: () => { complete: (system: string, user: string, options: { maxTokens: number; temperature?: number }) => Promise<Completion> } | null;
  settings: () => { facts: number; maxAnswerTokens: number; expandQueries: boolean };
  /** The command that starts the service, for the reason when it cannot be reached. */
  startCommand: () => string;
  now?: () => number;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function emptyOutcome(): QueryOutcome {
  return {
    status: 'running', answer: null, model: null, tokens: null, latencyMs: null, steps: [], facts: [], queries: [],
    coverage: null, left: 0, missing: 0, error: null,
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

const KIND_WORDS: Record<FactKind, string> = { turn: 'turn', interim: 'messages', tools: 'tools', session: 'session field', unknown: 'record' };

export async function runQuery(
  question: string,
  scope: KnowledgeScope,
  deps: PipelineDeps,
  onChange: (outcome: QueryOutcome) => void = () => {},
): Promise<QueryOutcome> {
  const now = deps.now ?? Date.now;
  const out = emptyOutcome();
  const settings = deps.settings();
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

  // Silica is asked whether it can answer before the model is asked anything: a plan made for a
  // service that is down, or too old to confine a lookup, is the model's time wasted. A failure here
  // is the lookup step's.
  if (!empty) {
    try {
      if (!takesWithin(await deps.silica.tools())) throw new Error(TOO_OLD);
    } catch (err) {
      await step('lookup', async () => { throw err; }).catch(() => undefined);
      return fail(err);
    }
  }

  // 2. plan
  const model = deps.model();
  let planned: string[] = [];
  if (model && settings.expandQueries && !empty) {
    await step('plan', async (s) => {
      try {
        const reply = await model.complete(PLAN_SYSTEM, question, { maxTokens: PLAN_MAX_TOKENS, temperature: 0 });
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
      const turnLists: SilicaFact[][] = [];
      const sessionLists: SilicaFact[][] = [];
      let cut = 0;
      for (const query of out.queries) {
        // One at a time: Silica locks its state files.
        const turns = await deps.silica.lookup({ query, limit: settings.facts, within: prefixes.turns });
        const sessions = await deps.silica.lookup({ query, limit: SESSION_FACTS, within: prefixes.sessions });
        out.coverage ??= turns.coverage ?? null;
        turnLists.push(turns.facts ?? []);
        sessionLists.push(sessions.facts ?? []);
        cut += (turns.truncated?.omitted?.facts ?? 0) + (sessions.truncated?.omitted?.facts ?? 0);
      }
      const merged = [...mergeFacts(turnLists, settings.facts), ...mergeFacts(sessionLists, SESSION_FACTS)];
      const verified = merged.filter((f) => f.verdict?.verified === true).length;
      const updated = merged.filter((f) => f.storeUpdate).length;
      s.detail = [
        plural(merged.length, 'fact'),
        `${verified.toLocaleString('en-US')} verified`,
        updated ? `${updated} updated` : '',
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
    };
  });
  changed();

  // 5. answer
  if (model && out.facts.length > 0) {
    try {
      await step('answer', async (s) => {
        const { text } = answerMessage(question, out.facts.map((f) => ({
          n: f.n,
          kind: KIND_WORDS[f.kind],
          harness: f.harness,
          date: f.at !== null ? new Date(f.at).toISOString().slice(0, 10) : '',
          sessionName: f.sessionName,
          verified: f.verdict.verified,
          value: f.value,
        })));
        const reply = await model.complete(ANSWER_SYSTEM, text, { maxTokens: settings.maxAnswerTokens, temperature: 0.2 });
        out.answer = reply.text;
        out.model = reply.model;
        out.tokens = reply.tokens;
        out.latencyMs = reply.latencyMs;
        const cited = citedNumbers(reply.text);
        for (const f of out.facts) f.cited = cited.has(f.n);
        s.detail = `${reply.model} · ${reply.tokens.input.toLocaleString('en-US')} in / ${reply.tokens.output.toLocaleString('en-US')} out`;
      });
    } catch {
      // The step says why; the facts stand.
    }
  }

  out.status = 'done';
  changed();
  return out;
}
