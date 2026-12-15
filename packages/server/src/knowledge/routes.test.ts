import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AnalysisConfigSchema } from '../config/schema.js';
import { registerKnowledgeRoutes, type KnowledgeStoreMessage } from './routes.js';
import { modelState } from '../analysis/engine.js';
import { makeDb, makeGenerator, seed } from './testing.js';

let app: FastifyInstance;
afterEach(() => app?.close());

function setup(enabled = true) {
  const db = makeDb();
  seed(db, { id: 's-garden', turns: [['Water?', 'Weekly.'], ['Mulch?', 'Straw.']] });
  seed(db, { id: 's-code', harness: 'claude-code', turns: [['Fix it', 'Done.']] });
  const g = makeGenerator(db);
  const frames: KnowledgeStoreMessage[] = [];
  const state = { enabled };
  app = Fastify();
  registerKnowledgeRoutes(app, {
    enabled: () => state.enabled,
    generator: g.generator,
    analysis: () => AnalysisConfigSchema.parse({ provider: 'openai-compatible', model: 'qwen3', endpoint: 'http://localhost:11434/v1' }),
    broadcast: (m) => frames.push(m),
    showPath: (p) => p.replace(g.root, '~/data'),
    recordedHarnesses: () => ({ pi: 1, 'claude-code': 1 }),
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
  return { ...g, frames, state, ended };
}

describe('knowledge routes', () => {
  it('answer 404 on every route while Silica is off, checked per request', async () => {
    const { state } = setup(false);
    for (const [method, url] of [
      ['GET', '/api/knowledge/status'],
      ['POST', '/api/knowledge/store/generate'],
      ['POST', '/api/knowledge/store/update'],
      ['POST', '/api/knowledge/store/remove'],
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
      silica: null,
      model: { configured: true, name: 'qwen3 (openai-compatible)' },
      harnesses: { pi: 1, 'claude-code': 1 },
      deployment: '~/data/silica/silica.config.yaml',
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
