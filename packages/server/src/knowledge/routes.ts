/**
 * `/api/knowledge/`: the knowledge store's state and its Generate / Update / Remove
 * (docs/extensions/silica.md). Every route answers 404 while `silica.enabled` is off, checked per
 * request because the setting changes at runtime. Progress goes out as `knowledge:store` frames,
 * at most every 250 ms and once at the end.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AnalysisConfigType } from '../config/schema.js';
import { StoreBusyError, type KnowledgeGenerator, type StoreOp, type StoreProgress, type StoreResult } from './generator.js';
import { StoreError } from './store-files.js';

/** The `knowledge:store` frame (mirrored in the web's ws-protocol.ts). */
export interface KnowledgeStoreMessage {
  type: 'knowledge:store';
  running: StoreProgress | null;
  op?: StoreOp;
  result?: StoreResult;
  error?: string;
}

export interface KnowledgeDeps {
  /** `getConfig().silica.enabled`, read per request. */
  enabled: () => boolean;
  generator: KnowledgeGenerator;
  /** The Models section's settings: the model that will write answers. */
  analysis: () => AnalysisConfigType;
  broadcast: (message: KnowledgeStoreMessage) => void;
  /** `<silica dir>/silica.config.yaml`: the file the service is started with. */
  deploymentPath: () => string;
  /** Recorded sessions per harness (agent type), for the "What goes in" switches. */
  recordedHarnesses: () => Record<string, number>;
  /** A path as the user's host names it (`tildeHostPath`), so it reads the same natively and in Docker. */
  showPath: (path: string) => string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface ModelState {
  configured: boolean;
  /** `<model> (<provider>)`, or empty when none is configured. */
  name: string;
}

/**
 * Whether the Models section names a model Layman can call: a model, and the key (Anthropic,
 * OpenAI; from Settings or their usual environment variable) or endpoint its provider needs.
 */
export function modelState(analysis: AnalysisConfigType, env: NodeJS.ProcessEnv = process.env): ModelState {
  const model = analysis.model.trim();
  const key = (name: string) => Boolean(analysis.apiKey?.trim() || env[name]?.trim());
  const reachable =
    analysis.provider === 'anthropic' ? key('ANTHROPIC_API_KEY')
    : analysis.provider === 'openai' ? key('OPENAI_API_KEY')
    : Boolean(analysis.endpoint?.trim());
  const configured = model !== '' && reachable;
  return { configured, name: configured ? `${model} (${analysis.provider})` : '' };
}

const PROGRESS_MS = 250;

export function registerKnowledgeRoutes(fastify: FastifyInstance, deps: KnowledgeDeps): void {
  const now = deps.now ?? Date.now;
  const off = (reply: FastifyReply) => reply.code(404).send({ error: 'Silica is not enabled' });

  fastify.get('/api/knowledge/status', async (_request, reply) => {
    if (!deps.enabled()) return off(reply);
    const store = deps.generator.status();
    return {
      store: { ...store, dir: deps.showPath(store.dir) },
      // Silica's own state comes with the client in a later round.
      silica: null,
      model: modelState(deps.analysis(), deps.env),
      harnesses: deps.recordedHarnesses(),
      deployment: deps.showPath(deps.deploymentPath()),
    };
  });

  /** Starts an operation and answers at once; its progress and end arrive as frames. */
  const start = (op: StoreOp) => async (_request: unknown, reply: FastifyReply) => {
    if (!deps.enabled()) return off(reply);
    if (deps.generator.busy) return reply.code(409).send({ error: 'The store is busy.' });
    try {
      deps.generator.preflight();
    } catch (err) {
      if (err instanceof StoreError) return reply.code(400).send({ error: err.message });
      throw err;
    }
    let last = 0;
    // Update with no store is Generate: the end frame names what ran, as its progress frames did.
    let ran: StoreOp = op;
    const run = op === 'generate' ? deps.generator.generate.bind(deps.generator) : deps.generator.update.bind(deps.generator);
    run((progress) => {
      ran = progress.op;
      const t = now();
      if (t - last < PROGRESS_MS && progress.done < progress.total) return;
      last = t;
      deps.broadcast({ type: 'knowledge:store', running: progress });
    }).then(
      (result) => deps.broadcast({ type: 'knowledge:store', running: null, op: ran, result }),
      (err: unknown) => deps.broadcast({ type: 'knowledge:store', running: null, op: ran, error: (err as Error).message }),
    );
    return reply.code(202).send({ started: true });
  };

  fastify.post('/api/knowledge/store/generate', start('generate'));
  fastify.post('/api/knowledge/store/update', start('update'));

  fastify.post('/api/knowledge/store/remove', async (_request, reply) => {
    if (!deps.enabled()) return off(reply);
    try {
      const result = await deps.generator.remove();
      deps.broadcast({ type: 'knowledge:store', running: null });
      return result;
    } catch (err) {
      if (err instanceof StoreBusyError) return reply.code(409).send({ error: err.message });
      if (err instanceof StoreError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });
}
