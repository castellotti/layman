/**
 * The Silica service, reached over its HTTP MCP endpoint (`silica mcp --http`) with bare
 * JSON-RPC: no MCP SDK, no session. Silica answers a `tools/call` without an `initialize`, as one
 * server-sent event or as plain JSON; both are read. This file holds the knowledge code's only
 * `fetch`, and its address is always `silica.url` (the no-network test holds both).
 */
import { resolveEndpoint } from '../analysis/providers/openai-compat.js';
import { MAX_OUTPUT } from './render.js';
import type { SilicaLookup, SilicaStatus, SilicaVerifyKeys } from './silica-types.js';

/** Each of the probe's two calls. */
export const PROBE_DEADLINE_MS = 8_000;

/** Silica's own deadline is 20 s; this leaves it room to answer that it ran out. */
export const DEFAULT_DEADLINE_MS = 25_000;

/** The store id Layman's deployment file gives its store. */
export const STORE_ID = 'layman';

export type SilicaFailure = 'unreachable' | 'timeout' | 'http' | 'rpc' | 'tool' | 'protocol';

export class SilicaError extends Error {
  constructor(readonly kind: SilicaFailure, message: string) {
    super(message);
  }
}

export interface SilicaConnection {
  url: string;
  token: string;
}

export interface SilicaProbe {
  reachable: boolean;
  /** `silica_lookup` takes `within` (Silica after the scoped-search change). */
  within: boolean;
  /** The service serves a store with id `layman`, and it is available. */
  layman: boolean;
  error: string | null;
}

/** A tool as `tools/list` describes it, the part Layman reads. */
export interface SilicaTool {
  name?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

/** Whether the service's `silica_lookup` takes `within` (Silica after the scoped-search change). */
export function takesWithin(tools: SilicaTool[]): boolean {
  return lookupTakes(tools, 'within');
}

/**
 * Whether the service's `silica_lookup` takes `queries` (several searches answered by one call, under
 * one hold of Silica's state): then a question's searches are one call per prefix group, not one each.
 */
export function takesQueries(tools: SilicaTool[]): boolean {
  return lookupTakes(tools, 'queries');
}

function lookupTakes(tools: SilicaTool[], arg: string): boolean {
  const props = tools.find((t) => t.name === 'silica_lookup')?.inputSchema?.properties;
  return Boolean(props && arg in props);
}

/** Searches Silica takes in one `queries` lookup (`MAX_LOOKUP_QUERIES` in its `core/src/lookup.ts`). */
export const MAX_QUERIES = 8;

interface RpcReply {
  result?: { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }>; isError?: boolean; tools?: unknown };
  error?: { code?: number; message?: string };
}

export class SilicaClient {
  private id = 0;

  constructor(
    private readonly connection: () => SilicaConnection,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The URL requests go to: `silica.url`, with a loopback host rewritten when Layman runs in a container. */
  url(): string {
    return resolveEndpoint(this.connection().url.trim());
  }

  /** One JSON-RPC request; its `result`, or a `SilicaError`. */
  private async rpc(method: string, params: unknown, deadlineMs = DEFAULT_DEADLINE_MS): Promise<NonNullable<RpcReply['result']>> {
    const { token } = this.connection();
    const url = this.url();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (token.trim()) headers.authorization = `Bearer ${token.trim()}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(deadlineMs),
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new SilicaError('timeout', `Silica at ${url} did not answer within ${Math.round(deadlineMs / 1000)} s.`);
      }
      throw new SilicaError('unreachable', `Silica is not reachable at ${url}.`);
    }
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      const why = res.status === 401 || res.status === 403 ? ': the token is missing or wrong' : '';
      throw new SilicaError('http', `Silica at ${url} answered HTTP ${res.status}${why}.`);
    }
    const reply = parseReply(body);
    if (!reply) throw new SilicaError('protocol', `Silica at ${url} sent an answer Layman cannot read.`);
    if (reply.error) throw new SilicaError('rpc', `Silica refused the request: ${reply.error.message ?? `error ${reply.error.code}`}.`);
    if (!reply.result) throw new SilicaError('protocol', `Silica at ${url} sent no result.`);
    return reply.result;
  }

  /** Calls a tool; its structured result. A tool error becomes a `SilicaError` with Silica's words. */
  async call<T>(tool: string, args: Record<string, unknown>, opts: { deadlineMs?: number } = {}): Promise<T> {
    const result = await this.rpc('tools/call', { name: tool, arguments: args }, opts.deadlineMs);
    const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
    if (result.isError) throw new SilicaError('tool', text.trim() || `Silica's ${tool} failed.`);
    if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SilicaError('protocol', `Silica's ${tool} answered with no data.`);
    }
  }

  /** The service's tools, with their input schemas. */
  async tools(deadlineMs?: number): Promise<SilicaTool[]> {
    const result = await this.rpc('tools/list', {}, deadlineMs);
    return Array.isArray(result.tools) ? result.tools : [];
  }

  lookup(args: { query: string; limit: number; within?: string[] }, deadlineMs?: number): Promise<SilicaLookup> {
    return this.call<SilicaLookup>('silica_lookup', { ...args, store: STORE_ID }, { deadlineMs });
  }

  /**
   * Several searches in one lookup (`takesQueries`): Silica merges their facts round-robin by rank, the
   * first occurrence of a key winning, at most `limit` with a value.
   */
  lookupMany(args: { queries: string[]; limit: number; within?: string[] }, deadlineMs?: number): Promise<SilicaLookup> {
    return this.call<SilicaLookup>('silica_lookup', { ...args, store: STORE_ID }, { deadlineMs });
  }

  /** Checks facts of the store against their sources now, by key (at most 50, Silica's limit). */
  verify(keys: string[], deadlineMs?: number): Promise<SilicaVerifyKeys> {
    return this.call<SilicaVerifyKeys>('silica_verify', { keys, store: STORE_ID }, { deadlineMs });
  }

  /**
   * Whether the service is there, new enough for scoped search, and serving Layman's store. Each call
   * gets `PROBE_DEADLINE_MS`, not the lookup's 25 s: Settings waits on it, and `silica_status` (a
   * whole-store check) takes about 2 s on a real store, so a service slower than that is reported.
   */
  async probe(): Promise<SilicaProbe> {
    try {
      const tools = await this.tools(PROBE_DEADLINE_MS);
      const lookup = tools.find((t) => t.name === 'silica_lookup');
      const within = takesWithin(tools);
      const status = await this.call<SilicaStatus>('silica_status', {}, { deadlineMs: PROBE_DEADLINE_MS });
      const store = status.stores?.find((s) => s.id === STORE_ID);
      const layman = store?.state === 'available';
      const error = !lookup
        ? 'This service has no silica_lookup tool.'
        : !within
          ? TOO_OLD
          : !store
            ? `This Silica serves no store named "${STORE_ID}": start it with Layman's deployment file.`
            : !layman
              ? `Silica cannot read the store: ${store.problem ?? store.state ?? 'unavailable'}.`
              : null;
      return { reachable: true, within, layman, error };
    } catch (err) {
      return { reachable: false, within: false, layman: false, error: (err as Error).message };
    }
  }
}

/**
 * The command that starts the service on Layman's deployment file; beside a containerized Layman
 * (the compose overlay), the one that restarts both containers.
 */
export const startCommand = (deployment: string, beside = false): string =>
  beside ? 'make docker-stop docker-run' : `silica mcp --http --max-output ${MAX_OUTPUT} --config ${deployment}`;

/** The variable the compose overlay hands both containers the token in; the deployment file names it. */
export const SILICA_TOKEN_ENV = 'LAYMAN_SILICA_TOKEN';

/** Silica in its container beside Layman, and whether a saved URL or token is used instead of its. */
export interface SilicaContainer {
  url: string;
  urlOverridden: boolean;
  tokenOverridden: boolean;
}

/**
 * The compose overlay's Silica, known by `LAYMAN_SILICA_TOKEN` (the overlay sets it; it is also what
 * makes the deployment file require a token), or null. `silica` is the config in use: a saved URL
 * or token the user chose beats the overlay's (`envOverDefaults`), and Settings says so.
 */
export function containerState(env: NodeJS.ProcessEnv, silica: { url: string; token: string }): SilicaContainer | null {
  const token = env[SILICA_TOKEN_ENV];
  if (!token) return null;
  const url = env.LAYMAN_SILICA_URL ?? silica.url;
  return { url, urlOverridden: silica.url !== url, tokenOverridden: silica.token !== token };
}

export const TOO_OLD = 'This Silica is too old for scoped search: update and rebuild it.';

/** A JSON body, or the `data:` of an SSE body's `message` event. */
export function parseReply(body: string): RpcReply | null {
  const text = body.trim();
  if (!text) return null;
  try {
    if (text.startsWith('{')) return JSON.parse(text) as RpcReply;
  } catch {
    return null;
  }
  // Server-sent events: blank-line separated, each `event:` (default `message`) and `data:` lines.
  // Notifications may come first; the reply is the message with a result or an error.
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const event = lines.find((l) => l.startsWith('event:'))?.slice(6).trim() ?? 'message';
    if (event !== 'message') continue;
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    try {
      const reply = JSON.parse(data) as RpcReply;
      if (reply.result !== undefined || reply.error !== undefined) return reply;
    } catch {
      return null;
    }
  }
  return null;
}
