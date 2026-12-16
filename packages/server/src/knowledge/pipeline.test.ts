import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Completion } from '../analysis/engine.js';
import { SESSION_FACTS, mergeFacts, runQuery, type PipelineDeps, type QueryOutcome } from './pipeline.js';
import { MAX_RECORDS_CHARS } from './prompts.js';
import type { KnowledgeScope } from './scope.js';
import { SilicaError, TOO_OLD } from './silica-client.js';
import type { SilicaFact, SilicaLookup } from './silica-types.js';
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

interface Fakes {
  /** Answers a lookup; by default by its `within`: turns get `turns`, sessions get `sessions`. */
  lookup?: (args: { query: string; limit: number; within?: string[] }) => SilicaLookup | Promise<SilicaLookup>;
  within?: boolean;
  model?: (system: string, user: string) => string | Promise<string>;
  expandQueries?: boolean;
}

function deps(generator: Awaited<ReturnType<typeof setup>>['generator'], fakes: Fakes = {}) {
  const lookups: Array<{ query: string; limit: number; within?: string[] }> = [];
  const prompts: Array<{ system: string; user: string; maxTokens: number }> = [];
  const d: PipelineDeps = {
    store: { prepare: (s) => generator.prepare(s), repair: (f) => generator.repair(f) },
    silica: {
      lookup: async (args) => {
        lookups.push(args);
        return fakes.lookup ? fakes.lookup(args) : { facts: [] };
      },
      tools: async () => [{ name: 'silica_lookup', inputSchema: { properties: { query: {}, ...(fakes.within === false ? {} : { within: {} }) } } }],
    },
    model: () =>
      fakes.model
        ? {
            complete: async (system, user, options): Promise<Completion> => {
              prompts.push({ system, user, maxTokens: options.maxTokens });
              return { text: await fakes.model!(system, user), tokens: { input: 100, output: 20 }, latencyMs: 5, model: 'qwen3' };
            },
          }
        : null,
    settings: () => ({ facts: 8, maxAnswerTokens: 1200, expandQueries: fakes.expandQueries ?? true }),
    startCommand: () => 'silica mcp --http --config /data/silica/silica.config.yaml',
    now: () => T0,
  };
  return { deps: d, lookups, prompts };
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

describe('mergeFacts', () => {
  it('stops at the limit and skips facts without a key', () => {
    const f = (k: string) => ({ key: k });
    expect(mergeFacts([[f('a'), {}, f('c')], [f('a'), f('b')]], 2).map((x) => x.key)).toEqual(['a', 'b']);
  });
});
