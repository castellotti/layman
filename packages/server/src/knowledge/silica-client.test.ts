import { describe, expect, it } from 'vitest';
import { SilicaClient, SilicaError, TOO_OLD, containerState, parseReply, startCommand } from './silica-client.js';

type Handler = (body: { method: string; params: { name?: string; arguments?: Record<string, unknown> } }, init: RequestInit) => Response | Promise<Response>;

function client(handler: Handler, token = '') {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(JSON.parse(init.body as string), init);
  }) as unknown as typeof fetch;
  return { silica: new SilicaClient(() => ({ url: 'http://127.0.0.1:8787/mcp', token }), fake), calls };
}

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const sse = (value: unknown) => new Response(`event: message\ndata: ${JSON.stringify(value)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
const result = (structured: unknown) => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured } });

describe('parseReply', () => {
  it('reads plain JSON and a server-sent event', () => {
    expect(parseReply('{"result":{}}')).toEqual({ result: {} });
    expect(parseReply('event: message\ndata: {"result":{"a":1}}\n\n')).toEqual({ result: { a: 1 } });
    expect(parseReply('data: {"result":{"a":2}}')).toEqual({ result: { a: 2 } });
    expect(parseReply('event: ping\ndata: {}\n\nevent: message\ndata: {"id":3,"result":{}}')).toEqual({ id: 3, result: {} });
    // A notification before the reply is not the reply.
    expect(parseReply('event: message\ndata: {"method":"notifications/progress"}\n\nevent: message\ndata: {"id":4,"error":{"message":"x"}}'))
      .toEqual({ id: 4, error: { message: 'x' } });
    expect(parseReply('')).toBeNull();
    expect(parseReply('<html>')).toBeNull();
  });
});

describe('SilicaClient', () => {
  it("posts a tools/call to Layman's store with the headers Silica needs, and the token when there is one", async () => {
    const { silica, calls } = client((body) => {
      expect(body).toMatchObject({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'silica_lookup', arguments: { query: 'q', limit: 8, within: ['turns/'], store: 'layman' } } });
      return sse(result({ facts: [{ key: 'k#f' }] }));
    }, 'secret-token-0123456789');
    expect(await silica.lookup({ query: 'q', limit: 8, within: ['turns/'] })).toEqual({ facts: [{ key: 'k#f' }] });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(calls[0].url).toBe('http://127.0.0.1:8787/mcp');
    expect(headers).toEqual({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer secret-token-0123456789' });
    expect(calls[0].init.redirect).toBe('error');
  });

  it('reads the text content when there is no structured content', async () => {
    const { silica } = client(() => json({ result: { content: [{ type: 'text', text: '{"coverage":"covered"}' }] } }));
    expect(await silica.lookup({ query: 'q', limit: 1 })).toEqual({ coverage: 'covered' });
  });

  it("turns a tool error, a JSON-RPC error and an HTTP error into Silica's words", async () => {
    const tool = client(() => sse({ result: { content: [{ type: 'text', text: 'Silica could not do this: Unknown store: layman.' }], isError: true } }));
    await expect(tool.silica.lookup({ query: 'q', limit: 1 })).rejects.toMatchObject({ kind: 'tool', message: 'Silica could not do this: Unknown store: layman.' });
    const rpc = client(() => json({ error: { code: -32602, message: 'Invalid params' } }));
    await expect(rpc.silica.lookup({ query: 'q', limit: 1 })).rejects.toMatchObject({ kind: 'rpc', message: 'Silica refused the request: Invalid params.' });
    const http = client(() => new Response('no', { status: 401 }));
    await expect(http.silica.lookup({ query: 'q', limit: 1 })).rejects.toMatchObject({ kind: 'http', message: expect.stringContaining('the token is missing or wrong') });
    const odd = client(() => new Response('<html>'));
    await expect(odd.silica.lookup({ query: 'q', limit: 1 })).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('says the service is not reachable, with its URL, and when it timed out', async () => {
    const down = new SilicaClient(() => ({ url: 'http://127.0.0.1:1/mcp', token: '' }), (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    await expect(down.lookup({ query: 'q', limit: 1 })).rejects.toEqual(new SilicaError('unreachable', 'Silica is not reachable at http://127.0.0.1:1/mcp.'));
    const slow = new SilicaClient(() => ({ url: 'http://127.0.0.1:1/mcp', token: '' }), ((_: string, init: RequestInit) =>
      new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch);
    await expect(slow.lookup({ query: 'q', limit: 1 }, 20)).rejects.toMatchObject({ kind: 'timeout' });
  });

  describe('probe', () => {
    const service = (within: boolean, stores: unknown[]): Handler => (body) =>
      body.method === 'tools/list'
        ? json({ result: { tools: [{ name: 'silica_lookup', inputSchema: { properties: { query: {}, ...(within ? { within: {} } : {}) } } }] } })
        : json(result({ stores }));

    it('is all good for a current Silica serving the layman store', async () => {
      expect(await client(service(true, [{ id: 'layman', state: 'available' }])).silica.probe()).toEqual({ reachable: true, within: true, layman: true, error: null });
    });

    it('says when Silica is too old, serves no layman store, or cannot read it', async () => {
      expect(await client(service(false, [{ id: 'layman', state: 'available' }])).silica.probe()).toMatchObject({ within: false, error: TOO_OLD });
      expect((await client(service(true, [{ id: 'other', state: 'available' }])).silica.probe()).error).toContain('no store named "layman"');
      expect(await client(service(true, [{ id: 'layman', state: 'unreachable', problem: 'no such folder' }])).silica.probe())
        .toEqual({ reachable: true, within: true, layman: false, error: 'Silica cannot read the store: no such folder.' });
    });

    it('says when it is not reachable', async () => {
      const down = new SilicaClient(() => ({ url: 'http://127.0.0.1:1/mcp', token: '' }), (async () => { throw new TypeError('x'); }) as unknown as typeof fetch);
      expect(await down.probe()).toEqual({ reachable: false, within: false, layman: false, error: 'Silica is not reachable at http://127.0.0.1:1/mcp.' });
    });
  });
});

describe('Silica beside a containerized Layman', () => {
  const env = { LAYMAN_SILICA_URL: 'http://silica:8787/mcp', LAYMAN_SILICA_TOKEN: 't'.repeat(16) };

  it('is known by the overlay\'s token, and says when a saved URL or token is used instead', () => {
    expect(containerState({}, { url: 'http://127.0.0.1:8787/mcp', token: '' })).toBeNull();
    expect(containerState(env, { url: 'http://silica:8787/mcp', token: 't'.repeat(16) })).toEqual({ url: 'http://silica:8787/mcp', urlOverridden: false, tokenOverridden: false });
    expect(containerState(env, { url: 'http://host.docker.internal:8787/mcp', token: 'u'.repeat(16) })).toEqual({ url: 'http://silica:8787/mcp', urlOverridden: true, tokenOverridden: true });
  });

  it('is started by restarting both containers, not by the native command', () => {
    expect(startCommand('~/x/silica.config.yaml')).toBe('silica mcp --http --max-output 2000000 --config ~/x/silica.config.yaml');
    expect(startCommand('~/x/silica.config.yaml', true)).toBe('make docker-stop docker-run');
  });
});
