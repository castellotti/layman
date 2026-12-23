import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AnalysisConfigSchema } from '../config/schema.js';
import { MAX_RUNNING, parseScope, registerKnowledgeRoutes, type KnowledgeMessage, type KnowledgeQueryMessage, type KnowledgeStoreMessage } from './routes.js';
import { modelState } from '../analysis/engine.js';
import { QueryStore, type KnowledgeQuery } from './queries.js';
import { ActivityReader } from './activity.js';
import { emptyOutcome } from './pipeline.js';
import type { SilicaProbe } from './silica-client.js';
import type { SilicaLookup } from './silica-types.js';
import { makeDb, makeGenerator, seed } from './testing.js';

let app: FastifyInstance;
afterEach(() => app?.close());

function setup(enabled = true) {
  const db = makeDb();
  seed(db, { id: 's-garden', turns: [['Water?', 'Weekly.'], ['Mulch?', 'Straw.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix it', 'Done.']] });
  const g = makeGenerator(db);
  const all: KnowledgeMessage[] = [];
  const frames: KnowledgeStoreMessage[] = [];
  const queryFrames: KnowledgeQueryMessage[] = [];
  const state = {
    enabled, now: 1_000_000, probes: 0, probe: { reachable: true, within: true, layman: true, error: null } as SilicaProbe,
    /** The probe waits on this when set. */
    probeUntil: null as Promise<void> | null,
  };
  /** Lookups wait on this when set, so a test can hold questions running. */
  const hold: { until: Promise<void> | null } = { until: null };
  const queries = new QueryStore(db);
  app = Fastify();
  registerKnowledgeRoutes(app, {
    enabled: () => state.enabled,
    generator: g.generator,
    analysis: () => AnalysisConfigSchema.parse({ provider: 'openai-compatible', model: 'qwen3', endpoint: 'http://localhost:11434/v1' }),
    broadcast: (m) => {
      all.push(m);
      if (m.type === 'knowledge:store') frames.push(m);
      else queryFrames.push(m);
    },
    showPath: (p) => p.replace(g.root, '~/data'),
    hostPath: (p) => p.replace(g.root, '/home/me/data'),
    recordedHarnesses: () => ({ pi: 1, 'claude-code': 1 }),
    silica: {
      url: () => 'http://127.0.0.1:8787/mcp',
      probe: async () => {
        state.probes++;
        if (state.probeUntil) await state.probeUntil;
        return state.probe;
      },
    },
    queries,
    activity: new ActivityReader(db),
    filterText: (text) => text.replace(/hunter2/g, '[REDACTED]'),
    pipeline: () => ({
      store: { prepare: (s) => g.generator.prepare(s), repair: (f) => g.generator.repair(f) },
      silica: {
        lookup: async (a): Promise<SilicaLookup> => {
          if (hold.until) await hold.until;
          return { facts: a.within?.[0]?.startsWith('turns') ? [{ key: 'turns/s-code/s-code-p0#turn', title: 'Fix it', value: 'Done.', verdict: { level: 're-derived', verified: true } }] : [] };
        },
        tools: async () => [{ name: 'silica_lookup', inputSchema: { properties: { within: {} } } }],
      },
      model: () => null,
      settings: () => ({ facts: 8, maxAnswerTokens: 1200, expandQueries: true }),
      startCommand: () => 'silica mcp --http',
    }),
    now: () => state.now,
  });
  /** Resolves with the closing frame of the running operation. */
  const ended = () => new Promise<KnowledgeStoreMessage>((resolve) => {
    const poll = () => {
      const end = frames.find((f) => f.running === null && (f.result || f.error));
      if (end) resolve(end);
      else setTimeout(poll, 5);
    };
    poll();
  });
  /** Resolves with a question's last frame, once it has ended. */
  const answered = (id: string) => new Promise<KnowledgeQueryMessage['query']>((resolve) => {
    const poll = () => {
      const end = queryFrames.find((f) => f.query.id === id && f.query.status !== 'running');
      if (end) resolve(end.query);
      else setTimeout(poll, 5);
    };
    poll();
  });
  const generated = async () => {
    await app.inject({ method: 'POST', url: '/api/knowledge/store/generate' });
    await ended();
  };
  const ask = (question: string, scope: object = { sessions: null, from: null, to: null }) =>
    app.inject({ method: 'POST', url: '/api/knowledge/queries', payload: { question, scope } });
  return { ...g, db, all, frames, queryFrames, state, hold, queries, ended, answered, generated, ask };
}

describe('knowledge routes', () => {
  it('answer 404 on every route while Silica is off, checked per request', async () => {
    const { state } = setup(false);
    for (const [method, url] of [
      ['GET', '/api/knowledge/status'],
      ['POST', '/api/knowledge/store/generate'],
      ['POST', '/api/knowledge/store/update'],
      ['POST', '/api/knowledge/store/remove'],
      ['POST', '/api/knowledge/scope'],
      ['POST', '/api/knowledge/queries'],
      ['GET', '/api/knowledge/queries'],
      ['GET', '/api/knowledge/queries/abc'],
      ['DELETE', '/api/knowledge/queries/abc'],
      ['DELETE', '/api/knowledge/queries'],
      ['GET', '/api/knowledge/activity'],
      ['POST', '/api/knowledge/activity'],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(404);
    }
    state.enabled = true;
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/status' })).statusCode).toBe(200);
  });

  it('status: no store yet, the folder as the host names it, and the model', async () => {
    setup();
    const res = await app.inject({ method: 'GET', url: '/api/knowledge/status' });
    expect(res.json()).toMatchObject({
      store: { dir: '~/data/silica/store', exists: false, foreign: false, sessions: 0, running: null },
      silica: {
        url: 'http://127.0.0.1:8787/mcp', reachable: true, within: true, layman: true, error: null,
        start: 'silica mcp --http --max-output 2000000 --config ~/data/silica/silica.config.yaml',
      },
      model: { configured: true, name: 'qwen3 (openai-compatible)' },
      harnesses: { pi: 1, 'claude-code': 1 },
      deployment: '~/data/silica/silica.config.yaml',
      inSession: { store: '/home/me/data/silica/store', deployment: '/home/me/data/silica/silica.config.yaml' },
    });
  });

  it('generate answers 202, reports progress, and ends with its result', async () => {
    const { frames, ended } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/knowledge/store/generate' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ started: true });
    const end = await ended();
    expect(end).toMatchObject({ op: 'generate', result: { sessions: 2 } });
    expect(frames.some((f) => f.running?.op === 'generate')).toBe(true);
    const status = (await app.inject({ method: 'GET', url: '/api/knowledge/status' })).json();
    expect(status.store).toMatchObject({ exists: true, sessions: 2, turns: 3, behind: 0 });
  });

  it('update with no store generates, and its end says so', async () => {
    const { ended } = setup();
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/store/update' })).statusCode).toBe(202);
    expect(await ended()).toMatchObject({ op: 'generate', result: { sessions: 2 } });
  });

  it('answers 409 to a second operation while one runs', async () => {
    const { ended } = setup();
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/store/generate' })).statusCode).toBe(202);
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/store/update' })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/store/remove' })).statusCode).toBe(409);
    await ended();
  });

  it('refuses a folder that holds something else, and Remove leaves it alone', async () => {
    const { dir } = setup();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mine.txt'), 'mine');
    const gen = await app.inject({ method: 'POST', url: '/api/knowledge/store/generate' });
    expect(gen.statusCode).toBe(400);
    expect(gen.json().error).toMatch(/not a Layman knowledge store/);
    const rm = await app.inject({ method: 'POST', url: '/api/knowledge/store/remove' });
    expect(rm.statusCode).toBe(400);
    expect(readdirSync(dir)).toEqual(['mine.txt']);
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/status' })).json().store.foreign).toBe(true);
  });

  it('remove deletes a store and says so', async () => {
    const { ended, frames } = setup();
    await app.inject({ method: 'POST', url: '/api/knowledge/store/generate' });
    await ended();
    const res = await app.inject({ method: 'POST', url: '/api/knowledge/store/remove' });
    expect(res.json()).toEqual({ removed: true });
    expect(frames[frames.length - 1]).toEqual({ type: 'knowledge:store', running: null });
  });
});

describe('the Silica probe in the status', () => {
  it('is reused for 10 s, and asked again with ?probe=1', async () => {
    const { state } = setup();
    const status = () => app.inject({ method: 'GET', url: '/api/knowledge/status' });
    await status();
    await status();
    expect(state.probes).toBe(1);
    state.probe = { reachable: false, within: false, layman: false, error: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' };
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/status?probe=1' })).json().silica)
      .toMatchObject({ reachable: false, error: 'Silica is not reachable at http://127.0.0.1:8787/mcp.' });
    expect(state.probes).toBe(2);
    state.now += 10_001;
    await status();
    expect(state.probes).toBe(3);
  });

  it('is asked once for status calls that overlap, and kept while the store is being written', async () => {
    const { state, generator } = setup();
    let release = () => {};
    state.probeUntil = new Promise((r) => { release = r; });
    const status = () => app.inject({ method: 'GET', url: '/api/knowledge/status' });
    const waiting = [status(), status(), status()];
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all(waiting);
    expect(state.probes).toBe(1);
    state.probeUntil = null;
    state.now += 10_001;
    void app.inject({ method: 'POST', url: '/api/knowledge/store/generate' });
    await new Promise((r) => setTimeout(r, 0));
    expect(generator.busy).toBe(true);
    await status();
    expect(state.probes).toBe(1);
  });
});

describe('scope', () => {
  it('needs a store, then counts what a scope holds', async () => {
    const { generated } = setup();
    const scope = (payload: object) => app.inject({ method: 'POST', url: '/api/knowledge/scope', payload });
    expect((await scope({ sessions: null })).statusCode).toBe(409);
    await generated();
    expect((await scope({ sessions: null, from: null, to: null })).json()).toEqual({ sessions: 2, turns: 3, behind: 0, missing: 0, prefixes: 1, tooWide: false, outdated: false });
    expect((await scope({ sessions: ['s-code', 'nope'] })).json()).toMatchObject({ sessions: 1, turns: 1, missing: 1, prefixes: 1 });
    expect((await scope({ sessions: 'all' })).statusCode).toBe(400);
  });

  it('reads a scope strictly', () => {
    expect(parseScope({})).toEqual({ sessions: null, from: null, to: null, interim: false, tools: false });
    expect(parseScope({ sessions: ['a'], from: 1, to: 2, interim: true, tools: 'yes' })).toEqual({ sessions: ['a'], from: 1, to: 2, interim: true, tools: false });
    for (const bad of [null, 'x', { sessions: [''] }, { sessions: [1] }, { from: -1 }, { from: 'today' }, { from: 5, to: 4 }]) {
      expect(typeof parseScope(bad)).toBe('string');
    }
  });
});

describe('questions', () => {
  it('needs a question and a store', async () => {
    const { ask } = setup();
    expect((await ask('  ')).statusCode).toBe(400);
    expect((await ask('q', { sessions: 7 })).statusCode).toBe(400);
    const none = await ask('Water?');
    expect([none.statusCode, none.json().error]).toEqual([409, 'Generate the store first (Settings → Extensions → Silica).']);
  });

  it('answers 202 with an id, reports the question as it runs, and keeps it, filtered', async () => {
    const { generated, ask, answered, queryFrames } = setup();
    await generated();
    const res = await ask('Did we fix it? password hunter2');
    expect(res.statusCode).toBe(202);
    const { id } = res.json();
    const done = await answered(id);
    expect(done).toMatchObject({ id, status: 'done', question: 'Did we fix it? password [REDACTED]', answer: null });
    expect(done.facts.map((f) => f.key)).toEqual(['turns/s-code/s-code-p0#turn']);
    expect(done.steps.map((s) => s.kind)).toEqual(['prepare', 'lookup', 'repair']);
    expect(queryFrames[0].query.status).toBe('running');
    // Kept, and readable by an id prefix of 8 or more.
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/queries/${id}` })).json()).toEqual(done);
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/queries/${id.slice(0, 8)}` })).json().id).toBe(id);
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/queries/nope' })).statusCode).toBe(404);
  });

  it('lists newest first without the trace, deletes one, and deletes all', async () => {
    const { generated, ask, answered, state } = setup();
    await generated();
    const first = (await ask('First?')).json().id;
    await answered(first);
    state.now += 1000;
    const second = (await ask('Second?')).json().id;
    await answered(second);
    const list = (await app.inject({ method: 'GET', url: '/api/knowledge/queries' })).json().queries;
    expect(list.map((q: { question: string }) => q.question)).toEqual(['Second?', 'First?']);
    expect(list[0].steps).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/queries?before=${second}` })).json().queries.map((q: { id: string }) => q.id)).toEqual([first]);
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/queries?before=nope' })).statusCode).toBe(404);
    // Deleted by a prefix, as it is read.
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/queries/${first.slice(0, 8)}` })).json()).toEqual({ deleted: 1 });
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/queries/${first}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/knowledge/queries' })).json()).toEqual({ deleted: 1 });
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/queries' })).json().queries).toEqual([]);
  });

  it(`runs at most ${MAX_RUNNING} at once, and a running one is not deleted`, async () => {
    const { generated, ask, answered, hold } = setup();
    await generated();
    let release = () => {};
    hold.until = new Promise((r) => { release = r; });
    const ids = [];
    for (let i = 0; i < MAX_RUNNING; i++) ids.push((await ask(`Q${i}?`)).json().id);
    expect((await ask('One more?')).statusCode).toBe(429);
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/queries/${ids[0]}` })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: '/api/knowledge/queries' })).json()).toEqual({ deleted: 0 });
    hold.until = null;
    release();
    for (const id of ids) expect((await answered(id)).status).toBe('done');
    expect((await ask('Now?')).statusCode).toBe(202);
  });
});

describe('a question whose record cannot be kept', () => {
  it('still ends, with its frames, and the server goes on', async () => {
    const { generated, ask, answered, queries } = setup();
    await generated();
    const id = (await ask('First?')).json().id;
    await answered(id);
    const save = queries.save.bind(queries);
    // The first write (create) goes through; every later one fails, as a disk that fills mid-run.
    let writes = 0;
    queries.save = (q) => { if (writes++ > 0) throw new Error('SQLITE_FULL'); save(q); };
    const next = (await ask('Second?')).json().id;
    expect((await answered(next)).status).toBe('done');
    queries.save = save;
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/status' })).statusCode).toBe(200);
  });
});

describe('kept questions', () => {
  const kept = (id: string, askedAt: number, status: KnowledgeQuery['status'] = 'done'): KnowledgeQuery => ({
    id, askedAt, question: id, scope: { sessions: null, from: null, to: null, interim: false, tools: false }, ...emptyOutcome(), status,
  });

  it('pages by the last id, without skipping questions asked in the same millisecond', () => {
    const store = new QueryStore(makeDb());
    for (const [id, at] of [['a-0000001', 1], ['b-0000002', 2], ['c-0000003', 2], ['d-0000004', 3]] as const) store.create(kept(id, at));
    const ids = (before: string | null) => store.list(2, before)?.map((r) => r.id);
    expect(ids(null)).toEqual(['d-0000004', 'c-0000003']);
    expect(ids('c-0000003')).toEqual(['b-0000002', 'a-0000001']);
    expect(ids('a-0000001')).toEqual([]);
    expect(store.list(2, 'z-gone')).toBeUndefined();
  });

  it('keeps at most 500, and marks those a restart cut short as failed', () => {
    const db = makeDb();
    const store = new QueryStore(db);
    for (let i = 0; i < 502; i++) store.create(kept(`query-${String(i).padStart(4, '0')}`, i, i === 501 ? 'running' : 'done'));
    expect(store.list(1000, null)).toHaveLength(500);
    expect(store.get('query-0000')).toBeNull();
    expect(store.failRunning('Layman restarted.')).toBe(1);
    expect(store.get('query-0501')).toMatchObject({ status: 'failed', error: 'Layman restarted.' });
    // Prefixes: shorter than 8 never match; one that fits several is ambiguous; one that fits one finds it.
    expect(store.find('query-0')).toBeNull();
    expect(store.find('query-04')).toMatchObject({ ambiguous: expect.any(Array) });
    expect(store.find('query-0501')).toMatchObject({ id: 'query-0501' });
  });
});

describe('activity', () => {
  it('merges the questions and the sessions\' Silica calls, narrowed by the query string', async () => {
    const { db, queries } = setup();
    const call = db.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, ?, 'tool_call_completed', ?, 'pi', ?)");
    call.run('e-look', 's-garden', 5_000, JSON.stringify({ toolName: 'silica_lookup', toolInput: { query: 'water' } }));
    call.run('e-code', 's-code', 6_000, JSON.stringify({ toolName: 'silica_status', toolInput: {} }));
    queries.create({ id: 'q-all-0001', askedAt: 7_000, question: 'Water?', scope: { sessions: null, from: null, to: null, interim: false, tools: false }, ...emptyOutcome(), status: 'done' });
    const ids = async (qs: string) => ((await app.inject({ method: 'GET', url: `/api/knowledge/activity${qs}` })).json() as { rows: Array<{ id: string }> }).rows.map((r) => r.id);
    expect(await ids('')).toEqual(['q-all-0001', 'e-code', 'e-look']);
    expect(await ids('?sessions=s-garden')).toEqual(['q-all-0001', 'e-look']);
    expect(await ids('?from=5500&to=7000')).toEqual(['q-all-0001', 'e-code']);
    expect(await ids('?limit=1')).toEqual(['q-all-0001']);
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/activity?from=9&to=1' })).statusCode).toBe(400);

    // POST takes the scope in the body (a list too long for a query string), with the same answers.
    const post = async (payload: object) => (await app.inject({ method: 'POST', url: '/api/knowledge/activity', payload }));
    const many = [...Array.from({ length: 600 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`), 's-garden'];
    expect(((await post({ sessions: many, from: null, to: null })).json() as { rows: Array<{ id: string }> }).rows.map((r) => r.id)).toEqual(['q-all-0001', 'e-look']);
    expect(((await post({ sessions: null, limit: 1 })).json() as { rows: Array<{ id: string }> }).rows.map((r) => r.id)).toEqual(['q-all-0001']);
    expect((await post({ from: 9, to: 1 })).statusCode).toBe(400);
  });
});

describe('modelState', () => {
  const parse = (v: object) => AnalysisConfigSchema.parse(v);
  it('needs a key for Anthropic and OpenAI, from Settings or the environment', () => {
    expect(modelState(parse({ provider: 'anthropic', model: 'sonnet' }), {})).toEqual({ configured: false, name: '' });
    expect(modelState(parse({ provider: 'anthropic', model: 'sonnet' }), { ANTHROPIC_API_KEY: 'k' })).toEqual({ configured: true, name: 'sonnet (anthropic)' });
    expect(modelState(parse({ provider: 'openai', model: 'gpt', apiKey: 'k' }), {}).configured).toBe(true);
    // The providers also read LAYMAN_API_KEY.
    expect(modelState(parse({ provider: 'openai', model: 'gpt' }), { LAYMAN_API_KEY: 'k' }).configured).toBe(true);
  });

  it('needs an endpoint for a compatible server or LiteLLM, and a model always', () => {
    expect(modelState(parse({ provider: 'litellm', model: 'm' }), {}).configured).toBe(false);
    expect(modelState(parse({ provider: 'litellm', model: 'm', endpoint: 'http://x' }), {}).configured).toBe(true);
    expect(modelState(parse({ provider: 'openai-compatible', model: ' ', endpoint: 'http://x' }), {}).configured).toBe(false);
  });
});
