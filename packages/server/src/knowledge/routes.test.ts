import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AnalysisConfigSchema } from '../config/schema.js';
import { MAX_RUNNING, parseScope, registerKnowledgeRoutes, type KnowledgeMessage, type KnowledgeNotesMessage, type KnowledgeQueryMessage, type KnowledgeStoreMessage } from './routes.js';
import { modelState } from '../analysis/engine.js';
import { QueryStore, type KnowledgeQuery } from './queries.js';
import { DAY_MS, MAX_NOTES, NoteStore } from './notes.js';
import BetterSqlite3 from 'better-sqlite3';
import { applyKnowledgeMigration, applyKnowledgeThreadMigration, type Database } from '../db/database.js';
import { ActivityReader } from './activity.js';
import { emptyOutcome } from './pipeline.js';
import type { SilicaProbe } from './silica-client.js';
import type { SilicaLookup } from './silica-types.js';
import { makeDb, makeGenerator, seed } from './testing.js';

let app: FastifyInstance;
/** What the last `setup()`'s routes want called after a Settings change. */
let configChanged: () => void = () => {};
afterEach(() => app?.close());

function setup(enabled = true) {
  const db = makeDb();
  seed(db, { id: 's-garden', turns: [['Water?', 'Weekly.'], ['Mulch?', 'Straw.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix it', 'Done.']] });
  const g = makeGenerator(db);
  const all: KnowledgeMessage[] = [];
  const frames: KnowledgeStoreMessage[] = [];
  const queryFrames: KnowledgeQueryMessage[] = [];
  const noteFrames: KnowledgeNotesMessage[] = [];
  const state = {
    enabled, now: 1_000_000, noteDays: 365, probes: 0, probe: { reachable: true, within: true, layman: true, error: null } as SilicaProbe,
    /** The probe waits on this when set. */
    probeUntil: null as Promise<void> | null,
    /** A model answers when set; what it was asked is kept. */
    model: false,
    /** The answer the model gives, when set (else a fixed one citing [1]). */
    answer: null as string | null,
    /** Whether Settings → Models names a model (`modelState`). */
    configured: true,
    prompts: [] as Array<{ user: string; model?: string }>,
    /** Silica tool calls, by tool. */
    calls: { lookup: 0, tools: 0, verify: 0 },
    /** `silica.thoroughSessions`. */
    thoroughSessions: 40,
  };
  /** Lookups wait on this when set, so a test can hold questions running. */
  const hold: { until: Promise<void> | null } = { until: null };
  const queries = new QueryStore(db);
  app = Fastify();
  configChanged = registerKnowledgeRoutes(app, {
    enabled: () => state.enabled,
    generator: g.generator,
    analysis: () => AnalysisConfigSchema.parse({ provider: 'openai-compatible', model: state.configured ? 'qwen3' : '', endpoint: 'http://localhost:11434/v1' }),
    broadcast: (m) => {
      all.push(m);
      if (m.type === 'knowledge:store') frames.push(m);
      else if (m.type === 'knowledge:notes') noteFrames.push(m);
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
    notes: new NoteStore(db, () => state.now),
    noteDays: () => state.noteDays,
    activity: new ActivityReader(db),
    filterText: (text) => text.replace(/hunter2/g, '[REDACTED]'),
    pipeline: () => ({
      store: { prepare: (s) => g.generator.prepare(s), repair: (f) => g.generator.repair(f) },
      silica: {
        lookup: async (a): Promise<SilicaLookup> => {
          state.calls.lookup++;
          if (hold.until) await hold.until;
          return { facts: a.within?.[0]?.startsWith('turns') ? [{ key: 'turns/s-code/s-code-p0#turn', title: 'Fix it', value: 'Done.', verdict: { level: 're-derived', verified: true } }] : [] };
        },
        // The service here does not take `queries`, so the pipeline never calls this.
        lookupMany: async () => { throw new Error('lookupMany: not offered'); },
        tools: async () => {
          state.calls.tools++;
          return [{ name: 'silica_lookup', inputSchema: { properties: { within: {} } } }];
        },
        verify: async (keys) => {
          state.calls.verify++;
          return { facts: keys.map((key) => ({ key, title: 'Fix it', verdict: { level: 'unchanged', verified: true }, ok: true })) };
        },
      },
      model: () => (state.model
        ? {
            complete: async (_system, user, options) => {
              state.prompts.push({ user, ...(options.model ? { model: options.model } : {}) });
              return { text: user.startsWith('Earlier') || user.includes('Records:') ? state.answer ?? 'It was fixed [1].' : '{}', tokens: { input: 10, output: 5 }, latencyMs: 3, model: options.model || 'qwen3' };
            },
          }
        : null),
      settings: () => ({ facts: 8, maxAnswerTokens: 1200, expandQueries: true, thoroughSessions: state.thoroughSessions }),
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
  const ask = (question: string, scope: object = { sessions: null, from: null, to: null }, extra: object = {}) =>
    app.inject({ method: 'POST', url: '/api/knowledge/queries', payload: { question, scope, ...extra } });
  return { ...g, db, all, frames, queryFrames, noteFrames, state, hold, queries, ended, answered, generated, ask };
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
      ['POST', '/api/knowledge/queries/abc/reanswer'],
      ['GET', '/api/knowledge/threads/abc'],
      ['DELETE', '/api/knowledge/threads/abc'],
      ['GET', '/api/knowledge/activity'],
      ['POST', '/api/knowledge/activity'],
      ['GET', '/api/knowledge/notes'],
      ['POST', '/api/knowledge/notes'],
      ['PUT', '/api/knowledge/notes/abc'],
      ['DELETE', '/api/knowledge/notes/abc'],
      ['PUT', '/api/knowledge/queries/abc/note'],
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
    expect(parseScope({})).toEqual({ sessions: null, from: null, to: null, interim: false, tools: false, thorough: false });
    expect(parseScope({ sessions: ['a'], from: 1, to: 2, interim: true, tools: 'yes', thorough: true })).toEqual({ sessions: ['a'], from: 1, to: 2, interim: true, tools: false, thorough: true });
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

  it('refuses a Thorough question whose scope reaches more sessions than the setting, before anything runs', async () => {
    const { generated, ask, answered, state } = setup();
    await generated();
    state.thoroughSessions = 1;
    const over = await ask('Water?', { sessions: null, from: null, to: null, thorough: true });
    expect([over.statusCode, over.json().error]).toEqual([400, 'Thorough reads each session in turn: narrow the scope to 1 session or fewer.']);
    expect(state.calls).toEqual({ lookup: 0, tools: 0, verify: 0 });
    // The same scope without Thorough, and a Thorough one within the setting, are asked.
    expect((await ask('Water?')).statusCode).toBe(202);
    const one = await ask('Water?', { sessions: ['s-code'], from: null, to: null, thorough: true });
    expect(one.statusCode).toBe(202);
    const done = await answered(one.json().id);
    expect(done.scope.thorough).toBe(true);
    expect(done.steps.find((s) => s.kind === 'lookup')!.detail).toMatch(/^1 session read, 1 with facts · 1 fact/);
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

describe('conversations', () => {
  const ALL_TIME = { sessions: null, from: null, to: null };

  it('a follow-up joins its parent\'s thread, carries the conversation and the cited facts, and asks the model chosen', async () => {
    const { generated, ask, answered, state } = setup();
    state.model = true;
    await generated();
    const first = (await ask('Did we fix the build?')).json().id;
    const one = await answered(first);
    expect(one).toMatchObject({ threadId: first, parentId: null, reanswerOf: null, modelChoice: '', answer: 'It was fixed [1].' });
    expect(one.facts[0].cited).toBe(true);
    state.now += 1000;
    state.prompts = [];
    const res = await ask('And when?', ALL_TIME, { parent: first.slice(0, 8), model: 'other-model' });
    expect(res.statusCode).toBe(202);
    const two = await answered(res.json().id);
    expect(two).toMatchObject({ threadId: first, parentId: first, reanswerOf: null, modelChoice: 'other-model', model: 'other-model' });
    expect(state.prompts.every((p) => p.model === 'other-model')).toBe(true);
    expect(state.prompts[0].user).toContain('Earlier question 1: Did we fix the build?');
    expect(state.prompts.at(-1)!.user).toContain('Earlier answer 1: It was fixed [1].');
    // The parent's cited fact was found again by the lookup, so it was not checked again.
    expect(state.calls.verify).toBe(0);
    expect(two.facts.map((f) => f.key)).toEqual(['turns/s-code/s-code-p0#turn']);
  });

  it('refuses a parent that is unknown, running or in a full thread, and a model that is not a name', async () => {
    const { generated, ask, answered, hold, queries } = setup();
    await generated();
    expect((await ask('q', ALL_TIME, { parent: 'nope-nope-nope' })).statusCode).toBe(404);
    expect((await ask('q', ALL_TIME, { parent: 7 })).statusCode).toBe(400);
    expect((await ask('q', ALL_TIME, { model: 'm'.repeat(201) })).statusCode).toBe(400);
    let release = () => {};
    hold.until = new Promise((r) => { release = r; });
    const running = (await ask('Still going?')).json().id;
    expect((await ask('q', ALL_TIME, { parent: running })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/knowledge/queries/${running}/reanswer`, payload: {} })).statusCode).toBe(409);
    hold.until = null;
    release();
    await answered(running);
    for (let i = 1; i < 20; i++) {
      queries.create({ ...(queries.get(running) as KnowledgeQuery), id: `full-${String(i).padStart(4, '0')}`, askedAt: i, parentId: running });
    }
    const refused = await ask('One more?', ALL_TIME, { parent: running });
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'A conversation holds at most 20 exchanges. Start a new question.']);
  });

  it('a re-answer answers from the same checked facts, in the same thread, and calls no Silica tool', async () => {
    const { generated, ask, answered, state } = setup();
    state.model = true;
    await generated();
    const first = (await ask('Did we fix the build?')).json().id;
    const one = await answered(first);
    state.calls = { lookup: 0, tools: 0, verify: 0 };
    state.prompts = [];
    state.now += 1000;
    const res = await app.inject({ method: 'POST', url: `/api/knowledge/queries/${first}/reanswer`, payload: { model: 'other-model' } });
    expect(res.statusCode).toBe(202);
    const again = await answered(res.json().id);
    expect(state.calls).toEqual({ lookup: 0, tools: 0, verify: 0 });
    expect(again).toMatchObject({
      question: one.question, scope: one.scope, threadId: first, parentId: null, reanswerOf: first, modelChoice: 'other-model',
      model: 'other-model', status: 'done', queries: one.queries,
    });
    expect(again.steps.map((s) => s.kind)).toEqual(['answer']);
    expect(again.facts.map((f) => [f.key, f.verdict])).toEqual(one.facts.map((f) => [f.key, f.verdict]));
    expect(state.prompts.map((p) => p.model)).toEqual(['other-model']);
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/queries/nope-nope-nope/reanswer', payload: {} })).statusCode).toBe(404);
    // Without a model there is nothing to run: refused, and nothing kept.
    state.configured = false;
    const none = await app.inject({ method: 'POST', url: `/api/knowledge/queries/${first}/reanswer`, payload: {} });
    expect([none.statusCode, none.json().error]).toEqual([409, 'No model is set (Settings → Models).']);
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/threads/${first}` })).json().exchanges).toHaveLength(2);
  });

  it('refuses to re-answer an exchange without facts', async () => {
    const { generated, ask, answered } = setup();
    await generated();
    const id = (await ask('q', { sessions: null, from: 4_000_000_000_000, to: null })).json().id;
    expect((await answered(id)).facts).toEqual([]);
    expect((await app.inject({ method: 'POST', url: `/api/knowledge/queries/${id}/reanswer`, payload: {} })).statusCode).toBe(409);
  });

  it('lists threads, reads one by any exchange, and deletes an exchange or a whole thread', async () => {
    const { generated, ask, answered, state } = setup();
    await generated();
    const first = (await ask('First?')).json().id;
    await answered(first);
    state.now += 1000;
    const other = (await ask('Another?')).json().id;
    await answered(other);
    state.now += 1000;
    const second = (await ask('Second?', ALL_TIME, { parent: first })).json().id;
    await answered(second);
    const list = (await app.inject({ method: 'GET', url: '/api/knowledge/queries' })).json().queries;
    expect(list.map((t: { question: string; exchanges: number; lastId: string }) => [t.question, t.exchanges, t.lastId]))
      .toEqual([['First?', 2, second], ['Another?', 1, other]]);
    const thread = (await app.inject({ method: 'GET', url: `/api/knowledge/threads/${second.slice(0, 8)}` })).json();
    expect(thread.threadId).toBe(first);
    expect(thread.exchanges.map((q: { id: string }) => q.id)).toEqual([first, second]);
    expect(thread.exchanges[0].steps).toBeUndefined();
    // One exchange deleted, the rest kept; the thread still reads by any exchange and by its own id.
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/queries/${first}` })).json()).toEqual({ deleted: 1 });
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/threads/${second}` })).json().exchanges.map((q: { id: string }) => q.id)).toEqual([second]);
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/threads/${first}` })).json()).toMatchObject({ threadId: first, exchanges: [{ id: second }] });
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/threads/${first}` })).json()).toEqual({ deleted: 1 });
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/queries' })).json().queries.map((t: { id: string }) => t.id)).toEqual([other]);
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
  it('reads a question kept before threads as a thread of its own (migration 9)', () => {
    const db = new BetterSqlite3(':memory:') as unknown as Database;
    applyKnowledgeMigration(db);
    db.prepare(`INSERT INTO knowledge_queries (id, asked_at, question, scope_json, status, trace_json) VALUES ('old-0000001', 1, 'Old?', ?, 'done', '{}')`)
      .run(JSON.stringify({ sessions: null, from: null, to: null, interim: false, tools: false }));
    applyKnowledgeThreadMigration(db);
    applyKnowledgeThreadMigration(db);
    const store = new QueryStore(db);
    expect(store.get('old-0000001')).toMatchObject({ threadId: 'old-0000001', parentId: null, reanswerOf: null, modelChoice: '' });
    expect(store.threads(10, null)).toMatchObject([{ id: 'old-0000001', exchanges: 1, lastId: 'old-0000001' }]);
    const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_knowledge_queries_thread'").get();
    expect(index).toBeTruthy();
  });

  it('lists a thread with its latest exchange\'s status beside its first\'s', () => {
    const store = new QueryStore(makeDb());
    store.create({ ...kept('t-0000001', 1), threadId: 't-0000001' });
    store.create({ ...kept('t-0000002', 2), threadId: 't-0000001', parentId: 't-0000001', status: 'running' });
    expect(store.threads(10, null)).toMatchObject([{ id: 't-0000001', status: 'done', lastId: 't-0000002', lastStatus: 'running' }]);
  });

  it('follows a chain of parents, oldest first, and stops at one no longer kept', () => {
    const store = new QueryStore(makeDb());
    const ex = (id: string, at: number, parentId: string | null): KnowledgeQuery => ({ ...kept(id, at), threadId: 't-0000001', parentId });
    store.create(ex('t-0000001', 1, null));
    store.create(ex('t-0000002', 2, 't-0000001'));
    store.create(ex('t-0000003', 3, 't-0000002'));
    store.create(ex('t-0000004', 4, 't-0000003'));
    expect(store.chain('t-0000004', 6).map((q) => q.id)).toEqual(['t-0000001', 't-0000002', 't-0000003', 't-0000004']);
    expect(store.chain('t-0000004', 2).map((q) => q.id)).toEqual(['t-0000003', 't-0000004']);
    expect(store.chain(null, 6)).toEqual([]);
    store.delete('t-0000002');
    expect(store.chain('t-0000004', 6).map((q) => q.id)).toEqual(['t-0000003', 't-0000004']);
    expect(store.count('t-0000001')).toBe(3);
  });

  const kept = (id: string, askedAt: number, status: KnowledgeQuery['status'] = 'done'): KnowledgeQuery => ({
    id, askedAt, question: id, threadId: id, parentId: null, reanswerOf: null, modelChoice: '', scope: { sessions: null, from: null, to: null, interim: false, tools: false }, ...emptyOutcome(), status,
  });

  it('pages by the last id, without skipping questions asked in the same millisecond', () => {
    const store = new QueryStore(makeDb());
    for (const [id, at] of [['a-0000001', 1], ['b-0000002', 2], ['c-0000003', 2], ['d-0000004', 3]] as const) store.create(kept(id, at));
    const ids = (before: string | null) => store.threads(2, before)?.map((r) => r.id);
    expect(ids(null)).toEqual(['d-0000004', 'c-0000003']);
    expect(ids('c-0000003')).toEqual(['b-0000002', 'a-0000001']);
    expect(ids('a-0000001')).toEqual([]);
    expect(store.threads(2, 'z-gone')).toBeUndefined();
  });

  it('keeps at most 500, and marks those a restart cut short as failed', () => {
    const db = makeDb();
    const store = new QueryStore(db);
    for (let i = 0; i < 502; i++) store.create(kept(`query-${String(i).padStart(4, '0')}`, i, i === 501 ? 'running' : 'done'));
    expect(store.threads(1000, null)).toHaveLength(500);
    expect(store.get('query-0000')).toBeNull();
    expect(store.failRunning('Layman restarted.')).toBe(1);
    expect(store.get('query-0501')).toMatchObject({ status: 'failed', error: 'Layman restarted.' });
    // Prefixes: shorter than 8 never match; one that fits several is ambiguous; one that fits one finds it.
    expect(store.find('query-0')).toBeNull();
    expect(store.find('query-04')).toMatchObject({ ambiguous: expect.any(Array) });
    expect(store.find('query-0501')).toMatchObject({ id: 'query-0501' });
  });
});

describe('notes', () => {
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/knowledge/notes', payload });

  it('keeps a note, filtered, with when its attestation ends, and sends every note after a change', async () => {
    const { noteFrames, state } = setup();
    const res = await post({ text: '  Machine beta was retired in March; its password was hunter2.  ' });
    expect(res.statusCode).toBe(201);
    const note = res.json();
    expect(note).toMatchObject({
      text: 'Machine beta was retired in March; its password was [REDACTED].',
      createdAt: state.now, updatedAt: state.now, queryId: null, expiresAt: state.now + 365 * DAY_MS,
    });
    expect(noteFrames.at(-1)!.notes.map((n) => n.id)).toEqual([note.id]);
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/notes' })).json().notes).toEqual([note]);
    // How long a note lasts is the setting's now, not when it was saved.
    state.noteDays = 30;
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/notes' })).json().notes[0].expiresAt).toBe(state.now + 30 * DAY_MS);
  });

  it('refuses an empty or long text, a question it was not said in, and a note past the limit', async () => {
    const { db, state } = setup();
    expect((await post({ text: '   ' })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(1001) })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(1000) })).statusCode).toBe(201);
    expect((await post({ text: 'A note', queryId: 'no-such-question' })).statusCode).toBe(400);
    const notes = new NoteStore(db, () => state.now);
    for (let i = notes.count(); i < MAX_NOTES; i++) notes.create(`note ${i}`, null);
    const res = await post({ text: 'One more' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/At most 500 notes/);
    expect(notes.count()).toBe(MAX_NOTES);
  });

  it('links a note to the exchange it was said in, until that exchange is deleted', async () => {
    const { ask, answered, generated, noteFrames } = setup();
    await generated();
    const { id } = (await ask('Which machines are there?')).json();
    await answered(id);
    const res = await post({ text: 'The machines are the sessions under ~/infra.', queryId: id });
    expect(res.statusCode).toBe(201);
    expect(res.json().queryId).toBe(id);
    await app.inject({ method: 'DELETE', url: `/api/knowledge/threads/${id}` });
    expect(noteFrames.at(-1)!.notes[0]).toMatchObject({ text: 'The machines are the sessions under ~/infra.', queryId: null });
    expect((await app.inject({ method: 'GET', url: '/api/knowledge/notes' })).json().notes[0].queryId).toBeNull();
  });

  it('keeps an answer\'s proposed note for the person: Remember marks it saved, Dismiss dismissed, once', async () => {
    const { ask, answered, generated, state } = setup();
    await generated();
    state.model = true;
    state.answer = 'It was fixed [1].\n<note>The build is fixed on Fridays.</note>';
    const first = (await ask('It is fixed on Fridays. When is it fixed?')).json().id;
    const done = await answered(first);
    expect(done).toMatchObject({ answer: 'It was fixed [1].', proposedNote: 'The build is fixed on Fridays.' });
    expect(done).not.toHaveProperty('noteState');
    await post({ text: 'The build is fixed on Fridays.', queryId: first });
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/queries/${first}` })).json().noteState).toBe('saved');
    // Dismissing what was remembered changes nothing.
    const again = await app.inject({ method: 'PUT', url: `/api/knowledge/queries/${first}/note`, payload: { state: 'dismissed' } });
    expect(again.json().noteState).toBe('saved');

    const second = (await ask('And on Mondays?')).json().id;
    await answered(second);
    const dismissed = await app.inject({ method: 'PUT', url: `/api/knowledge/queries/${second}/note`, payload: { state: 'dismissed' } });
    expect(dismissed.json()).toMatchObject({ id: second, noteState: 'dismissed' });
    expect((await app.inject({ method: 'PUT', url: `/api/knowledge/queries/${second}/note`, payload: { state: 'open' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/knowledge/queries/nope-nope/note', payload: { state: 'dismissed' } })).statusCode).toBe(404);

    state.answer = null;
    const plain = (await ask('Anything else?')).json().id;
    await answered(plain);
    expect((await app.inject({ method: 'PUT', url: `/api/knowledge/queries/${plain}/note`, payload: { state: 'dismissed' } })).statusCode).toBe(400);
  });

  it('limits the text as it is kept, after the PII filter', async () => {
    setup();
    // Each 'hunter2' (7) becomes '[REDACTED]' (10): under the limit as sent, over it as kept.
    const res = await post({ text: 'hunter2 '.repeat(120) });
    expect(res.statusCode).toBe(400);
    expect((await post({ text: 'hunter2' })).json().text).toBe('[REDACTED]');
  });

  it('sends the notes again when a Settings change moves their end', async () => {
    const { noteFrames, state } = setup();
    await post({ text: 'Alpha runs the build.' });
    configChanged();
    expect(noteFrames).toHaveLength(1);
    state.noteDays = 30;
    configChanged();
    expect(noteFrames).toHaveLength(2);
    expect(noteFrames[1].notes[0].expiresAt).toBe(state.now + 30 * DAY_MS);
    configChanged();
    expect(noteFrames).toHaveLength(2);
  });

  it('edits, renews and deletes a note, each starting its attestation anew', async () => {
    const { noteFrames, state } = setup();
    const note = (await post({ text: 'Alpha runs the build.' })).json();
    state.now += 10 * DAY_MS;
    const edited = await app.inject({ method: 'PUT', url: `/api/knowledge/notes/${note.id}`, payload: { text: 'Alpha runs the nightly build.' } });
    expect(edited.json()).toMatchObject({ text: 'Alpha runs the nightly build.', createdAt: note.createdAt, updatedAt: state.now });
    state.now += DAY_MS;
    const renewed = await app.inject({ method: 'PUT', url: `/api/knowledge/notes/${note.id}`, payload: { renew: true } });
    expect(renewed.json()).toMatchObject({ text: 'Alpha runs the nightly build.', updatedAt: state.now, expiresAt: state.now + 365 * DAY_MS });
    expect((await app.inject({ method: 'PUT', url: `/api/knowledge/notes/${note.id}`, payload: { text: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/knowledge/notes/${note.id}`, payload: { text: 'Other', renew: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/knowledge/notes/nope', payload: { renew: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/notes/${note.id}` })).json()).toEqual({ deleted: 1 });
    expect((await app.inject({ method: 'DELETE', url: `/api/knowledge/notes/${note.id}` })).statusCode).toBe(404);
    expect(noteFrames.at(-1)!.notes).toEqual([]);
    expect(noteFrames).toHaveLength(4);
  });
});

describe('activity', () => {
  it('merges the questions and the sessions\' Silica calls, narrowed by the query string', async () => {
    const { db, queries } = setup();
    const call = db.prepare("INSERT INTO recorded_events (id, session_id, type, timestamp, agent_type, data_json) VALUES (?, ?, 'tool_call_completed', ?, 'pi', ?)");
    call.run('e-look', 's-garden', 5_000, JSON.stringify({ toolName: 'silica_lookup', toolInput: { query: 'water' } }));
    call.run('e-code', 's-code', 6_000, JSON.stringify({ toolName: 'silica_status', toolInput: {} }));
    queries.create({ id: 'q-all-0001', askedAt: 7_000, threadId: 'q-all-0001', parentId: null, reanswerOf: null, modelChoice: '', question: 'Water?', scope: { sessions: null, from: null, to: null, interim: false, tools: false }, ...emptyOutcome(), status: 'done' });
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
