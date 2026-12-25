import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Completion } from '../analysis/engine.js';
import { MAX_CARRIED, MAX_THOROUGH_FACTS, NOTE_FACTS, THOROUGH_PER_SESSION, carriable, SESSION_FACTS, mergeFacts, runQuery, runReanswer, type KnowledgeFact, type PipelineDeps, type QueryOutcome } from './pipeline.js';
import { ANSWER_SYSTEM, COMBINE_SYSTEM, MAX_RECORDS_CHARS, PARTIAL_SYSTEM } from './prompts.js';
import type { KnowledgeScope } from './scope.js';
import { SilicaError, TOO_OLD } from './silica-client.js';
import type { SilicaFact, SilicaLookup, SilicaVerifyKeys } from './silica-types.js';
import { T0, makeDb, makeGenerator, seed } from './testing.js';

const ALL: KnowledgeScope = { sessions: null, from: null, to: null, interim: false, tools: false };
const verified = { level: 're-derived', verified: true, detail: 'Matches.', checkedAt: '2026-12-15T00:00:00Z', cached: false, source: { rev: 'sha256:1' } };
const turnFact = (sid: string, i: number, extra: Partial<SilicaFact> = {}): SilicaFact =>
  ({ key: `turns/${sid}/${sid}-p${i}#turn`, title: `${sid} ${i}`, value: `value ${sid} ${i}`, verdict: verified, ...extra });
const sessionFact = (sid: string, field: string): SilicaFact =>
  ({ key: `sessions/${sid}#${field}`, title: sid, value: '2', verdict: verified });

async function setup() {
  const db = makeDb();
  seed(db, { id: 's-garden', name: 'Garden notes', turns: [['How often should I water tomatoes?', 'Two to three times a week.'], ['Mulch?', 'Straw.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix the build', 'Done.']] });
  const g = makeGenerator(db);
  await g.generator.generate();
  return { db, ...g };
}

/**
 * Silica's merge of a `queries` lookup (its `core/src/lookup.ts`, `merge`), written out apart from
 * Layman's `mergeFacts` so the test compares two rules: round-robin by rank, the first occurrence of a
 * key winning, at most `limit` facts (those it returns all have a value; the others are its gaps).
 */
function silicaMerge(picks: SilicaFact[][], limit: number): SilicaFact[] {
  const out: SilicaFact[] = [];
  const seen = new Set<string>();
  const depth = Math.max(0, ...picks.map((p) => p.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const own of picks) {
      const fact = own[rank];
      if (fact === undefined || seen.has(fact.key as string) || out.length >= limit) continue;
      seen.add(fact.key as string);
      out.push(fact);
    }
  }
  return out;
}

interface Fakes {
  /** Answers a lookup; by default by its `within`: turns get `turns`, sessions get `sessions`. */
  lookup?: (args: { query: string; limit: number; within?: string[] }) => SilicaLookup | Promise<SilicaLookup>;
  within?: boolean;
  /** The service takes `queries`: `lookupMany` then answers by Silica's merge of `lookup`'s answers. */
  queries?: boolean;
  thoroughSessions?: number;
  model?: (system: string, user: string) => string | Promise<string>;
  expandQueries?: boolean;
  verify?: (keys: string[]) => SilicaVerifyKeys | Promise<SilicaVerifyKeys>;
}

function deps(generator: Awaited<ReturnType<typeof setup>>['generator'], fakes: Fakes = {}) {
  const lookups: Array<{ query: string; limit: number; within?: string[] }> = [];
  const manyLookups: Array<{ queries: string[]; limit: number; within?: string[] }> = [];
  const prompts: Array<{ system: string; user: string; maxTokens: number; model?: string }> = [];
  const verifies: string[][] = [];
  const d: PipelineDeps = {
    store: { prepare: (s) => generator.prepare(s), repair: (f) => generator.repair(f) },
    silica: {
      lookup: async (args) => {
        lookups.push(args);
        return fakes.lookup ? fakes.lookup(args) : { facts: [] };
      },
      lookupMany: async (args) => {
        manyLookups.push(args);
        const { queries, ...rest } = args;
        const answers = await Promise.all(queries.map(async (query) => (fakes.lookup ? fakes.lookup({ query, ...rest }) : { facts: [] })));
        return { ...answers[0], facts: silicaMerge(answers.map((a) => a.facts ?? []), args.limit) };
      },
      tools: async () => [{
        name: 'silica_lookup',
        inputSchema: { properties: { query: {}, ...(fakes.within === false ? {} : { within: {} }), ...(fakes.queries ? { queries: {} } : {}) } },
      }],
      verify: async (keys) => {
        verifies.push(keys);
        return fakes.verify ? fakes.verify(keys) : { facts: [] };
      },
    },
    model: () =>
      fakes.model
        ? {
            complete: async (system, user, options): Promise<Completion> => {
              prompts.push({ system, user, maxTokens: options.maxTokens, ...(options.model ? { model: options.model } : {}) });
              return { text: await fakes.model!(system, user), tokens: { input: 100, output: 20 }, latencyMs: 5, model: 'qwen3' };
            },
          }
        : null,
    settings: () => ({ facts: 8, maxAnswerTokens: 1200, expandQueries: fakes.expandQueries ?? true, thoroughSessions: fakes.thoroughSessions ?? 40 }),
    startCommand: () => 'silica mcp --http --config /data/silica/silica.config.yaml',
    now: () => T0,
  };
  return { deps: d, lookups, manyLookups, prompts, verifies };
}

const steps = (o: QueryOutcome) => o.steps.map((s) => [s.kind, s.ok]);

describe('runQuery', () => {
  it('without a model: prepare, lookup and repair, the question as the one search, and the facts placed in Layman', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator, {
      lookup: (a) => ({ coverage: 'covered', facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0)] : [sessionFact('s-garden', 'turns')] }),
    });
    const changes: QueryOutcome[] = [];
    const out = await runQuery('watering tomatoes', ALL, d, (o) => changes.push(o));
    expect(out.status).toBe('done');
    expect(steps(out)).toEqual([['prepare', true], ['lookup', true], ['repair', true]]);
    expect(out.queries).toEqual(['watering tomatoes']);
    expect(lookups).toEqual([
      { query: 'watering tomatoes', limit: 8, within: ['turns/'] },
      { query: 'watering tomatoes', limit: SESSION_FACTS, within: ['sessions/'] },
    ]);
    expect(out.facts).toEqual([
      {
        n: 1, key: 'turns/s-garden/s-garden-p0#turn', kind: 'turn', sessionId: 's-garden', promptEventId: 's-garden-p0',
        sessionName: 'Garden notes', harness: 'pi', at: T0, title: 's-garden 0', value: 'value s-garden 0',
        verdict: { level: 're-derived', verified: true, detail: 'Matches.', checkedAt: '2026-12-15T00:00:00Z', cached: false, sourceRev: 'sha256:1' },
        repaired: false, cited: false,
      },
      expect.objectContaining({ n: 2, kind: 'session', sessionId: 's-garden', promptEventId: null, at: T0 }),
    ]);
    expect([out.answer, out.coverage, out.left, out.missing]).toEqual([null, 'covered', 0, 0]);
    expect(out.steps[1].detail).toBe('2 facts · 2 verified');
    // Each step was reported running, then ended.
    expect(changes.some((c) => c.steps.at(-1)?.kind === 'lookup' && c.steps.at(-1)?.ok === null)).toBe(true);
    expect(changes.at(-1)!.status).toBe('done');
  });

  it('confines the lookups to a chosen session', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator);
    await runQuery('q', { ...ALL, sessions: ['s-code'], interim: true }, d);
    expect(lookups.map((l) => l.within)).toEqual([['turns/s-code/'], ['sessions/s-code']]);
  });

  it('searches nothing for a scope with no turns', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator, { model: () => '{"queries": ["x"]}' });
    const out = await runQuery('q', { ...ALL, from: T0 + 86_400_000 }, d);
    expect(lookups).toEqual([]);
    expect(steps(out)).toEqual([['prepare', true], ['lookup', true], ['repair', true]]);
    expect(out.steps[1].detail).toBe('No turns in this scope');
  });

  it('merges the queries round-robin, first occurrence first, turns before at most three session facts', async () => {
    const { generator } = await setup();
    const lists: Record<string, SilicaFact[]> = {
      a: [turnFact('s-garden', 0), turnFact('s-garden', 1)],
      'b c': [turnFact('s-garden', 1), turnFact('s-code', 0)],
    };
    const { deps: d } = deps(generator, {
      model: (system) => (system.startsWith('You turn') ? '{"queries": ["b c"]}' : 'Answer [1].'),
      lookup: (q) => ({
        facts: q.within?.[0] === 'turns/' ? lists[q.query] : ['turns', 'started', 'harness', 'project'].map((f) => sessionFact(q.query === 'a' ? 's-garden' : 's-code', f)),
      }),
    });
    const out = await runQuery('a', ALL, d);
    expect(out.queries).toEqual(['a', 'b c']);
    expect(out.facts.map((f) => f.key)).toEqual([
      'turns/s-garden/s-garden-p0#turn', 'turns/s-garden/s-garden-p1#turn', 'turns/s-code/s-code-p0#turn',
      'sessions/s-garden#turns', 'sessions/s-code#turns', 'sessions/s-garden#started',
    ]);
  });

  it('with a service that takes queries, makes one call per group with every search, and finds the same facts in the same order', async () => {
    const { generator } = await setup();
    // Three searches that overlap and run past the limit, so the merge's order and cut both count.
    const turns: Record<string, SilicaFact[]> = {
      a: [turnFact('s-garden', 0), turnFact('s-garden', 1), turnFact('s-code', 0)],
      b: [turnFact('s-garden', 1), turnFact('s-code', 0), turnFact('s-garden', 0)],
      c: [turnFact('s-code', 0), ...Array.from({ length: 8 }, (_, i) => turnFact('s-garden', 10 + i))],
    };
    const fakes = (queries: boolean): Fakes => ({
      queries,
      model: (system) => (system.startsWith('You turn') ? '{"queries": ["b", "c"]}' : 'Answer [1].'),
      lookup: (q) => ({
        coverage: 'covered',
        facts: q.within?.[0] === 'turns/' ? turns[q.query] : ['turns', 'started', 'harness', 'project'].map((f) => sessionFact(q.query === 'a' ? 's-garden' : 's-code', f)),
      }),
    });
    const one = deps(generator, fakes(false));
    const many = deps(generator, fakes(true));
    const before = await runQuery('a', ALL, one.deps);
    const after = await runQuery('a', ALL, many.deps);
    expect(after.facts).toEqual(before.facts);
    expect(after.facts).toHaveLength(8 + SESSION_FACTS);
    expect(after.steps.find((s) => s.kind === 'lookup')!.detail).toBe(before.steps.find((s) => s.kind === 'lookup')!.detail);
    expect(one.lookups).toHaveLength(6);
    expect(one.manyLookups).toEqual([]);
    expect(many.lookups).toEqual([]);
    expect(many.manyLookups).toEqual([
      { queries: ['a', 'b', 'c'], limit: 8, within: ['turns/'] },
      { queries: ['a', 'b', 'c'], limit: SESSION_FACTS, within: ['sessions/'] },
    ]);
    // The call count is kept, not shown.
    expect([before.lookupCalls, after.lookupCalls]).toEqual([6, 2]);
  });

  it('falls back to the question when the plan is not JSON, answers, and reads the citations', async () => {
    const { generator } = await setup();
    const { deps: d, prompts } = deps(generator, {
      model: (system) => (system.startsWith('You turn') ? 'water, tomatoes' : 'Two to three times a week [1].'),
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0), turnFact('s-code', 0, { verdict: { level: 'unverified', verified: false } })] : [] }),
    });
    const out = await runQuery('How often?', ALL, d);
    expect(steps(out)).toEqual([['prepare', true], ['plan', true], ['lookup', true], ['repair', true], ['answer', true]]);
    expect(out.steps[1].detail).toBe('The model did not answer with search queries; searching the question as asked');
    expect(out.queries).toEqual(['How often?']);
    expect([out.answer, out.model, out.tokens, out.latencyMs]).toEqual(['Two to three times a week [1].', 'qwen3', { input: 100, output: 20 }, 5]);
    expect(out.facts.map((f) => f.cited)).toEqual([true, false]);
    expect(prompts[1].maxTokens).toBe(1200);
    expect(prompts[1].user).toContain('[2] (turn, claude-code, 2026-11-02, session "claude-code session s-code", NOT VERIFIED)');
    expect(out.steps[4].detail).toBe('qwen3 · 100 in / 20 out');
  });

  it('skips the plan when expanding queries is off', async () => {
    const { generator } = await setup();
    const { deps: d, prompts } = deps(generator, { expandQueries: false, model: () => 'No records.', lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-code', 0)] : [] }) });
    const out = await runQuery('q', ALL, d);
    expect(out.steps.map((s) => s.kind)).toEqual(['prepare', 'lookup', 'repair', 'answer']);
    expect(prompts).toHaveLength(1);
  });

  it('sends the model at most the records that fit', async () => {
    const { generator } = await setup();
    const big = (i: number) => ({ ...turnFact('s-garden', i % 2), key: `turns/x/${i}#turn`, value: 'z'.repeat(20_000) });
    // Eight turn facts and three session facts, each cut to 6,000 characters: more than 60,000 in all.
    const { deps: d, prompts } = deps(generator, {
      expandQueries: false,
      model: () => 'ok',
      lookup: (a) => ({ facts: Array.from({ length: a.limit }, (_, i) => big(a.within?.[0] === 'turns/' ? i : 100 + i)) }),
    });
    await runQuery('q', ALL, d);
    expect(prompts[0].user.length).toBeLessThanOrEqual(MAX_RECORDS_CHARS + 100);
    expect(prompts[0].user).toContain('more records were left out for length.');
  });

  it('keeps the facts when the answer fails', async () => {
    const { generator } = await setup();
    const { deps: d } = deps(generator, {
      expandQueries: false,
      model: () => { throw new Error('model down'); },
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-code', 0)] : [] }),
    });
    const out = await runQuery('q', ALL, d);
    expect(out.status).toBe('done');
    expect(out.steps.at(-1)).toMatchObject({ kind: 'answer', ok: false, detail: 'model down' });
    expect(out.facts).toHaveLength(1);
  });

  it('writes a correction Silica returned and marks its fact repaired', async () => {
    const { generator, dir } = await setup();
    const path = 'turns/s-garden/s-garden-p0.md';
    const corrected = readFileSync(join(dir, path), 'utf8').replace('---\n\n', 'verified:\n  - { by: "process:silica" }\n---\n\n');
    const recipe = { status: 'recipe', recipe: [{ op: 'create_or_update_file', path, content: corrected }] };
    const { deps: d } = deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0, { storeUpdate: recipe }), turnFact('s-code', 0)] : [] }),
    });
    const out = await runQuery('q', ALL, d);
    expect(out.facts.map((f) => f.repaired)).toEqual([true, false]);
    expect(out.steps.find((s) => s.kind === 'repair')!.detail).toBe('1 file corrected');
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toBe('2 facts · 2 verified · 1 updated');
    expect(readFileSync(join(dir, path), 'utf8')).toBe(corrected);
    // The manifest's size follows the write.
    const { bytes } = generator.status();
    await generator.update();
    expect(generator.status().bytes).toBe(bytes - (corrected.length - readFileSync(join(dir, path), 'utf8').length));
  });

  it('refuses a correction outside the concepts and says so, and the query still ends', async () => {
    const { generator } = await setup();
    const recipe = { status: 'recipe', recipe: [{ op: 'create_or_update_file', path: 'snapshots/s-garden.json', content: '---\n' }] };
    const { deps: d } = deps(generator, { lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0, { storeUpdate: recipe })] : [] }) });
    const out = await runQuery('q', ALL, d);
    expect(out.status).toBe('done');
    expect(out.facts[0].repaired).toBe(false);
    expect(out.steps.find((s) => s.kind === 'repair')!.detail).toBe('refused snapshots/s-garden.json: not a concept folder');
  });

  it('fails with the URL and the start command when Silica cannot be reached', async () => {
    const { generator } = await setup();
    const { deps: d } = deps(generator, { lookup: () => { throw new SilicaError('unreachable', 'Silica is not reachable at http://127.0.0.1:8787/mcp.'); } });
    const out = await runQuery('q', ALL, d);
    expect(out.status).toBe('failed');
    expect(out.error).toBe('Silica is not reachable at http://127.0.0.1:8787/mcp. Start it with: silica mcp --http --config /data/silica/silica.config.yaml');
    expect(out.steps.at(-1)).toMatchObject({ kind: 'lookup', ok: false });
  });

  it('refuses to search a Silica that cannot confine a lookup, before asking the model anything', async () => {
    const { generator } = await setup();
    const { deps: d, lookups, prompts } = deps(generator, { within: false, model: () => '{"queries": ["x"]}' });
    const out = await runQuery('q', ALL, d);
    expect([out.status, out.error, lookups.length, prompts.length]).toEqual(['failed', TOO_OLD, 0, 0]);
    expect(out.steps.map((s) => [s.kind, s.ok])).toEqual([['prepare', true], ['lookup', false]]);
  });

  it('fails when there is no store', async () => {
    const db = makeDb();
    const { generator } = makeGenerator(db);
    const out = await runQuery('q', ALL, deps(generator).deps);
    expect([out.status, out.error]).toEqual(['failed', 'Generate the store first (Settings → Extensions → Silica).']);
  });

  it('says how many facts Silica cut for its answer limit', async () => {
    const { generator } = await setup();
    const { deps: d } = deps(generator, { lookup: () => ({ facts: [], truncated: { omitted: { facts: 3 } } }) });
    const out = await runQuery('q', ALL, d);
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toContain('Silica left out 6 facts: its answer limit is too small');
  });
});

describe('follow-ups', () => {
  const history = [{ question: 'Which machines are under ~/infra?', answer: 'alpha and beta [1].' }];

  it('carries the conversation into plan and answer, and the model asked for into both', async () => {
    const { generator } = await setup();
    const { deps: d, prompts } = deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0)] : [] }),
      model: (system) => (system.startsWith('You turn') ? '{"queries": ["beta web server"]}' : 'beta runs nginx [1].'),
    });
    const out = await runQuery('And which runs a web server?', ALL, d, () => {}, { history, model: 'other-model' });
    expect(prompts.map((p) => p.model)).toEqual(['other-model', 'other-model']);
    expect(prompts[0].user).toContain('Earlier question 1: Which machines are under ~/infra?');
    expect(prompts[0].user).toContain('Latest question: And which runs a web server?');
    expect(prompts[1].user).toContain('Earlier answer 1: alpha and beta [1].');
    expect(prompts[1].user).toContain('never cite them');
    expect(out.queries).toEqual(['And which runs a web server?', 'beta web server']);
  });

  it("checks the parent's cited facts again and keeps them after the new ones, within the limit", async () => {
    const { generator } = await setup();
    const first = await runQuery('q', ALL, deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0), turnFact('s-garden', 1), turnFact('s-code', 0)] : [] }),
      model: (system) => (system.startsWith('You turn') ? '{}' : 'Cited [1] and [3].'),
    }).deps);
    const carried = first.facts.filter((f) => f.cited);
    expect(carried.map((f) => f.key)).toEqual(['turns/s-garden/s-garden-p0#turn', 'turns/s-code/s-code-p0#turn']);

    const fresh = { level: 'unchanged', verified: true, detail: 'Still matches.', checkedAt: '2026-12-20T00:00:00Z', cached: false };
    const eight = Array.from({ length: 8 }, (_, i) => turnFact('s-garden', 1, { key: `turns/s-garden/s-garden-p1#turn${i}` }));
    const { deps: d, verifies } = deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? eight : [sessionFact('s-garden', 'turns')] }),
      verify: (keys) => ({ facts: keys.filter((k) => k.includes('s-code')).map((key) => ({ key, title: 'Fix the build', verdict: fresh, ok: true })), unknown: keys.filter((k) => !k.includes('s-code')) }),
    });
    const out = await runQuery('follow-up', ALL, d, () => {}, { history, carried });
    expect(verifies).toEqual([carried.map((f) => f.key)]);
    // 8 turn slots: 7 new turns, the session fact, then the one carried fact Silica still knows.
    expect(out.facts).toHaveLength(8 + SESSION_FACTS - 2);
    const last = out.facts.at(-1)!;
    expect(last).toMatchObject({ n: 9, key: 'turns/s-code/s-code-p0#turn', kind: 'turn', sessionId: 's-code', value: carried[1].value, title: 'Fix the build' });
    expect(last.verdict).toMatchObject({ level: 'unchanged', checkedAt: '2026-12-20T00:00:00Z', detail: 'Still matches.' });
    expect(out.facts.filter((f) => f.key.startsWith('turns/'))).toHaveLength(8);
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toContain('1 fact carried from the earlier answer, 1 earlier fact no longer in the store');
  });

  it('does not check again a carried fact the new lookups found, and carries at most four', async () => {
    const { generator } = await setup();
    const carried = Array.from({ length: 6 }, (_, i) => ({
      n: i + 1, key: `turns/s-garden/s-garden-p0#c${i}`, kind: 'turn' as const, sessionId: 's-garden', promptEventId: 's-garden-p0',
      sessionName: 'Garden notes', harness: 'pi', at: T0, title: 't', value: `v${i}`, cited: true, repaired: false,
      verdict: { level: 're-derived', verified: true, detail: '', checkedAt: '', cached: false },
    }));
    const { deps: d, verifies } = deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [{ ...turnFact('s-garden', 0), key: carried[0].key }] : [] }),
    });
    await runQuery('q', ALL, d, () => {}, { carried });
    // Four at most, the one found again among them: three are checked.
    expect(verifies).toEqual([carried.slice(1, MAX_CARRIED).map((f) => f.key)]);
  });

  const cited = (key: string, sessionId = 's-garden') => ({
    n: 1, key, kind: 'turn' as const, sessionId, promptEventId: null, sessionName: 'x', harness: 'pi', at: T0, title: 't', value: `kept ${key}`,
    cited: true, repaired: false, verdict: { level: 're-derived', verified: true, detail: '', checkedAt: '', cached: false },
  });
  const fresh = (keys: string[]) => ({ facts: keys.map((key) => ({ key, title: 't', verdict: verified, ok: true })) });

  it('keeps a carried fact the new lookups found again, even at the end of the turn slots', async () => {
    const { generator } = await setup();
    const eight = Array.from({ length: 8 }, (_, i) => turnFact('s-garden', 1, { key: `turns/s-garden/s-garden-p1#t${i}` }));
    const { deps: d } = deps(generator, { lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? eight : [] }), verify: fresh });
    const carried = [cited(eight[7].key as string), cited('turns/s-garden/s-garden-p0#a'), cited('turns/s-garden/s-garden-p0#b')];
    const out = await runQuery('q', ALL, d, () => {}, { carried });
    const keys = out.facts.map((f) => f.key);
    expect(keys).toHaveLength(8);
    expect(keys).toContain(eight[7].key);
    expect(keys.slice(-2)).toEqual(['turns/s-garden/s-garden-p0#a', 'turns/s-garden/s-garden-p0#b']);
  });

  it('never carries more than the turn slots, nor a fact outside the follow-up\'s scope', async () => {
    const { generator } = await setup();
    const { deps: d, verifies } = deps(generator, { lookup: () => ({ facts: [] }), verify: fresh });
    d.settings = () => ({ facts: 1, maxAnswerTokens: 1200, expandQueries: false, thoroughSessions: 40 });
    await runQuery('q', ALL, d, () => {}, { carried: [cited('turns/s-garden/s-garden-p0#a'), cited('turns/s-garden/s-garden-p0#b')] });
    expect(verifies).toEqual([['turns/s-garden/s-garden-p0#a']]);
    const { deps: d2, verifies: v2 } = deps(generator, { lookup: () => ({ facts: [] }), verify: fresh });
    const out = await runQuery('q', { ...ALL, sessions: ['s-code'] }, d2, () => {}, { carried: [cited('turns/s-garden/s-garden-p0#a'), cited('turns/s-code/s-code-p0#turn', 's-code')] });
    expect(v2).toEqual([['turns/s-code/s-code-p0#turn']]);
    expect(out.facts.map((f) => f.key)).toEqual(['turns/s-code/s-code-p0#turn']);
  });

  it('carries nothing, and says why, when the check fails', async () => {
    const { generator } = await setup();
    const carried = [{
      n: 1, key: 'turns/s-code/s-code-p0#turn', kind: 'turn' as const, sessionId: 's-code', promptEventId: 's-code-p0', sessionName: 'x',
      harness: 'claude-code', at: T0, title: 't', value: 'v', cited: true, repaired: false,
      verdict: { level: 're-derived', verified: true, detail: '', checkedAt: '', cached: false },
    }];
    const { deps: d } = deps(generator, {
      lookup: (a) => ({ facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0)] : [] }),
      verify: () => { throw new SilicaError('timeout', 'Silica did not answer within 25 s.'); },
    });
    const out = await runQuery('q', ALL, d, () => {}, { carried });
    expect(out.status).toBe('done');
    expect(out.facts.map((f) => f.key)).toEqual(['turns/s-garden/s-garden-p0#turn']);
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toContain("the earlier answer's facts could not be checked again");
  });
});

describe('Thorough', () => {
  const THOROUGH: KnowledgeScope = { ...ALL, thorough: true };
  /** s-garden (newest) has turn facts and a session fact; s-code has none. */
  const lookup = (a: { within?: string[] }): SilicaLookup => {
    const w = a.within?.[0] ?? '';
    if (w === 'turns/s-garden/') return { coverage: 'covered', facts: [turnFact('s-garden', 0), turnFact('s-garden', 1)] };
    if (w === 'sessions/s-garden') return { facts: [sessionFact('s-garden', 'turns')] };
    return { facts: [] };
  };

  it('reads each session in turn, newest first, within its own turns, with its session fact only when its turns found any', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator, { lookup });
    const changes: QueryOutcome[] = [];
    const out = await runQuery('watering', THOROUGH, d, (o) => changes.push(o));
    expect(out.status).toBe('done');
    expect(lookups).toEqual([
      { query: 'watering', limit: THOROUGH_PER_SESSION, within: ['turns/s-garden/'] },
      { query: 'watering', limit: 1, within: ['sessions/s-garden'] },
      { query: 'watering', limit: THOROUGH_PER_SESSION, within: ['turns/s-code/'] },
    ]);
    expect(out.facts.map((f) => [f.n, f.key])).toEqual([
      [1, 'turns/s-garden/s-garden-p0#turn'], [2, 'turns/s-garden/s-garden-p1#turn'], [3, 'sessions/s-garden#turns'],
    ]);
    expect(out.lookupCalls).toBe(3);
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toBe('2 sessions read, 1 with facts · 3 facts · 3 verified');
    // Progress as each session is read.
    const said = changes.map((c) => c.steps.find((s) => s.kind === 'lookup')?.detail).filter(Boolean);
    expect(said).toContain('1 of 2 sessions read');
    expect(said).toContain('2 of 2 sessions read');
  });

  it('makes one call per session and group with every search when the service takes queries', async () => {
    const { generator } = await setup();
    const { deps: d, lookups, manyLookups } = deps(generator, {
      lookup, queries: true, model: (system) => (system.startsWith('You turn') ? '{"queries": ["tomatoes"]}' : 'Twice a week [1].'),
    });
    const out = await runQuery('watering', THOROUGH, d);
    expect(lookups).toEqual([]);
    expect(manyLookups.map((l) => [l.queries, l.limit, l.within])).toEqual([
      [['watering', 'tomatoes'], THOROUGH_PER_SESSION, ['turns/s-garden/']],
      [['watering', 'tomatoes'], 1, ['sessions/s-garden']],
      [['watering', 'tomatoes'], THOROUGH_PER_SESSION, ['turns/s-code/']],
    ]);
    expect(out.facts).toHaveLength(3);
  });

  it('is refused after prepare when the scope reaches more sessions than the setting, before anything is looked up', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator, { lookup, thoroughSessions: 1 });
    const out = await runQuery('watering', THOROUGH, d);
    expect(out).toMatchObject({ status: 'failed', error: 'Thorough reads each session in turn: narrow the scope to 1 session or fewer.' });
    expect(lookups).toEqual([]);
    // The same question without Thorough is asked.
    expect((await runQuery('watering', ALL, d)).status).toBe('done');
  });

  async function many(machines = ['alpha', 'beta', 'gamma', 'delta']) {
    const db = makeDb();
    for (const m of machines) {
      seed(db, { id: `s-${m}`, cwd: `/home/me/infra/${m}`, turns: [0, 1, 2].map((i) => [`What runs on ${m}? ${i}`, `Service ${i}.`] as [string, string]) });
    }
    const g = makeGenerator(db);
    await g.generator.generate();
    return g;
  }
  /** Three long turn facts and one session fact per session: more than one prompt holds. */
  const longLookup = (a: { within?: string[] }): SilicaLookup => {
    const [kind, sid] = (a.within?.[0] ?? '').split('/');
    if (kind === 'turns') return { facts: [0, 1, 2].map((i) => turnFact(sid, i, { value: `${sid} ${i} `.repeat(800) })) };
    return { facts: [sessionFact(sid, 'turns')] };
  };

  it('answers in parts when the records do not fit one prompt, then combines the parts, keeping the numbers', async () => {
    const { generator } = await many();
    const { deps: d, prompts } = deps(generator, {
      lookup: longLookup,
      expandQueries: false,
      model: (system, user) => {
        if (system === PARTIAL_SYSTEM) return user.includes('s-alpha') ? 'alpha runs the service [2].' : 'NOTHING';
        return 'alpha runs the service [2].\n\n<note>alpha is the build machine.</note>';
      },
    });
    const out = await runQuery('What runs on each machine?', THOROUGH, d);
    expect(out.facts).toHaveLength(16);
    const parts = prompts.filter((p) => p.system === PARTIAL_SYSTEM);
    expect(parts.length).toBeGreaterThan(1);
    expect(prompts.map((p) => p.system)).toEqual([...parts.map(() => PARTIAL_SYSTEM), COMBINE_SYSTEM]);
    // Every record in one part, by its own number.
    const shown = parts.flatMap((p) => [...p.user.matchAll(/^\[(\d+)\] \(/gm)].map((m) => Number(m[1])));
    expect(shown).toEqual(out.facts.map((f) => f.n));
    // The parts that found nothing are left out of the combine, and it is not shown the records.
    const combine = prompts.at(-1)!.user;
    expect(combine).toContain('Partial answers (1)');
    expect(combine).toContain('Part 1:\nalpha runs the service [2].');
    expect(combine).not.toMatch(/^\[\d+\] \(/m);
    expect(out).toMatchObject({ status: 'done', answer: 'alpha runs the service [2].', proposedNote: 'alpha is the build machine.' });
    expect(out.tokens).toEqual({ input: 100 * prompts.length, output: 20 * prompts.length });
    expect(out.latencyMs).toBe(5 * prompts.length);
    expect(out.facts.filter((f) => f.cited).map((f) => f.n)).toEqual([2]);
    expect(out.steps.find((s) => s.kind === 'answer')!.detail).toBe(`qwen3 · ${100 * prompts.length} in / ${20 * prompts.length} out · ${parts.length} parts combined`);
  });

  it('stops at the fact limit, saying how many sessions it did not read, and keeps the carried facts\' places', async () => {
    const db = makeDb();
    // 60 sessions of 3 turns: 4 facts each would pass 200 before the last session.
    for (let i = 0; i < 60; i++) seed(db, { id: `s-${String(i).padStart(2, '0')}`, turns: [0, 1, 2].map((k) => [`q${i} ${k}`, `a${i} ${k}`] as [string, string]) });
    const g = makeGenerator(db);
    await g.generator.generate();
    const perSession = (a: { within?: string[] }): SilicaLookup => {
      const [kind, sid] = (a.within?.[0] ?? '').split('/');
      return { facts: kind === 'turns' ? [0, 1, 2].map((i) => turnFact(sid, i)) : [sessionFact(sid, 'turns')] };
    };
    const carried = [{ ...(await runQuery('q', { ...ALL, sessions: ['s-00'] }, deps(g.generator, { lookup: perSession }).deps)).facts[0], key: 'turns/s-00/s-00-p9#turn', cited: true }];
    const { deps: d } = deps(g.generator, { lookup: perSession, thoroughSessions: 100, verify: (keys) => ({ facts: keys.map((key) => ({ key, title: 't', verdict: verified })) }) });
    const out = await runQuery('q', THOROUGH, d, () => {}, { carried });
    expect(out.facts).toHaveLength(MAX_THOROUGH_FACTS);
    expect(out.facts.at(-1)!.key).toBe('turns/s-00/s-00-p9#turn');
    const detail = out.steps.find((s) => s.kind === 'lookup')!.detail;
    // 199 places for the sessions: 49 whole sessions and 3 turns of the 50th, whose session fact had no place.
    expect(detail).toMatch(/^50 sessions read, 50 with facts · stopped at 200 facts: 10 sessions not read · 200 facts/);
    expect(detail).toContain('1 fact carried from the earlier answer');
  });

  it('combines parts too long for one combine in groups first', async () => {
    const { generator } = await many(Array.from({ length: 10 }, (_, k) => `m${k}`));
    const long = 'x'.repeat(25_000);
    const { deps: d, prompts } = deps(generator, {
      lookup: longLookup,
      expandQueries: false,
      model: (system, user) => (system === PARTIAL_SYSTEM ? `${long} [${/^\[(\d+)\]/m.exec(user)![1]}]` : user.includes('Part 2:') ? 'two parts [1].' : 'one part [1].'),
    });
    const out = await runQuery('What runs on each machine?', THOROUGH, d);
    const parts = prompts.filter((p) => p.system === PARTIAL_SYSTEM).length;
    const combines = prompts.filter((p) => p.system === COMBINE_SYSTEM);
    // Two parts of 25,000 fit one combine and three do not: the parts are combined in twos, then those.
    expect(parts).toBeGreaterThan(2);
    expect(combines).toHaveLength(Math.ceil(parts / 2) + 1);
    for (const c of combines) expect(c.user.length).toBeLessThan(MAX_RECORDS_CHARS);
    expect(combines.at(-1)!.user).not.toContain(long);
    expect(out.status).toBe('done');
    expect(out.tokens!.input).toBe(100 * prompts.length);
  });

  it('answers the ordinary way when one prompt holds the records', async () => {
    const { generator } = await setup();
    const { deps: d, prompts } = deps(generator, { lookup, expandQueries: false, model: () => 'Twice a week [1].' });
    const out = await runQuery('watering', THOROUGH, d);
    expect(prompts.map((p) => p.system)).toEqual([ANSWER_SYSTEM]);
    expect(out.steps.find((s) => s.kind === 'answer')!.detail).toBe('qwen3 · 100 in / 20 out');
  });

  it('answers a Thorough exchange again in parts, from the same facts', async () => {
    const { generator } = await many();
    const first = await runQuery('What runs on each machine?', THOROUGH, deps(generator, { lookup: longLookup }).deps);
    const { deps: d, prompts, lookups } = deps(generator, { model: (system) => (system === PARTIAL_SYSTEM ? 'NOTHING' : 'Nothing found.') });
    const out = await runReanswer('What runs on each machine?', first, d, () => {}, { thorough: true });
    expect(lookups).toEqual([]);
    expect(prompts.at(-1)!.system).toBe(COMBINE_SYSTEM);
    expect(prompts.at(-1)!.user).toContain('No part found anything');
    expect(out.answer).toBe('Nothing found.');
  });
});

describe('runReanswer', () => {
  it('runs the answer step alone, on the facts as they were checked, and calls no Silica tool', async () => {
    const { generator } = await setup();
    const first = await runQuery('Which runs nginx?', ALL, deps(generator, {
      lookup: (a) => ({ coverage: 'covered', facts: a.within?.[0] === 'turns/' ? [turnFact('s-garden', 0), turnFact('s-code', 0)] : [] }),
      model: (system) => (system.startsWith('You turn') ? '{}' : 'alpha [1].'),
    }).deps);
    const { deps: d, lookups, verifies, prompts } = deps(generator, { model: () => 'beta [2].' });
    let silica = 0;
    d.silica.tools = async () => { silica++; return []; };
    d.store.prepare = async () => { throw new Error('prepare must not run'); };
    const out = await runReanswer('Which runs nginx?', first, d, () => {}, { model: 'other-model', history: [] });
    expect([lookups.length, verifies.length, silica]).toEqual([0, 0, 0]);
    expect(steps(out)).toEqual([['answer', true]]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].model).toBe('other-model');
    expect(out).toMatchObject({ status: 'done', answer: 'beta [2].', queries: first.queries, coverage: 'covered' });
    expect(out.facts.map((f) => [f.key, f.verdict, f.cited])).toEqual(first.facts.map((f) => [f.key, f.verdict, f.n === 2]));
    // The source's own facts are not changed.
    expect(first.facts.map((f) => f.cited)).toEqual([true, false]);
  });

  it('fails without a model, or without facts', async () => {
    const { generator } = await setup();
    const source = { facts: [], queries: [], coverage: null, left: 0, missing: 0 };
    expect((await runReanswer('q', source, deps(generator).deps)).error).toMatch(/No model is set/);
    expect((await runReanswer('q', source, deps(generator, { model: () => 'x' }).deps)).error).toMatch(/no facts/);
  });
});

describe('mergeFacts', () => {
  it('stops at the limit and skips facts without a key', () => {
    const f = (k: string) => ({ key: k });
    expect(mergeFacts([[f('a'), {}, f('c')], [f('a'), f('b')]], 2).map((x) => x.key)).toEqual(['a', 'b']);
  });
});

describe('notes', () => {
  const noteFact: SilicaFact = {
    key: 'notes/n-machines#note', title: 'The machines are the sessions under ~/infra/.', value: 'The machines are the sessions under ~/infra/.',
    verdict: { level: 'attested', verified: false, detail: 'A person attested this fact until 2027-12-01.' },
  };
  async function withNotes() {
    const db = makeDb();
    seed(db, { id: 's-alpha', cwd: '/home/me/infra/alpha', turns: [['What runs here?', 'The build server.']] });
    const g = makeGenerator(db);
    g.where.notes = [{ id: 'n-machines', text: noteFact.value!, updatedAt: T0, queryId: 'q-1' }];
    await g.generator.generate();
    return g;
  }
  const lookup = (a: { within?: string[] }): SilicaLookup =>
    a.within?.[0] === 'notes/' ? { facts: [noteFact] } : a.within?.[0]?.startsWith('turns/') ? { facts: [turnFact('s-alpha', 0)] } : { facts: [] };

  it('searches the notes with the question, whatever the scope, and gives them to the plan and, first and marked, to the answer', async () => {
    const { generator } = await withNotes();
    const { deps: d, lookups, prompts } = deps(generator, {
      lookup,
      model: (system) => (system.startsWith('You turn') ? '{"queries": ["infra machines"]}' : 'Alpha is one [1], running the build [2].'),
    });
    d.noteOf = (concept) => (concept === 'notes/n-machines' ? { id: 'n-machines', expiresAt: T0 + 1000, queryId: 'q-1' } : null);
    const out = await runQuery('Which machines are there?', { ...ALL, sessions: ['s-alpha'] }, d);
    expect(lookups[0]).toEqual({ query: 'Which machines are there?', limit: NOTE_FACTS, within: ['notes/'] });
    expect(lookups.filter((l) => l.within?.[0] === 'notes/')).toHaveLength(1);
    expect(prompts[0].user).toContain('Notes the person gave earlier');
    expect(prompts[0].user).toContain('- The machines are the sessions under ~/infra/.');
    expect(prompts[1].user).toContain("[1] (NOTE (the person's own word, not checked against a record))\nThe machines are the sessions under ~/infra/.");
    expect(out.facts[0]).toMatchObject({ n: 1, kind: 'note', sessionId: null, cited: true, note: { id: 'n-machines', expiresAt: T0 + 1000, queryId: 'q-1' } });
    expect(out.facts[1]).toMatchObject({ n: 2, kind: 'turn', cited: true });
    // The note is not one of the scope's facts, nor counted as verified.
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toBe('1 fact · 1 verified · 1 note of yours');
  });

  it('searches no notes in a store that has none', async () => {
    const { generator } = await setup();
    const { deps: d, lookups } = deps(generator, { lookup });
    await runQuery('Which machines are there?', ALL, d);
    expect(lookups.some((l) => l.within?.[0] === 'notes/')).toBe(false);
  });

  it('answers without the notes, saying why, when they cannot be searched', async () => {
    const { generator } = await withNotes();
    const { deps: d } = deps(generator, {
      lookup: (a) => { if (a.within?.[0] === 'notes/') throw new Error('locked'); return lookup(a); },
    });
    const out = await runQuery('Which machines are there?', ALL, d);
    expect(out.status).toBe('done');
    expect(out.facts.map((f) => f.kind)).toEqual(['turn']);
    expect(out.steps.find((s) => s.kind === 'lookup')!.detail).toContain('your notes could not be searched (locked)');
  });

  it('keeps a note the answer proposes beside it, never in it', async () => {
    const { generator } = await withNotes();
    const { deps: d } = deps(generator, {
      lookup,
      expandQueries: false,
      model: () => 'Alpha runs the build [2].\n\n<note>Beta was retired in March.</note>',
    });
    const out = await runQuery('Beta was retired in March; which machines are left?', ALL, d);
    expect(out.answer).toBe('Alpha runs the build [2].');
    expect(out.proposedNote).toBe('Beta was retired in March.');
    expect(out).not.toHaveProperty('noteState');
    // Answered again, the same question proposes nothing: its card is the first exchange's.
    const again = await runReanswer('Beta was retired in March; which machines are left?', out, d);
    expect(again.answer).toBe('Alpha runs the build [2].');
    expect(again.proposedNote).toBeNull();
  });
});

describe('carriable', () => {
  it('carries the cited facts but never a note, so the notes numbered first do not take the turns\' places', () => {
    const f = (n: number, kind: KnowledgeFact['kind'], cited = true) => ({ n, kind, cited, key: `${kind}/${n}` }) as KnowledgeFact;
    const facts = [f(1, 'note'), f(2, 'note'), f(3, 'turn', false), f(4, 'turn'), f(5, 'session'), f(6, 'turn'), f(7, 'turn'), f(8, 'turn')];
    expect(carriable(facts).map((x) => x.n)).toEqual([4, 5, 6, 7]);
  });
});
