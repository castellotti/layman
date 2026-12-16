import { describe, it, expect } from 'vitest';
import {
  buildPath,
  buildUrl,
  parsePath,
  resolveInstanceUrl,
  type LaymanRoute,
  type RouteOptions,
} from './layman-url.js';

const ROUTES: LaymanRoute[] = [
  { kind: 'dashboard' },
  { kind: 'session', sessionId: 'sess-1' },
  { kind: 'turn', sessionId: 'sess-1', promptEventId: 'prompt-1' },
  { kind: 'event', sessionId: 'sess-1', eventId: 'evt-1' },
  { kind: 'highlight', highlightId: 'hl-1' },
  { kind: 'bookmark', bookmarkId: 'bm-1' },
  { kind: 'folder', folderId: 'fold-1' },
  { kind: 'knowledge', queryId: 'q-1' },
];

const OPTION_SETS: RouteOptions[] = [
  {},
  { view: 'logs' },
  { view: 'activity' },
  { view: 'matrix' },
  { view: 'matrix2d' },
  { view: 'matrix3d' },
  { view: 'gibson' },
  { view: 'gibson2d' },
  { view: 'gibson3d' },
  { view: 'knowledge' },
  { view: 'knowledge', range: { from: Date.parse('2026-11-02T00:00:00.000Z'), to: Date.parse('2026-11-09T00:00:00.000Z') } },
  { play: true },
  { t: 1712345678901 },
  { view: 'prompts', play: true, t: 42 },
  { view: 'network', glove: 'pi-search' },
  { view: 'map', glove: 'pi-search-review', dest: 'en.wikipedia.org' },
  { view: 'topology', glove: 'pi-search', dest: '169.254.169.254' },
  { view: 'trace', glove: 'env/with space' },
  { view: 'topology', glove: 'pi-search', range: { from: Date.parse('2026-10-21T00:27:03.338Z'), to: Date.parse('2026-10-22T06:09:02.474Z') } },
  { view: 'network', glove: 'pi-search', dest: 'arxiv.org', range: { from: Date.parse('2026-10-21T08:00:00.000Z'), to: null } },
];

describe('time ranges in the URL', () => {
  it('writes a range as readable ISO times, and until-now as `now`', () => {
    expect(buildPath({ kind: 'dashboard' }, { view: 'topology', glove: 'g', range: { from: Date.parse('2026-10-21T08:00:00.000Z'), to: null } }))
      .toBe('/?view=topology&glove=g&from=2026-10-21T08:00:00.000Z&to=now');
  });

  it('reads a missing `to` as until now, and drops a range with no start or ending before it', () => {
    expect(parsePath('/', '?from=2026-10-21T08:00:00Z')!.opts.range).toEqual({ from: Date.parse('2026-10-21T08:00:00Z'), to: null });
    expect(parsePath('/', '?to=2026-10-21T08:00:00Z')!.opts.range).toBeUndefined();
    expect(parsePath('/', '?from=nonsense&to=now')!.opts.range).toBeUndefined();
    expect(parsePath('/', '?from=2026-10-21T09:00:00Z&to=2026-10-21T08:00:00Z')!.opts.range).toBeUndefined();
    // A start before 1970, which the server would refuse, and an end that cannot be read (never widened to "now").
    expect(parsePath('/', '?from=1969-12-31T00:00:00Z&to=now')!.opts.range).toBeUndefined();
    expect(parsePath('/', '?from=2026-10-21T00:00:00Z&to=2026-10-21T01:00:0x')!.opts.range).toBeUndefined();
  });
});

describe('URL round-trip', () => {
  // The cheapest guard against the server and web copies of this grammar drifting.
  for (const route of ROUTES) {
    for (const opts of OPTION_SETS) {
      it(`survives ${route.kind} + ${JSON.stringify(opts)}`, () => {
        const parsed = parsePath(buildPath(route, opts));
        expect(parsed).not.toBeNull();
        expect(parsed!.route).toEqual(route);
        expect(parsed!.opts).toEqual(opts);
      });
    }
  }
});

describe('buildPath', () => {
  it('emits the documented shapes', () => {
    expect(buildPath({ kind: 'dashboard' })).toBe('/');
    expect(buildPath({ kind: 'session', sessionId: 'a' })).toBe('/s/a');
    expect(buildPath({ kind: 'turn', sessionId: 'a', promptEventId: 'b' })).toBe('/s/a/t/b');
    expect(buildPath({ kind: 'event', sessionId: 'a', eventId: 'b' })).toBe('/s/a/e/b');
    expect(buildPath({ kind: 'highlight', highlightId: 'a' })).toBe('/h/a');
    expect(buildPath({ kind: 'bookmark', bookmarkId: 'a' })).toBe('/b/a');
    expect(buildPath({ kind: 'folder', folderId: 'a' })).toBe('/f/a');
    expect(buildPath({ kind: 'knowledge', queryId: 'a' })).toBe('/k/a');
  });

  it('omits falsy options rather than emitting empty parameters', () => {
    expect(buildPath({ kind: 'dashboard' }, { play: false })).toBe('/');
    expect(buildPath({ kind: 'session', sessionId: 'a' }, {})).toBe('/s/a');
  });

  it('percent-encodes ids', () => {
    expect(buildPath({ kind: 'session', sessionId: 'a b/c' })).toBe('/s/a%20b%2Fc');
    expect(parsePath('/s/a%20b%2Fc')!.route).toEqual({ kind: 'session', sessionId: 'a b/c' });
  });
});

describe('buildUrl', () => {
  it('joins instance and path without doubling the slash', () => {
    const route: LaymanRoute = { kind: 'turn', sessionId: 's', promptEventId: 'p' };
    expect(buildUrl('http://nyx.local:8880', route)).toBe('http://nyx.local:8880/s/s/t/p');
    expect(buildUrl('http://nyx.local:8880/', route)).toBe('http://nyx.local:8880/s/s/t/p');
  });

  it('carries options through', () => {
    expect(buildUrl('http://h:1', { kind: 'turn', sessionId: 's', promptEventId: 'p' }, { play: true }))
      .toBe('http://h:1/s/s/t/p?play=1');
  });
});

describe('network view parameters', () => {
  it('builds the documented network deep link', () => {
    expect(buildPath({ kind: 'dashboard' }, { view: 'map', glove: 'pi-search', dest: 'arxiv.org' }))
      .toBe('/?view=map&glove=pi-search&dest=arxiv.org');
  });
  it('drops empty glove/dest values rather than keeping an empty selection', () => {
    expect(parsePath('/', '?view=network&glove=&dest=')!.opts).toEqual({ view: 'network' });
  });
});

describe('parsePath', () => {
  it('treats the root as the dashboard', () => {
    expect(parsePath('/')!.route).toEqual({ kind: 'dashboard' });
    expect(parsePath('')!.route).toEqual({ kind: 'dashboard' });
  });

  it('accepts a query passed separately or inline', () => {
    expect(parsePath('/s/a', '?view=logs')!.opts).toEqual({ view: 'logs' });
    expect(parsePath('/s/a?view=logs')!.opts).toEqual({ view: 'logs' });
  });

  it('returns null for paths outside the grammar', () => {
    expect(parsePath('/nope')).toBeNull();
    expect(parsePath('/s')).toBeNull();
    expect(parsePath('/s/a/x/b')).toBeNull();
    expect(parsePath('/s/a/t')).toBeNull();
    expect(parsePath('/s/a/t/b/c')).toBeNull();
    expect(parsePath('/h/a/b')).toBeNull();
  });

  it('ignores unknown and malformed query parameters', () => {
    expect(parsePath('/s/a', '?bogus=1&view=nonsense&t=abc')!.opts).toEqual({});
  });

  it('accepts play=true as well as play=1', () => {
    expect(parsePath('/s/a', '?play=true')!.opts).toEqual({ play: true });
  });

  it('tolerates trailing and duplicate slashes', () => {
    expect(parsePath('/s/a/')!.route).toEqual({ kind: 'session', sessionId: 'a' });
    expect(parsePath('//s//a//')!.route).toEqual({ kind: 'session', sessionId: 'a' });
  });
});

describe('resolveInstanceUrl', () => {
  it('prefers publicUrl, then hookUrl, then host:port', () => {
    const base = { host: 'localhost', port: 8880 };
    expect(resolveInstanceUrl({ ...base, publicUrl: 'http://nyx.local:8880', hookUrl: 'http://x' }))
      .toBe('http://nyx.local:8880');
    expect(resolveInstanceUrl({ ...base, hookUrl: 'http://host.docker.internal:8880' }))
      .toBe('http://host.docker.internal:8880');
    expect(resolveInstanceUrl(base)).toBe('http://localhost:8880');
  });

  it('strips trailing slashes', () => {
    expect(resolveInstanceUrl({ host: 'h', port: 1, publicUrl: 'http://nyx.local:8880/' }))
      .toBe('http://nyx.local:8880');
  });
});
