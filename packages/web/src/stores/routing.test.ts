import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useSessionStore, viewModeForName, viewNameForMode, instanceUrlOf } from './sessionStore.js';
import { useNetStore } from './netStore.js';
import type { NetSessionSummary } from '../lib/netobs-types.js';

const summary = (token: string) => ({ token, live: false, firstSeen: 0, lastSeen: 0 }) as NetSessionSummary;
import { routeForState, historyModeFor, selectsInThread } from '../hooks/useLaymanRoute.js';
import { buildPath, parsePath, VIEW_NAMES } from '../lib/layman-url.js';
import type { TimelineEvent, EventType, LaymanConfig } from '../lib/types.js';

/**
 * Inbound (hydrateFromRoute) and outbound (routeForState) are two halves of one
 * mapping, so they are tested together: the property that matters is that a
 * hydrated route survives being read back out, or a deep link decays on the
 * first re-render.
 */

let clock = 1000;
function ev(type: EventType, data: Record<string, unknown> = {}, id?: string): TimelineEvent {
  clock += 10;
  return {
    id: id ?? `${type}-${clock}`,
    type,
    timestamp: clock,
    sessionId: 'sess-1',
    agentType: 'claude-code',
    data,
  } as TimelineEvent;
}

const TURN_EVENTS: TimelineEvent[] = [
  ev('user_prompt', { prompt: 'plug the holes' }, 'p1'),
  ev('tool_call_completed', { toolName: 'Bash' }, 't1'),
  ev('agent_response', { prompt: 'all done' }, 'r1'),
];

/** Stubs the two endpoints hydrateFromRoute reaches for. */
function stubFetch(handlers: {
  events?: TimelineEvent[];
  resolve?: unknown;
  resolveStatus?: number;
}) {
  const fetchMock = vi.fn((input: string) => {
    if (input.includes('/time-metrics')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(null) } as Response);
    }
    if (input.includes('/events')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ events: handlers.events ?? [] }),
      } as Response);
    }
    if (input.includes('/api/resolve')) {
      return Promise.resolve({
        ok: (handlers.resolveStatus ?? 200) < 400,
        json: () => Promise.resolve(handlers.resolve ?? null),
      } as Response);
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) } as Response);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  useSessionStore.setState({
    viewMode: 'dashboard',
    flowchartOpen: false,
    bookmarksOpen: false,
    promptsOpen: false,
    viewingSessionId: null,
    activeSessionId: null,
    awaitingGlove: null,
    historicalEvents: [],
    events: [],
    selectedTurnPromptEventId: null,
    selectedHighlightId: null,
    routeFolderId: null,
    routeError: null,
    routeHydrating: false,
    bookmarksScrollToEventId: null,
    expandedLogEventIds: 'all',
    config: null,
    netToken: null,
    netDest: null,
    netRange: null,
    knowledgeQueryId: null,
    knowledgeSessions: null,
    knowledgeRange: null,
    knowledgeActivity: false,
    sessions: [],
    dashboardFocusedSession: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('view name ↔ view mode', () => {
  it('round-trips every name in the URL grammar', () => {
    for (const name of VIEW_NAMES) {
      expect(viewNameForMode(viewModeForName(name))).toBe(name);
    }
  });
});

describe('instanceUrlOf', () => {
  it('prefers configured publicUrl and strips trailing slashes', () => {
    expect(instanceUrlOf({ publicUrl: 'http://nyx.local:8880/' } as LaymanConfig))
      .toBe('http://nyx.local:8880');
  });

  it('falls back to the browsing origin when publicUrl is empty', () => {
    // Correct for the single-machine case and for a hub browsed over the LAN.
    // Tests run under the node environment, so the origin has to be stubbed.
    vi.stubGlobal('window', { location: { origin: 'http://nyx.local:8880' } });
    expect(instanceUrlOf({ publicUrl: '' } as LaymanConfig)).toBe('http://nyx.local:8880');
    expect(instanceUrlOf(null)).toBe('http://nyx.local:8880');
  });
});

describe('hydrateFromRoute', () => {
  it('opens a session transcript and loads its recorded events', async () => {
    stubFetch({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'sess-1' }, {});

    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('sessions');
    expect(state.bookmarksOpen).toBe(true);
    expect(state.viewingSessionId).toBe('sess-1');
    expect(state.historicalEvents).toHaveLength(3);
    expect(state.routeError).toBeNull();
    expect(state.routeHydrating).toBe(false);
  });

  it('focuses the addressed turn and marks it for scrolling', async () => {
    stubFetch({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'turn', sessionId: 'sess-1', promptEventId: 'p1' }, {},
    );

    const state = useSessionStore.getState();
    expect(state.selectedTurnPromptEventId).toBe('p1');
    expect(state.bookmarksScrollToEventId).toBe('p1');
  });

  it('canonicalises a collapsed duplicate prompt id to the surviving turn', async () => {
    // A link minted before the duplicate-collapse fix names the second copy.
    stubFetch({
      events: [
        ev('user_prompt', { prompt: 'go' }, 'dup-a'),
        ev('user_prompt', { prompt: 'go' }, 'dup-b'),
        ev('agent_response', { prompt: 'done' }, 'dup-r'),
      ],
    });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'turn', sessionId: 'sess-1', promptEventId: 'dup-b' }, {},
    );

    expect(useSessionStore.getState().selectedTurnPromptEventId).toBe('dup-a');
    expect(useSessionStore.getState().routeError).toBeNull();
  });

  it('falls back to live in-memory events when nothing is recorded', async () => {
    // sessionRecording off: the session exists only in the live store.
    stubFetch({ events: [] });
    useSessionStore.setState({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'sess-1' }, {});

    expect(useSessionStore.getState().historicalEvents).toHaveLength(3);
    expect(useSessionStore.getState().routeError).toBeNull();
  });

  it('reports an unknown session against the named instance', async () => {
    stubFetch({ events: [] });
    useSessionStore.setState({ config: { publicUrl: 'http://nyx.local:8880' } as LaymanConfig });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'ghost-session' }, {});

    const { routeError, routeHydrating } = useSessionStore.getState();
    expect(routeError?.message).toContain('ghost-se');
    expect(routeError?.instanceUrl).toBe('http://nyx.local:8880');
    expect(routeHydrating).toBe(false);
  });

  it('reports a turn that is not in the session it names', async () => {
    stubFetch({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'turn', sessionId: 'sess-1', promptEventId: 'not-a-prompt' }, {},
    );

    expect(useSessionStore.getState().routeError?.message).toContain('not-a-pr');
  });

  it('routes an event id into the transcript, scrolled to that event', async () => {
    stubFetch({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'event', sessionId: 'sess-1', eventId: 't1' }, {},
    );

    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('sessions');
    expect(state.bookmarksScrollToEventId).toBe('t1');
  });

  it('honours ?view=logs by opening the live Logs view instead', async () => {
    stubFetch({ events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'event', sessionId: 'sess-1', eventId: 't1' }, { view: 'logs' },
    );

    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('stream');
    expect(state.activeSessionId).toBe('sess-1');
    expect(state.scrollToEventId).toBe('t1');
    expect(state.logsOverride).toBe(true);
  });

  it('selects a highlight in the Prompts view', async () => {
    stubFetch({ resolve: { kind: 'highlight', id: 'h1', sessionId: 'sess-1', promptEventId: 'p1' } });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'highlight', highlightId: 'h1' }, {});

    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('prompts');
    expect(state.selectedHighlightId).toBe('h1');
  });

  it('opens a highlight as its underlying turn when ?view says so', async () => {
    stubFetch({
      resolve: { kind: 'highlight', id: 'h1', sessionId: 'sess-1', promptEventId: 'p1' },
      events: TURN_EVENTS,
    });

    await useSessionStore.getState().hydrateFromRoute(
      { kind: 'highlight', highlightId: 'h1' }, { view: 'sessions' },
    );

    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('sessions');
    expect(state.selectedTurnPromptEventId).toBe('p1');
  });

  it('resolves a bookmark to the session it points at', async () => {
    stubFetch({ resolve: { kind: 'bookmark', id: 'b1', sessionId: 'sess-1' }, events: TURN_EVENTS });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'bookmark', bookmarkId: 'b1' }, {});

    expect(useSessionStore.getState().viewingSessionId).toBe('sess-1');
  });

  it('sends a highlight folder to Prompts and a bookmark folder to Sessions', async () => {
    stubFetch({ resolve: { kind: 'highlight_folder', id: 'hf1' } });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'folder', folderId: 'hf1' }, {});
    expect(useSessionStore.getState().viewMode).toBe('prompts');
    expect(useSessionStore.getState().routeFolderId).toBe('hf1');

    stubFetch({ resolve: { kind: 'folder', id: 'f1' } });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'folder', folderId: 'f1' }, {});
    expect(useSessionStore.getState().viewMode).toBe('sessions');
    expect(useSessionStore.getState().routeFolderId).toBe('f1');
  });

  it('reports an id this instance cannot resolve', async () => {
    stubFetch({ resolve: null, resolveStatus: 404 });

    await useSessionStore.getState().hydrateFromRoute({ kind: 'bookmark', bookmarkId: 'nope1234' }, {});

    expect(useSessionStore.getState().routeError).not.toBeNull();
  });

  it('applies ?view to the dashboard route', async () => {
    stubFetch({});

    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'flow' });

    expect(useSessionStore.getState().viewMode).toBe('flowchart');
    expect(useSessionStore.getState().flowchartOpen).toBe(true);
  });
});

describe('routeForState', () => {
  it('emits the turn address while a turn is selected, the session address otherwise', () => {
    useSessionStore.setState({ viewMode: 'sessions', viewingSessionId: 'sess-1', selectedTurnPromptEventId: 'p1' });
    expect(routeForState(useSessionStore.getState()).route)
      .toEqual({ kind: 'turn', sessionId: 'sess-1', promptEventId: 'p1' });

    useSessionStore.setState({ selectedTurnPromptEventId: null });
    expect(routeForState(useSessionStore.getState()).route)
      .toEqual({ kind: 'session', sessionId: 'sess-1' });
  });

  it('emits the highlight address from the Prompts view', () => {
    useSessionStore.setState({ viewMode: 'prompts', selectedHighlightId: 'h1' });
    expect(routeForState(useSessionStore.getState()).route)
      .toEqual({ kind: 'highlight', highlightId: 'h1' });
  });

  it('emits ?view for the live views and a bare path for the dashboard', () => {
    useSessionStore.setState({ viewMode: 'stream' });
    const logs = routeForState(useSessionStore.getState());
    expect(buildPath(logs.route, logs.opts)).toBe('/?view=logs');

    useSessionStore.setState({ viewMode: 'dashboard' });
    const dashboard = routeForState(useSessionStore.getState());
    expect(buildPath(dashboard.route, dashboard.opts)).toBe('/');
  });

  it('addresses the session when Logs/Flow are showing one', () => {
    useSessionStore.setState({ viewMode: 'stream', activeSessionId: 'sess-1' });
    const logs = routeForState(useSessionStore.getState());
    expect(buildPath(logs.route, logs.opts)).toBe('/s/sess-1?view=logs');

    useSessionStore.setState({ viewMode: 'flowchart', activeSessionId: 'sess-1' });
    const flow = routeForState(useSessionStore.getState());
    expect(buildPath(flow.route, flow.opts)).toBe('/s/sess-1?view=flow');

    useSessionStore.setState({ viewMode: 'activity', activeSessionId: 'sess-1' });
    const activity = routeForState(useSessionStore.getState());
    expect(buildPath(activity.route, activity.opts)).toBe('/s/sess-1?view=activity');
  });

  it('opens a session in the activity map from /s/<id>?view=activity', async () => {
    stubFetch({ events: TURN_EVENTS });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'sess-1' }, { view: 'activity' });
    const state = useSessionStore.getState();
    expect(state.viewMode).toBe('activity');
    expect(state.activeSessionId).toBe('sess-1');
    expect(state.flowchartOpen).toBe(false);
  });

  it('emits the folder address while a folder is open', () => {
    useSessionStore.setState({ viewMode: 'sessions', routeFolderId: 'f1' });
    expect(routeForState(useSessionStore.getState()).route)
      .toEqual({ kind: 'folder', folderId: 'f1' });
  });

  it('never re-emits arrival-only options', () => {
    // ?play=1 must not be re-broadcast on unrelated state changes or a deep link
    // would re-trigger speech every render.
    useSessionStore.setState({ viewMode: 'sessions', viewingSessionId: 'sess-1', selectedTurnPromptEventId: 'p1' });
    expect(routeForState(useSessionStore.getState()).opts).toEqual({});
  });
});

describe('hydrate → read back', () => {
  it('a hydrated turn deep link rebuilds the same path', async () => {
    stubFetch({ events: TURN_EVENTS });
    const path = '/s/sess-1/t/p1';

    const parsed = parsePath(path);
    await useSessionStore.getState().hydrateFromRoute(parsed!.route, parsed!.opts);

    const { route, opts } = routeForState(useSessionStore.getState());
    expect(buildPath(route, opts)).toBe(path);
  });

  it('a hydrated Logs deep link rebuilds the same path', async () => {
    stubFetch({ events: TURN_EVENTS });
    const path = '/s/sess-1?view=logs';

    const parsed = parsePath(path);
    await useSessionStore.getState().hydrateFromRoute(parsed!.route, parsed!.opts);

    const { route, opts } = routeForState(useSessionStore.getState());
    expect(buildPath(route, opts)).toBe(path);
  });

  it('a hydrated folder deep link rebuilds the same path', async () => {
    stubFetch({ resolve: { kind: 'folder', id: 'f1' } });
    const path = '/f/f1';

    const parsed = parsePath(path);
    await useSessionStore.getState().hydrateFromRoute(parsed!.route, parsed!.opts);

    const { route, opts } = routeForState(useSessionStore.getState());
    expect(buildPath(route, opts)).toBe(path);
  });

  it('leaving a session for the dashboard drops the stale folder/turn state', async () => {
    stubFetch({ resolve: { kind: 'folder', id: 'f1' } });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'folder', folderId: 'f1' }, {});
    expect(useSessionStore.getState().routeFolderId).toBe('f1');

    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, {});

    const state = useSessionStore.getState();
    expect(state.routeFolderId).toBeNull();
    expect(state.viewingSessionId).toBeNull();
    const { route, opts } = routeForState(state);
    expect(buildPath(route, opts)).toBe('/');
  });
});

describe('network views (glove)', () => {
  const readBack = () => {
    const { route, opts } = routeForState(useSessionStore.getState());
    return buildPath(route, opts);
  };

  it.each([
    '/?view=network&glove=pi-search',
    '/?view=map&glove=pi-search&dest=arxiv.org',
    '/?view=topology&glove=pi-search-review',
    '/?view=trace&glove=pi-search',
    '/?view=topology&glove=pi-search&from=2026-10-21T00:27:03.338Z&to=2026-10-22T06:09:02.474Z',
    '/?view=map&glove=pi-search&dest=arxiv.org&from=2026-10-21T08:00:00.000Z&to=now',
  ])('a hydrated %s deep link rebuilds the same path', async (path) => {
    const parsed = parsePath(path);
    await useSessionStore.getState().hydrateFromRoute(parsed!.route, parsed!.opts);
    expect(useSessionStore.getState().viewMode).toBe(parsed!.opts.view);
    expect(readBack()).toBe(path);
  });

  it('a network URL with no glove session hydrates to "pick the default"', async () => {
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'network' });
    expect(useSessionStore.getState().netToken).toBeNull();
    expect(readBack()).toBe('/?view=network');
    useSessionStore.getState().setNetToken('pi-search');
    expect(readBack()).toBe('/?view=network&glove=pi-search');
  });

  it('switching tab keeps the glove session and the selected destination', async () => {
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'network', glove: 'pi-search', dest: 'arxiv.org' });
    useSessionStore.getState().setViewMode('topology');
    expect(readBack()).toBe('/?view=topology&glove=pi-search&dest=arxiv.org');
  });

  it('choosing another glove session clears the destination selection and the time range', () => {
    useSessionStore.setState({ viewMode: 'map', netToken: 'a', netDest: 'arxiv.org', netRange: { from: 0, to: null } });
    useSessionStore.getState().setNetToken('b');
    expect(readBack()).toBe('/?view=map&glove=b');
  });

  it('filling in the default glove session keeps a range and destination the link named', async () => {
    const range = { from: Date.parse('2026-10-21T00:00:00.000Z'), to: null };
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'network', dest: 'arxiv.org', range });
    useSessionStore.getState().setNetToken('pi-search'); // what NetworkView does with the default
    expect(readBack()).toBe('/?view=network&glove=pi-search&dest=arxiv.org&from=2026-10-21T00:00:00.000Z&to=now');
  });

  it('switching tab keeps the time range; clearing it is All records again', async () => {
    const range = { from: Date.parse('2026-10-21T08:00:00.000Z'), to: Date.parse('2026-10-21T09:00:00.000Z') };
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'topology', glove: 'g', range });
    for (const mode of ['network', 'map', 'trace', 'topology'] as const) {
      useSessionStore.getState().setViewMode(mode);
      expect(useSessionStore.getState().netRange).toEqual(range);
    }
    useSessionStore.getState().setNetRange(null);
    expect(readBack()).toBe('/?view=topology&glove=g');
  });

  it('a stale folder id never outranks a network view', async () => {
    stubFetch({ resolve: { kind: 'folder', id: 'f1' } });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'folder', folderId: 'f1' }, {});
    useSessionStore.getState().setViewMode('network');
    useSessionStore.getState().setNetToken('pi-search');
    expect(readBack()).toBe('/?view=network&glove=pi-search');
  });

  describe('arriving from another view', () => {
    const gloved = (sessionId: string, sessionName: string) => ({ sessionId, cwd: '/w', lastSeen: 0, agentType: 'pi', sessionName });
    beforeEach(() => {
      useNetStore.setState({ sessions: [summary('pi-search-c0ffee'), summary('direct-c0ffee')], notObservable: [{ token: 'dark-c0ffee', harness: null }] as never, sessionsKnown: true });
    });
    afterEach(() => useNetStore.setState({ sessions: [], notObservable: [], sessionsKnown: false }));

    it('shows the gloved session being looked at, in one update, clearing the old one’s range', () => {
      const range = { from: 0, to: null };
      useSessionStore.setState({ viewMode: 'stream', netToken: 'direct-c0ffee', netDest: 'x.org', netRange: range, activeSessionId: 's1', sessions: [gloved('s1', 'pi-search-c0ffee')] });
      const states: string[] = [];
      const off = useSessionStore.subscribe(() => states.push(readBack()));
      useSessionStore.getState().setViewMode('topology');
      off();
      expect(states).toEqual(['/?view=topology&glove=pi-search-c0ffee']);
      // Between the tabs, the choice holds.
      useSessionStore.getState().setNetToken('direct-c0ffee');
      useSessionStore.getState().setViewMode('map');
      expect(readBack()).toBe('/?view=map&glove=direct-c0ffee');
    });

    it('keeps the range when it is the session already shown', () => {
      const range = { from: 5, to: null };
      useSessionStore.setState({ viewMode: 'stream', netToken: 'pi-search-c0ffee', netRange: range, activeSessionId: 's1', sessions: [gloved('s1', 'pi-search-c0ffee')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netRange).toEqual(range);
    });

    it('shows a session that is not observable, which the default would skip', () => {
      useSessionStore.setState({ viewMode: 'stream', netToken: null, activeSessionId: 's1', sessions: [gloved('s1', 'dark-c0ffee')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('dark-c0ffee');
    });

    it('from the Dashboard, uses its focused session, not the one Logs last showed', () => {
      useSessionStore.setState({ viewMode: 'dashboard', netToken: 'direct-c0ffee', activeSessionId: 's1', dashboardFocusedSession: null, sessions: [gloved('s1', 'pi-search-c0ffee')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('direct-c0ffee');
      useSessionStore.setState({ viewMode: 'dashboard', dashboardFocusedSession: 's1' });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('pi-search-c0ffee');
    });

    it('in Logs uses the session Logs shows, not a transcript opened earlier', () => {
      useSessionStore.setState({ viewMode: 'stream', netToken: null, viewingSessionId: 's2', activeSessionId: 's1',
        sessions: [gloved('s1', 'pi-search-c0ffee'), gloved('s2', 'direct-c0ffee')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('pi-search-c0ffee');
      useSessionStore.setState({ viewMode: 'sessions' });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('direct-c0ffee');
    });

    it('leaves the choice alone for a session that is not gloved, or before the glove sessions are known', () => {
      useSessionStore.setState({ viewMode: 'stream', netToken: 'direct-c0ffee', activeSessionId: 's1', sessions: [gloved('s1', 'renamed')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('direct-c0ffee');
      useNetStore.setState({ sessions: [], notObservable: [], sessionsKnown: false });
      useSessionStore.setState({ viewMode: 'stream', sessions: [gloved('s1', 'pi-search-c0ffee')] });
      useSessionStore.getState().setViewMode('network');
      expect(useSessionStore.getState().netToken).toBe('direct-c0ffee');
    });

    it('a deep link with ?glove= wins', async () => {
      useSessionStore.setState({ activeSessionId: 's1', sessions: [gloved('s1', 'direct-c0ffee')] });
      await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'topology', glove: 'pi-search-c0ffee' });
      expect(readBack()).toBe('/?view=topology&glove=pi-search-c0ffee');
    });
  });

  it('"Network for this turn" opens Topology on the session and range in one history step', () => {
    useSessionStore.setState({ viewMode: 'stream', netToken: 'other-c0ffee', netDest: 'x.org', activeSessionId: null });
    const states: string[] = [];
    const off = useSessionStore.subscribe(() => states.push(readBack()));
    useSessionStore.getState().showNetworkRange('pi-search-c0ffee', { from: Date.parse('2026-10-21T08:00:00.000Z'), to: Date.parse('2026-10-21T08:05:00.000Z') });
    off();
    expect(states).toEqual(['/?view=topology&glove=pi-search-c0ffee&from=2026-10-21T08:00:00.000Z&to=2026-10-21T08:05:00.000Z']);
  });

  it('leaving the network views keeps the choice for next time but drops it from the URL', () => {
    useSessionStore.setState({ viewMode: 'map', netToken: 'pi-search', netDest: 'arxiv.org' });
    useSessionStore.getState().setViewMode('dashboard');
    expect(readBack()).toBe('/');
    useSessionStore.getState().setViewMode('map');
    expect(readBack()).toBe('/?view=map&glove=pi-search&dest=arxiv.org');
  });
});

describe('one session across the tabs', () => {
  const readBack = () => {
    const { route, opts } = routeForState(useSessionStore.getState());
    return buildPath(route, opts);
  };
  const gloved = (sessionId: string, sessionName: string, lastSeen = 0) => ({ sessionId, cwd: '/w', lastSeen, agentType: 'pi', sessionName });
  const plain = { sessionId: 'cc1', cwd: '/w', lastSeen: 9, agentType: 'claude-code' };
  beforeEach(() => {
    const live = (token: string) => ({ ...summary(token), live: true });
    useNetStore.setState({ sessions: [live('pi-search-0bb065'), live('other-c0ffee')], notObservable: [], sessionsKnown: true });
  });
  afterEach(() => useNetStore.setState({ sessions: [], notObservable: [], sessionsKnown: false }));

  it('choosing a glove in Network opens its newest Layman session in the other tabs', () => {
    useSessionStore.setState({ viewMode: 'topology', netToken: 'other-c0ffee', activeSessionId: 'cc1',
      sessions: [plain, gloved('old', 'pi-search-0bb065', 1), gloved('new', 'pi-search-0bb065', 2)] });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    useSessionStore.getState().setViewMode('matrix2d');
    expect(useSessionStore.getState().activeSessionId).toBe('new');
    expect(readBack()).toBe('/s/new?view=matrix2d');
  });

  it('a glove with no prompt yet is chosen as itself, addressed by ?glove=, and becomes its session when it appears', () => {
    useSessionStore.setState({ viewMode: 'topology', activeSessionId: 'cc1', sessions: [plain] });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, awaitingGlove: 'pi-search-0bb065', netToken: 'pi-search-0bb065' });
    useSessionStore.getState().setViewMode('stream');
    expect(readBack()).toBe('/?view=logs&glove=pi-search-0bb065');
    // Its first prompt: pi writes the transcript and the watcher reports the session.
    useSessionStore.getState().setSessions([plain, gloved('pi1', 'pi-search-0bb065')]);
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'pi1', awaitingGlove: null });
    expect(readBack()).toBe('/s/pi1?view=logs');
  });

  it('an awaited glove is not replaced by the single-session auto-select', () => {
    useSessionStore.setState({ viewMode: 'stream', sessions: [] });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    useSessionStore.getState().setSessions([plain]);
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, awaitingGlove: 'pi-search-0bb065' });
  });

  it('a ?glove= link on a session view hydrates to the glove, or its session', async () => {
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'gibson2d', glove: 'pi-search-0bb065' });
    expect(useSessionStore.getState()).toMatchObject({ viewMode: 'gibson2d', awaitingGlove: 'pi-search-0bb065', activeSessionId: null });
    expect(readBack()).toBe('/?view=gibson2d&glove=pi-search-0bb065');
    useSessionStore.setState({ sessions: [gloved('pi1', 'pi-search-0bb065')] });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'matrix2d', glove: 'pi-search-0bb065' });
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'pi1', awaitingGlove: null });
  });

  it('choosing a gloved session in the header makes it the Network tabs’ glove; a plain one leaves the glove alone', () => {
    useSessionStore.setState({ viewMode: 'stream', netToken: 'other-c0ffee', netDest: 'x.org', awaitingGlove: 'x',
      sessions: [plain, gloved('pi1', 'pi-search-0bb065')] });
    useSessionStore.getState().setActiveSession('pi1');
    expect(useSessionStore.getState()).toMatchObject({ netToken: 'pi-search-0bb065', netDest: null, awaitingGlove: null });
    useSessionStore.getState().setActiveSession('cc1');
    expect(useSessionStore.getState().netToken).toBe('pi-search-0bb065');
  });

  it('a network ?glove= link chooses the glove for every tab, as the picker does', async () => {
    useSessionStore.setState({ activeSessionId: 'cc1', sessions: [plain, gloved('pi1', 'pi-search-0bb065')] });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'topology', glove: 'pi-search-0bb065' });
    useSessionStore.getState().setViewMode('matrix2d');
    expect(readBack()).toBe('/s/pi1?view=matrix2d');
    // A glove with no prompt yet.
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'map', glove: 'other-c0ffee' });
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, awaitingGlove: 'other-c0ffee' });
  });

  it('a glove the Network tabs filled in, or left from an earlier visit, never moves the other tabs', () => {
    // NetworkView's default (setNetToken), and a round trip through Network with a plain session open.
    useSessionStore.setState({ viewMode: 'stream', activeSessionId: 'cc1', netToken: null, sessions: [plain, gloved('pi1', 'pi-search-0bb065')] });
    useSessionStore.getState().setViewMode('topology');
    useSessionStore.getState().setNetToken('other-c0ffee');
    useSessionStore.getState().setViewMode('stream');
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'cc1', awaitingGlove: null });
    useSessionStore.getState().setViewMode('map');
    useSessionStore.getState().setViewMode('gibson2d');
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'cc1', awaitingGlove: null });
  });

  it('with nothing chosen ("All sessions"), leaving Network shows the glove it showed, not the newest live session', () => {
    useSessionStore.setState({ viewMode: 'stream', activeSessionId: null, netToken: null, sessions: [plain, gloved('pi1', 'pi-search-0bb065')] });
    useSessionStore.getState().setViewMode('topology');
    useSessionStore.getState().setNetToken('pi-search-0bb065');
    useSessionStore.getState().setViewMode('matrix2d');
    expect(readBack()).toBe('/s/pi1?view=matrix2d');
  });

  it('an ended glove with no listed session is not chosen as waiting for a prompt', () => {
    useNetStore.setState({ sessions: [summary('pi-search-0bb065')], notObservable: [], sessionsKnown: true });
    useSessionStore.setState({ viewMode: 'topology', activeSessionId: 'cc1', sessions: [plain] });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: 'cc1', awaitingGlove: null, netToken: 'pi-search-0bb065' });
  });

  it('an awaited glove stops waiting when it ends, and Back to a link without it clears it', async () => {
    useSessionStore.setState({ viewMode: 'stream', activeSessionId: null, sessions: [plain] });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    expect(useSessionStore.getState().awaitingGlove).toBe('pi-search-0bb065');
    useNetStore.setState({ sessions: [summary('pi-search-0bb065')] });
    expect(useSessionStore.getState().awaitingGlove).toBeNull();

    useNetStore.setState({ sessions: [{ ...summary('pi-search-0bb065'), live: true }] });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'logs', glove: 'pi-search-0bb065' });
    expect(useSessionStore.getState().awaitingGlove).toBe('pi-search-0bb065');
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'logs' });
    expect(useSessionStore.getState().awaitingGlove).toBeNull();
  });

  it('a session-view ?glove= link clears the old glove’s destination and range', async () => {
    useSessionStore.setState({ netToken: 'other-c0ffee', netDest: 'x.org', netRange: { from: 1, to: 2 } as never });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'logs', glove: 'pi-search-0bb065' });
    expect(useSessionStore.getState()).toMatchObject({ netToken: 'pi-search-0bb065', netDest: null, netRange: null });
  });

  it('switching to the newest session leaves an awaited glove waiting', () => {
    useSessionStore.setState({ viewMode: 'stream', sessions: [plain], activeSessionId: null,
      config: { switchToNewestSession: true } as never });
    useSessionStore.getState().pickGlove('pi-search-0bb065');
    useSessionStore.getState().setSessions([plain, { ...plain, sessionId: 'cc2', lastSeen: 10 }]);
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, awaitingGlove: 'pi-search-0bb065' });
    useSessionStore.setState({ config: null });
  });

  it('entering Network while a glove awaits its first prompt shows that glove', () => {
    useSessionStore.setState({ viewMode: 'matrix2d', netToken: 'other-c0ffee', activeSessionId: null, awaitingGlove: 'pi-search-0bb065' });
    useSessionStore.getState().setViewMode('network');
    expect(useSessionStore.getState().netToken).toBe('pi-search-0bb065');
  });
});

describe('historyModeFor', () => {
  const at = (path: string) => parsePath(path)!;
  const mode = (from: string, to: string) => {
    const next = at(to);
    return historyModeFor(at(from), next.route, next.opts);
  };

  it('replaces when only the network tab or the destination changes', () => {
    expect(mode('/?view=network&glove=a', '/?view=map&glove=a')).toBe('replace');
    expect(mode('/?view=map&glove=a', '/?view=map&glove=a&dest=x.org')).toBe('replace');
  });
  it('pushes when the glove session changes', () => {
    expect(mode('/?view=map&glove=a', '/?view=map&glove=b')).toBe('push');
  });
  it('pushes when the time range is set, changed or cleared, so Back returns to the previous one', () => {
    const r1 = '&from=2026-10-21T08:00:00.000Z&to=now';
    const r2 = '&from=2026-10-21T09:00:00.000Z&to=2026-10-21T10:00:00.000Z';
    expect(mode('/?view=map&glove=a', `/?view=map&glove=a${r1}`)).toBe('push');
    expect(mode(`/?view=map&glove=a${r1}`, `/?view=map&glove=a${r2}`)).toBe('push');
    expect(mode(`/?view=map&glove=a${r1}`, '/?view=map&glove=a')).toBe('push');
    // Switching tab within one range is still view state.
    expect(mode(`/?view=map&glove=a${r1}`, `/?view=topology&glove=a${r1}`)).toBe('replace');
  });
  it('replaces when the default glove session is filled in (no Back trap)', () => {
    expect(mode('/?view=network', '/?view=network&glove=a')).toBe('replace');
  });
  it('still pushes between Layman sessions', () => {
    expect(mode('/s/one', '/s/two')).toBe('push');
    expect(mode('/s/one', '/s/one?view=logs')).toBe('replace');
  });
});

describe('Knowledge (Silica)', () => {
  const read = () => { const r = routeForState(useSessionStore.getState()); return buildPath(r.route, r.opts); };
  const RANGE = { from: Date.parse('2026-11-02T00:00:00.000Z'), to: Date.parse('2026-11-09T00:00:00.000Z') };

  it('a kept question: /k/<id> opens the tab on it and reads back the same', async () => {
    await useSessionStore.getState().hydrateFromRoute({ kind: 'knowledge', queryId: 'q-123' }, {});
    const s = useSessionStore.getState();
    expect(s.viewMode).toBe('knowledge');
    expect(s.knowledgeQueryId).toBe('q-123');
    expect(read()).toBe('/k/q-123');
  });

  it('an old /s/<id>?view=knowledge arrives as that session for the scope, and reads back as the tab', async () => {
    useSessionStore.setState({ activeSessionId: 'header-1' });
    // A prefix is resolved to the whole id.
    stubFetch({ resolve: { kind: 'session', id: 'sess-1-full' } });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'sess-1' }, { view: 'knowledge', range: RANGE });
    const s = useSessionStore.getState();
    expect(s.viewMode).toBe('knowledge');
    expect(s.knowledgeSessions).toEqual(['sess-1-full']);
    // The header's session is not the tab's business.
    expect(s.activeSessionId).toBe('header-1');
    expect(read()).toBe('/?view=knowledge&from=2026-11-02T00:00:00.000Z&to=2026-11-09T00:00:00.000Z');
    // Shown as the tab's address, it replaces: Back must not land on the old one and push again.
    expect(historyModeFor(parsePath('/s/sess-1', '?view=knowledge'), { kind: 'dashboard' }, { view: 'knowledge', range: RANGE })).toBe('replace');
  });

  it('an old /s/<id>?view=knowledge naming no session says so rather than asking about nothing', async () => {
    stubFetch({ resolveStatus: 404 });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'session', sessionId: 'gone-123' }, { view: 'knowledge' });
    expect(useSessionStore.getState().routeError?.message).toContain('gone-123');
    expect(useSessionStore.getState().knowledgeSessions).toBeNull();
  });

  it('an old ?glove= link on the tab is that glove\'s Layman session when it has one, else ignored', async () => {
    useSessionStore.setState({ sessions: [{ sessionId: 'sess-g', sessionName: 'pi-x-abc123', cwd: '', lastSeen: 1 } as never] });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'knowledge', glove: 'pi-x-abc123' });
    expect(useSessionStore.getState().knowledgeSessions).toEqual(['sess-g']);
    useSessionStore.setState({ knowledgeSessions: null });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'knowledge', glove: 'pi-y-def456' });
    expect(useSessionStore.getState().knowledgeSessions).toBeNull();
  });

  it('/?view=knowledge leaves the header alone and keeps the tab\'s sessions', async () => {
    useSessionStore.setState({ activeSessionId: 'header-1', knowledgeSessions: ['a', 'b'] });
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'knowledge' });
    const s = useSessionStore.getState();
    expect(s.activeSessionId).toBe('header-1');
    expect(s.knowledgeSessions).toEqual(['a', 'b']);
    expect(s.knowledgeRange).toBeNull();
    expect(read()).toBe('/?view=knowledge');
  });

  it('the header\'s session is never the address', () => {
    useSessionStore.setState({ viewMode: 'knowledge', activeSessionId: 'sess-1', awaitingGlove: null, knowledgeQueryId: null });
    expect(read()).toBe('/?view=knowledge');
  });

  it('Activity is kept across Back to the tab, and left for a kept question', async () => {
    useSessionStore.setState({ viewMode: 'knowledge', knowledgeActivity: true });
    expect(read()).toBe('/?view=knowledge');
    // Back from a call opened in Logs: the list is still there.
    await useSessionStore.getState().hydrateFromRoute({ kind: 'dashboard' }, { view: 'knowledge' });
    expect(useSessionStore.getState().knowledgeActivity).toBe(true);
    await useSessionStore.getState().hydrateFromRoute({ kind: 'knowledge', queryId: 'q-1' }, {});
    expect(useSessionStore.getState().knowledgeActivity).toBe(false);
  });

  it('several sessions and the switches are tab state, never the address', () => {
    useSessionStore.setState({ viewMode: 'knowledge', activeSessionId: null, knowledgeSessions: ['a', 'b'], knowledgeInterim: true });
    expect(read()).toBe('/?view=knowledge');
  });

  it('choosing a session in the header leaves the tab\'s sessions alone', () => {
    useSessionStore.setState({ knowledgeSessions: ['a', 'b'] });
    useSessionStore.getState().setActiveSession('sess-1');
    expect(useSessionStore.getState().knowledgeSessions).toEqual(['a', 'b']);
  });

  it('an event link shown as its session replaces, so Back leaves it', () => {
    expect(historyModeFor(parsePath('/s/sess-1/e/ev-1'), { kind: 'session', sessionId: 'sess-1' }, {})).toBe('replace');
    expect(historyModeFor(parsePath('/s/sess-1/e/ev-1'), { kind: 'session', sessionId: 'sess-2' }, {})).toBe('push');
  });

  it('opening a question pushes; changing the scope replaces; a prefix made whole replaces', () => {
    const tab = parsePath('/s/sess-1', '?view=knowledge');
    expect(historyModeFor(tab, { kind: 'knowledge', queryId: 'q-1' }, {})).toBe('push');
    expect(historyModeFor(tab, { kind: 'session', sessionId: 'sess-1' }, { view: 'knowledge', range: RANGE })).toBe('replace');
    expect(historyModeFor(parsePath('/k/abcdef12'), { kind: 'knowledge', queryId: 'abcdef12-3456' }, {})).toBe('replace');
    expect(historyModeFor(parsePath('/k/abcdef12'), { kind: 'knowledge', queryId: 'ffff0000-1' }, {})).toBe('push');
    // Another exchange of the conversation shown replaces, running or not; the one this tab just made
    // (fresh, even if it has already ended) or another conversation pushes.
    const byId = {
      'q-first': { threadId: 'q-first' },
      'q-second': { threadId: 'q-first' },
      'q-third': { threadId: 'q-first' },
      'q-other': { threadId: 'q-other' },
    };
    const same = (from: string, to: string) => selectsInThread(byId, 'q-third', from, to);
    expect(selectsInThread(byId, null, 'q-second', 'q-third')).toBe(true);
    expect(historyModeFor(parsePath('/k/q-second'), { kind: 'knowledge', queryId: 'q-first' }, {}, same)).toBe('replace');
    expect(historyModeFor(parsePath('/k/q-second'), { kind: 'knowledge', queryId: 'q-third' }, {}, same)).toBe('push');
    expect(historyModeFor(parsePath('/k/q-second'), { kind: 'knowledge', queryId: 'q-other' }, {}, same)).toBe('push');
    expect(historyModeFor(parsePath('/k/q-second'), { kind: 'knowledge', queryId: 'q-unknown' }, {}, same)).toBe('push');
  });

  it('showKnowledgeQuery opens the tab on a question, and on none', () => {
    useSessionStore.getState().showKnowledgeQuery('q-9');
    expect(read()).toBe('/k/q-9');
    useSessionStore.getState().showKnowledgeQuery(null);
    expect(read()).toBe('/?view=knowledge');
  });

  it('picking a glove leaves the tab\'s sessions alone too', () => {
    useSessionStore.setState({ knowledgeSessions: ['a', 'b'] });
    useSessionStore.getState().pickGlove('pi-x-abc123');
    expect(useSessionStore.getState().knowledgeSessions).toEqual(['a', 'b']);
  });

  it('the header may auto-select while the tab is shown: the tab\'s scope stays all sessions', () => {
    useSessionStore.setState({ viewMode: 'knowledge', activeSessionId: null, knowledgeSessions: null });
    useSessionStore.getState().setSessions([{ sessionId: 'only', cwd: '', lastSeen: 1 } as never]);
    expect(useSessionStore.getState().activeSessionId).toBe('only');
    expect(useSessionStore.getState().knowledgeSessions).toBeNull();
  });

  it('is not a session view: an awaited glove is not the address, and a range change replaces', () => {
    useSessionStore.setState({ viewMode: 'knowledge', awaitingGlove: 'pi-x-abc123', knowledgeQueryId: null });
    expect(read()).toBe('/?view=knowledge');
    const cur = parsePath('/', '?view=knowledge');
    expect(historyModeFor(cur, { kind: 'dashboard' }, { view: 'knowledge', range: RANGE })).toBe('replace');
  });
});
