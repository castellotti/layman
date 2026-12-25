/**
 * `/api/knowledge/`: the knowledge store's state and its Generate / Update / Remove, the scope of a
 * question, and the questions themselves, asked and kept (docs/extensions/silica.md → "The API").
 * Every route answers 404 while `silica.enabled` is off, checked per request because the setting
 * changes at runtime. Store progress goes out as `knowledge:store` frames, at most every 250 ms and
 * once at the end; a question's as `knowledge:query` frames, at most every 100 ms and once at the end;
 * the notes, whole, as a `knowledge:notes` frame after any of them changed.
 */
import { randomUUID } from 'crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AnalysisConfigType } from '../config/schema.js';
import { modelState } from '../analysis/engine.js';
import { NoStoreError, StoreBusyError, type KnowledgeGenerator, type StoreOp, type StoreProgress, type StoreResult } from './generator.js';
import { ACTIVITY_LIMIT, MAX_ACTIVITY_LIMIT, type ActivityReader } from './activity.js';
import { carriable, emptyOutcome, runQuery, runReanswer, type AskOptions, type PipelineDeps, type QueryOutcome } from './pipeline.js';
import { MAX_EXCHANGES, type KnowledgeQuery, type QueryBase, type QueryStore } from './queries.js';
import { MAX_NOTES, MAX_NOTE_CHARS, noteExpires, type KnowledgeNote, type KnowledgeNoteView, type NoteStore } from './notes.js';
import { MAX_HISTORY } from './prompts.js';
import { TOO_WIDE, thoroughRefusal, type KnowledgeScope } from './scope.js';
import { startCommand, type SilicaContainer, type SilicaProbe } from './silica-client.js';
import { StoreError } from './store-files.js';

/** The `knowledge:store` frame (mirrored in the web's ws-protocol.ts). */
export interface KnowledgeStoreMessage {
  type: 'knowledge:store';
  running: StoreProgress | null;
  op?: StoreOp;
  result?: StoreResult;
  error?: string;
}

/** The `knowledge:query` frame (mirrored in the web's ws-protocol.ts): a question as it runs and when it ends. */
export interface KnowledgeQueryMessage {
  type: 'knowledge:query';
  query: KnowledgeQuery;
}

/** The `knowledge:notes` frame (mirrored in the web's ws-protocol.ts): every note, after any of them changed. */
export interface KnowledgeNotesMessage {
  type: 'knowledge:notes';
  notes: KnowledgeNoteView[];
}

export type KnowledgeMessage = KnowledgeStoreMessage | KnowledgeQueryMessage | KnowledgeNotesMessage;

export interface KnowledgeDeps {
  /** `getConfig().silica.enabled`, read per request. */
  enabled: () => boolean;
  generator: KnowledgeGenerator;
  /** The Models section's settings: the model that will write answers. */
  analysis: () => AnalysisConfigType;
  broadcast: (message: KnowledgeMessage) => void;
  /** The Silica service: its URL as requests go to it, the probe, and the compose overlay's Silica. */
  silica: { url: () => string; probe: () => Promise<SilicaProbe>; container?: () => SilicaContainer | null };
  queries: QueryStore;
  /** What the person taught the tab. */
  notes: NoteStore;
  /** `getConfig().silica.noteDays`: how long a note's attestation lasts from its last save. */
  noteDays: () => number;
  /** Every Silica action Layman knows of: its own questions and the sessions' Silica calls. */
  activity: ActivityReader;
  /** What a question runs with (the service, the model, the settings), read when it is asked. */
  pipeline: () => PipelineDeps;
  /** The PII string filter, applied to a question before it is kept or sent anywhere. */
  filterText: (text: string) => string;
  /** Recorded sessions per harness (agent type), for the "What goes in" switches. */
  recordedHarnesses: () => Record<string, number>;
  /** A path as the user's host names it (`tildeHostPath`), so it reads the same natively and in Docker. */
  showPath: (path: string) => string;
  /** The same, absolute (`toHostPath`): for a file another program reads, which may not expand `~`. */
  hostPath: (path: string) => string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const PROGRESS_MS = 250;
const QUERY_FRAME_MS = 100;
/** How long a probe of the service is reused: `silica_status` runs a store check (2 s on a real store). */
const PROBE_MS = 10_000;
/** Questions running at once, at most; Silica answers one lookup at a time anyway. */
export const MAX_RUNNING = 2;
const MAX_QUESTION = 4_000;
const MAX_MODEL = 200;
const MAX_CHOSEN = 10_000;

/** A scope from a request body, or why it is not one. */
export function parseScope(value: unknown): KnowledgeScope | string {
  if (!value || typeof value !== 'object') return 'A scope is required.';
  const v = value as Record<string, unknown>;
  const time = (t: unknown) => t === null || t === undefined || (typeof t === 'number' && Number.isFinite(t) && t >= 0);
  if (v.sessions !== null && v.sessions !== undefined) {
    if (!Array.isArray(v.sessions) || v.sessions.length > MAX_CHOSEN || !v.sessions.every((s) => typeof s === 'string' && s !== '')) {
      return 'sessions must be null or a list of session ids.';
    }
  }
  if (!time(v.from) || !time(v.to)) return 'from and to must be times in ms, or null.';
  const from = (v.from as number | null | undefined) ?? null;
  const to = (v.to as number | null | undefined) ?? null;
  if (from !== null && to !== null && to < from) return 'to must not be before from.';
  return {
    sessions: (v.sessions as string[] | null | undefined) ?? null,
    from,
    to,
    interim: v.interim === true,
    tools: v.tools === true,
    thorough: v.thorough === true,
  };
}

/**
 * Registers the routes; returns what to call after a Settings change (it sends the notes again when
 * `silica.noteDays`, and so every note's end, changed).
 */
export function registerKnowledgeRoutes(fastify: FastifyInstance, deps: KnowledgeDeps): () => void {
  const now = deps.now ?? Date.now;
  const off = (reply: FastifyReply) => reply.code(404).send({ error: 'Silica is not enabled' });
  /** The `noteDays` every note's `expiresAt` was last sent with. */
  let sentDays = deps.noteDays();
  const view = (n: KnowledgeNote, days = deps.noteDays()): KnowledgeNoteView => ({ ...n, expiresAt: noteExpires(n.updatedAt, days) });
  const notesChanged = () => {
    sentDays = deps.noteDays();
    deps.broadcast({ type: 'knowledge:notes', notes: deps.notes.list().map((n) => view(n, sentDays)) });
  };
  /**
   * Records what the person did with an exchange's proposed note (once: a note dismissed and then
   * remembered from Settings stays as it was) and sends the exchange again. Its record, or null.
   */
  const markNote = (id: string, state: 'saved' | 'dismissed'): KnowledgeQuery | null => {
    const q = deps.queries.get(id);
    if (!q || q.proposedNote === null || q.noteState || running.has(q.id)) return q;
    const marked = { ...q, noteState: state };
    deps.queries.save(marked);
    deps.broadcast({ type: 'knowledge:query', query: marked });
    return marked;
  };
  /** After questions went: a note naming one no longer links to it (and every view hears so). */
  const unlinkNotes = () => {
    if (deps.notes.unlinkGone() > 0) notesChanged();
  };
  /** A refusal in words: 409 while busy, 400 for the folder; anything else is not a refusal. */
  const refuse = (reply: FastifyReply, err: unknown) => {
    if (err instanceof StoreBusyError) return reply.code(409).send({ error: err.message });
    if (err instanceof StoreError) return reply.code(400).send({ error: err.message });
    throw err;
  };

  // One probe at a time per URL: status is polled every 2 s while the store is built, and each poll
  // that found the cache stale would otherwise start another whole-store check of its own. While an
  // operation is writing the store the last answer is kept (unless asked for), since checking a store
  // that is being swapped says nothing.
  let probed: { at: number; url: string; value: SilicaProbe } | null = null;
  let probing: { url: string; promise: Promise<SilicaProbe> } | null = null;
  const probe = (force: boolean): Promise<SilicaProbe> => {
    const url = deps.silica.url();
    const fresh = probed?.url === url && (now() - probed.at < PROBE_MS || deps.generator.busy);
    if (!force && probed && fresh) return Promise.resolve(probed.value);
    if (probing?.url === url) return probing.promise;
    const promise = deps.silica.probe().then((value) => {
      probed = { at: now(), url, value };
      return value;
    }).finally(() => {
      if (probing?.promise === promise) probing = null;
    });
    probing = { url, promise };
    return promise;
  };

  fastify.get<{ Querystring: { probe?: string } }>('/api/knowledge/status', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const store = deps.generator.status();
    const deployment = deps.showPath(deps.generator.deploymentPath());
    const container = deps.silica.container?.() ?? null;
    return {
      store: { ...store, dir: deps.showPath(store.dir) },
      silica: { url: deps.silica.url(), ...(await probe(request.query.probe === '1')), start: startCommand(deployment, container !== null), container },
      model: modelState(deps.analysis(), deps.env),
      harnesses: deps.recordedHarnesses(),
      deployment,
      // For Silica inside a session (Settings' "Inside your sessions"): Pi's settings resolve a path
      // that is not absolute from its own folder and never expand `~`.
      inSession: { store: deps.hostPath(store.dir), deployment: deps.hostPath(deps.generator.deploymentPath()) },
    };
  });

  /** Starts an operation and answers at once; its progress and end arrive as frames. */
  const start = (op: StoreOp) => async (_request: unknown, reply: FastifyReply) => {
    if (!deps.enabled()) return off(reply);
    if (deps.generator.busy) return reply.code(409).send({ error: 'The store is busy.' });
    try {
      deps.generator.preflight();
    } catch (err) {
      return refuse(reply, err);
    }
    let last = 0;
    // Update with no store is Generate: the end frame names what ran, as its progress frames did.
    let ran: StoreOp = op;
    deps.generator[op]((progress) => {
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
      return refuse(reply, err);
    }
  });

  /** 409 for no store, 400 for a folder refused; anything else is not a refusal. */
  const refuseQuery = (reply: FastifyReply, err: unknown) => {
    if (err instanceof NoStoreError) return reply.code(409).send({ error: err.message });
    return refuse(reply, err);
  };

  fastify.post<{ Body: unknown }>('/api/knowledge/scope', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const scope = parseScope(request.body);
    if (typeof scope === 'string') return reply.code(400).send({ error: scope });
    try {
      return deps.generator.scopeInfo(scope);
    } catch (err) {
      return refuseQuery(reply, err);
    }
  });

  // ── Questions ────────────────────────────────────────────────────────────────
  const running = new Set<string>();
  /** Per question: when its last frame went, and the timer holding back a newer one. */
  const frames = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> | null; latest: KnowledgeQuery }>();
  const send = (query: KnowledgeQuery, final: boolean) => {
    const f = frames.get(query.id) ?? { at: 0, timer: null, latest: query };
    f.latest = query;
    frames.set(query.id, f);
    const flush = () => {
      f.timer = null;
      f.at = now();
      deps.broadcast({ type: 'knowledge:query', query: f.latest });
    };
    if (final) {
      if (f.timer) clearTimeout(f.timer);
      flush();
      frames.delete(query.id);
    } else if (!f.timer) {
      const wait = f.at + QUERY_FRAME_MS - now();
      if (wait <= 0) flush();
      else f.timer = setTimeout(flush, wait);
    }
  };

  /** A kept question by id or prefix, or the 404 / 409 already sent. */
  const findQuery = (id: string, reply: FastifyReply): KnowledgeQuery | null => {
    const found = deps.queries.find(id);
    if (!found) reply.code(404).send({ error: 'No such question.' });
    else if ('ambiguous' in found) reply.code(409).send({ error: 'Ambiguous id prefix', candidates: found.ambiguous });
    else return found;
    return null;
  };

  /** The model a request asks for (`''`: Settings'), or why it is not one. */
  const modelOf = (value: unknown): string | { error: string } => {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string' || value.trim().length > MAX_MODEL) return { error: `model must be a model name of at most ${MAX_MODEL} characters.` };
    return value.trim();
  };

  /** A follow-up's history: the exchanges `parentId` closes, oldest first, the nearest `MAX_HISTORY`. */
  const historyOf = (parentId: string | null): AskOptions['history'] =>
    deps.queries.chain(parentId, MAX_HISTORY).map((q) => ({ question: q.question, answer: q.answer }));

  /**
   * Keeps a new exchange and runs it detached: its steps go out as frames and are saved as they
   * change; its end is saved and sent last. Answers 202 with its id.
   */
  const launch = (reply: FastifyReply, base: QueryBase, run: (onChange: (o: QueryOutcome) => void) => Promise<QueryOutcome>) => {
    const record: KnowledgeQuery = { ...base, ...emptyOutcome() };
    deps.queries.create(record);
    // Keeping it may have trimmed the oldest question, which a note may name.
    unlinkNotes();
    running.add(record.id);
    send(record, false);
    // A failed save (a busy or full disk) must neither crash the server from this detached chain nor
    // stop the frames: the question is still reported, it is only not kept.
    const keep = (query: KnowledgeQuery) => {
      try {
        deps.queries.save(query);
      } catch (err) {
        fastify.log.error({ err, id: query.id }, 'knowledge: could not keep a question');
      }
    };
    const end = (query: KnowledgeQuery) => {
      running.delete(query.id);
      keep(query);
      send(query, true);
    };
    Promise.resolve()
      .then(() => run((outcome) => {
        const query = { ...base, ...outcome };
        keep(query);
        send(query, false);
      }))
      .then(
        (outcome) => end({ ...base, ...outcome }),
        (err: unknown) => end({ ...base, ...emptyOutcome(), status: 'failed', error: (err as Error).message || String(err) }),
      )
      .catch((err: unknown) => fastify.log.error({ err }, 'knowledge: a question did not end cleanly'));
    return reply.code(202).send({ id: record.id });
  };

  /** Whether an exchange is still running (here, or as kept). */
  const stillRunning = (q: KnowledgeQuery): boolean => running.has(q.id) || q.status === 'running';

  /** Refuses a new exchange while `MAX_RUNNING` run. */
  const tooMany = (reply: FastifyReply): boolean => {
    if (running.size < MAX_RUNNING) return false;
    reply.code(429).send({ error: `${MAX_RUNNING} questions are already running; wait for one to finish.` });
    return true;
  };

  /** Refuses a thread that is full: a conversation is at most `MAX_EXCHANGES` exchanges. */
  const full = (threadId: string, reply: FastifyReply): boolean => {
    if (deps.queries.count(threadId) < MAX_EXCHANGES) return false;
    reply.code(400).send({ error: `A conversation holds at most ${MAX_EXCHANGES} exchanges. Start a new question.` });
    return true;
  };

  fastify.post<{ Body: { question?: unknown; scope?: unknown; model?: unknown; parent?: unknown } }>('/api/knowledge/queries', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const raw = typeof request.body?.question === 'string' ? request.body.question.trim() : '';
    if (!raw) return reply.code(400).send({ error: 'Ask a question.' });
    if (raw.length > MAX_QUESTION) return reply.code(400).send({ error: `A question is at most ${MAX_QUESTION.toLocaleString('en-US')} characters.` });
    const scope = parseScope(request.body?.scope);
    if (typeof scope === 'string') return reply.code(400).send({ error: scope });
    const model = modelOf(request.body?.model);
    if (typeof model !== 'string') return reply.code(400).send(model);
    const parentArg = request.body?.parent;
    if (parentArg !== undefined && parentArg !== null && (typeof parentArg !== 'string' || parentArg === '')) {
      return reply.code(400).send({ error: 'parent must be the id of a kept question.' });
    }
    // A follow-up: its parent must be kept and ended, and the thread not full.
    let parent: KnowledgeQuery | null = null;
    if (typeof parentArg === 'string') {
      parent = findQuery(parentArg, reply);
      if (!parent) return reply;
      if (stillRunning(parent)) return reply.code(409).send({ error: 'The question it follows is still running.' });
      if (full(parent.threadId, reply)) return reply;
    }
    if (tooMany(reply)) return reply;
    try {
      const info = deps.generator.scopeInfo(scope);
      if (info.tooWide) return reply.code(400).send({ error: TOO_WIDE });
      // The pipeline counts again after prepare, which may add sessions; this refuses before anything runs.
      const refused = scope.thorough ? thoroughRefusal(info.sessions, deps.pipeline().settings().thoroughSessions) : null;
      if (refused) return reply.code(400).send({ error: refused });
    } catch (err) {
      return refuseQuery(reply, err);
    }

    // The question is filtered before it is kept or sent anywhere, as recorded text was.
    const question = deps.filterText(raw);
    const id = randomUUID();
    const base: QueryBase = {
      id, askedAt: now(), question, scope,
      threadId: parent?.threadId ?? id, parentId: parent?.id ?? null, reanswerOf: null, modelChoice: model,
    };
    const options: AskOptions = parent
      ? { history: historyOf(parent.id), carried: carriable(parent.facts), model }
      : { model };
    return launch(reply, base, (onChange) => runQuery(question, scope, deps.pipeline(), onChange, options));
  });

  // Answers an exchange's question again from its facts as they were checked: only the answer step runs.
  fastify.post<{ Params: { id: string }; Body: { model?: unknown } | undefined }>('/api/knowledge/queries/:id/reanswer', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const model = modelOf(request.body?.model);
    if (typeof model !== 'string') return reply.code(400).send(model);
    const source = findQuery(request.params.id, reply);
    if (!source) return reply;
    if (stillRunning(source)) return reply.code(409).send({ error: 'The question is still running.' });
    if (source.facts.length === 0) return reply.code(409).send({ error: 'The question has no checked facts to answer from.' });
    // Only the answer step runs: without a model it could only fail, and take one of the thread's places.
    if (!modelState(deps.analysis(), deps.env).configured) return reply.code(409).send({ error: 'No model is set (Settings → Models).' });
    if (full(source.threadId, reply)) return reply;
    if (tooMany(reply)) return reply;
    const base: QueryBase = {
      id: randomUUID(), askedAt: now(), question: source.question, scope: source.scope,
      threadId: source.threadId, parentId: source.parentId, reanswerOf: source.id, modelChoice: model,
    };
    // A Thorough exchange's facts may not fit one prompt: answered again in parts, as it was.
    const options: AskOptions = { history: historyOf(source.parentId), model, thorough: source.scope.thorough === true };
    return launch(reply, base, (onChange) => runReanswer(source.question, source, deps.pipeline(), onChange, options));
  });

  fastify.get<{ Querystring: { limit?: string; before?: string } }>('/api/knowledge/queries', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const limit = Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 500);
    // Threads, newest first: each its first exchange, how many it has and its latest.
    const queries = deps.queries.threads(limit, request.query.before ?? null);
    if (!queries) return reply.code(404).send({ error: 'before must be the id of a kept question.' });
    return { queries };
  });

  fastify.get<{ Params: { id: string } }>('/api/knowledge/queries/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    return findQuery(request.params.id, reply) ?? reply;
  });

  fastify.delete<{ Params: { id: string } }>('/api/knowledge/queries/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    // By id or prefix, as GET is: a client deletes by the address it read.
    const found = findQuery(request.params.id, reply);
    if (!found) return reply;
    if (running.has(found.id)) return reply.code(409).send({ error: 'The question is still running.' });
    if (!deps.queries.delete(found.id)) return reply.code(404).send({ error: 'No such question.' });
    unlinkNotes();
    return { deleted: 1 };
  });

  /**
   * A thread's id from its own id (which outlives its first exchange, deleted alone or trimmed), or
   * from any of its exchanges' ids or a prefix; null with the 404 / 409 already sent.
   */
  const findThread = (id: string, reply: FastifyReply): string | null => {
    if (deps.queries.count(id) > 0) return id;
    return findQuery(id, reply)?.threadId ?? null;
  };

  // A thread by its id or any of its exchanges' (or a prefix): its exchanges oldest first, without their traces.
  fastify.get<{ Params: { id: string } }>('/api/knowledge/threads/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const threadId = findThread(request.params.id, reply);
    if (!threadId) return reply;
    return { threadId, exchanges: deps.queries.thread(threadId) };
  });

  // Deletes a whole thread (History's delete). Refused while one of its exchanges runs.
  fastify.delete<{ Params: { id: string } }>('/api/knowledge/threads/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const threadId = findThread(request.params.id, reply);
    if (!threadId) return reply;
    if (deps.queries.thread(threadId).some((q) => running.has(q.id))) {
      return reply.code(409).send({ error: 'A question of this conversation is still running.' });
    }
    const deleted = deps.queries.deleteThread(threadId);
    unlinkNotes();
    return { deleted };
  });

  const activity = (reply: FastifyReply, body: unknown, rawLimit: unknown) => {
    const scope = parseScope(body);
    if (typeof scope === 'string') return reply.code(400).send({ error: scope });
    const limit = Math.min(Math.max(Number.parseInt(String(rawLimit ?? ''), 10) || ACTIVITY_LIMIT, 1), MAX_ACTIVITY_LIMIT);
    return { rows: deps.activity.read(scope, limit) };
  };
  // `sessions` is a comma-separated list (absent: all), `from`/`to` ms (`to` exclusive).
  fastify.get<{ Querystring: { sessions?: string; from?: string; to?: string; limit?: string } }>('/api/knowledge/activity', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const q = request.query;
    return activity(reply, {
      sessions: q.sessions === undefined ? null : q.sessions.split(',').filter(Boolean),
      from: q.from === undefined ? null : Number(q.from),
      to: q.to === undefined ? null : Number(q.to),
    }, q.limit);
  });
  // The same with the scope in the body, as `/api/knowledge/scope` takes it: what the tab uses, because a
  // list of hundreds of session ids in a query string passes Node's 16 KB header limit (431).
  fastify.post<{ Body: unknown }>('/api/knowledge/activity', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    // parseScope refuses a body that is not an object.
    return activity(reply, request.body, (request.body as { limit?: unknown } | null)?.limit);
  });

  fastify.delete('/api/knowledge/queries', async (_request, reply) => {
    if (!deps.enabled()) return off(reply);
    // Running questions stay: they would be written again by their next step.
    const deleted = deps.queries.clear(running);
    unlinkNotes();
    return { deleted };
  });

  // ── Notes ────────────────────────────────────────────────────────────────────
  // A note is kept here only; the store gets it at the next question or Update, so saving one is
  // never a store operation (one at a time) of its own.
  /** A note's text from a request, filtered as a question is, or why it is not one. The limit is the kept text's. */
  const noteText = (value: unknown): string | { error: string } => {
    const text = deps.filterText(typeof value === 'string' ? value.trim() : '').trim();
    if (!text) return { error: 'A note needs some text.' };
    if (text.length > MAX_NOTE_CHARS) return { error: `A note is at most ${MAX_NOTE_CHARS.toLocaleString('en-US')} characters.` };
    return text;
  };

  fastify.get('/api/knowledge/notes', async (_request, reply) => {
    if (!deps.enabled()) return off(reply);
    return { notes: deps.notes.list().map((n) => view(n)) };
  });

  fastify.post<{ Body: { text?: unknown; queryId?: unknown } | undefined }>('/api/knowledge/notes', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    const text = noteText(request.body?.text);
    if (typeof text !== 'string') return reply.code(400).send(text);
    const queryArg = request.body?.queryId;
    let queryId: string | null = null;
    if (queryArg !== undefined && queryArg !== null) {
      // The exchange it was said in, by its whole id: a note links back to it.
      if (typeof queryArg !== 'string' || !deps.queries.get(queryArg)) return reply.code(400).send({ error: 'queryId must be the id of a kept question.' });
      queryId = queryArg;
    }
    // A note is the person's word: one beyond the limit is refused, never an old one dropped to make room.
    if (deps.notes.count() >= MAX_NOTES) return reply.code(400).send({ error: `At most ${MAX_NOTES} notes are kept. Delete one first.` });
    const note = deps.notes.create(text, queryId);
    notesChanged();
    // Remembered from the exchange's proposal: its card says so from now on, in every tab.
    if (queryId !== null) markNote(queryId, 'saved');
    return reply.code(201).send(view(note));
  });

  // Dismiss an exchange's proposed note: its card stays hidden, kept in its trace.
  fastify.put<{ Params: { id: string }; Body: { state?: unknown } | undefined }>('/api/knowledge/queries/:id/note', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    if (request.body?.state !== 'dismissed') return reply.code(400).send({ error: "state must be 'dismissed'." });
    const found = findQuery(request.params.id, reply);
    if (!found) return reply;
    if (stillRunning(found)) return reply.code(409).send({ error: 'The question is still running.' });
    if (found.proposedNote === null) return reply.code(400).send({ error: 'This answer proposed no note.' });
    return markNote(found.id, 'dismissed');
  });

  // `{ text }` saves a new text, `{ renew: true }` the same one again: either starts the attestation anew.
  fastify.put<{ Params: { id: string }; Body: { text?: unknown; renew?: unknown } | undefined }>('/api/knowledge/notes/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    if (request.body?.renew === true && request.body.text !== undefined) return reply.code(400).send({ error: 'Send a text or renew, not both.' });
    let text: string | undefined;
    if (request.body?.renew !== true) {
      const t = noteText(request.body?.text);
      if (typeof t !== 'string') return reply.code(400).send(t);
      text = t;
    }
    const note = deps.notes.update(request.params.id, text);
    if (!note) return reply.code(404).send({ error: 'No such note.' });
    notesChanged();
    return view(note);
  });

  fastify.delete<{ Params: { id: string } }>('/api/knowledge/notes/:id', async (request, reply) => {
    if (!deps.enabled()) return off(reply);
    if (!deps.notes.delete(request.params.id)) return reply.code(404).send({ error: 'No such note.' });
    notesChanged();
    return { deleted: 1 };
  });

  return () => {
    if (deps.noteDays() !== sentDays && deps.notes.count() > 0) notesChanged();
  };
}
