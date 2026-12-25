/**
 * The Knowledge tab (Silica): questions to the knowledge store made from Layman's records, each
 * fact checked against its record by Silica. Three bands: the scope, the question, and the
 * conversation (a question, its follow-ups and re-answers) beside the selected exchange's checks.
 *
 * The selection (scope, question shown) lives in `sessionStore`, so the address names it and it
 * survives leaving the tab; the questions are in `knowledgeStore`, fed by `knowledge:query` frames.
 * Nothing here polls: the status is read on mount, on focus, when a store operation or a question
 * ends, and on the refresh button.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { RecordedSession } from '../../lib/types.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { useKnowledgeStatus } from '../../hooks/useKnowledgeStatus.js';
import { useAsk, useKnowledgeActivity, useKnowledgeQuery, useKnowledgeScopeInfo, useKnowledgeThread } from '../../hooks/useKnowledge.js';
import { scopeOf, scopeWords, thoroughRefusal } from '../../lib/knowledge-scope.js';
import { silicaLine } from '../../lib/knowledge-format.js';
import { sessionDisplayName } from '../../lib/session-state.js';
import { useGloveToken } from '../network/NetworkForTurn.js';
import { NetTipHost } from '../network/NetTip.js';
import { ScopeBar } from './ScopeBar.js';
import { AnswerPane } from './AnswerPane.js';
import { ChecksPane } from './ChecksPane.js';
import { HistoryPopover } from './HistoryPopover.js';
import { ActivityPane } from './ActivityPane.js';
import { SegmentedControl } from '../primitives/index.js';
import { buttonStyle, Centered, CommandLine } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** Below this width the answer and its checks stack. */
const STACK_BELOW_PX = 900;

export default function KnowledgeView() {
  const config = useSessionStore((s) => s.config);
  if (!config) return <Centered>Reading the settings…</Centered>;
  if (config.silica?.enabled !== true) {
    // Reached by a link (`?view=knowledge`, `/k/<id>`) while the extension is off: say so, never redirect.
    return (
      <Centered>
        <span>Silica is turned off, so there is no Knowledge tab. Turn it on in Settings → Extensions → Silica.</span>
        <button type="button" onClick={() => useSessionStore.getState().openSettings('silica')} style={buttonStyle('plain')}>Open Settings → Silica</button>
      </Centered>
    );
  }
  return <KnowledgePane />;
}

/** Recorded sessions, for names and the chooser: the Sessions view's list, read once per visit. */
function useRecordedSessions(): RecordedSession[] | null {
  const [list, setList] = useState<RecordedSession[] | null>(null);
  useEffect(() => {
    let live = true;
    void fetch('/api/bookmarks/sessions')
      .then((r) => r.json())
      .then((d: { sessions?: RecordedSession[] }) => { if (live) setList(d.sessions ?? []); })
      .catch(() => { if (live) setList([]); });
    return () => { live = false; };
  }, []);
  return list;
}

function KnowledgePane() {
  const { status, error: statusError, refresh, test, testing } = useKnowledgeStatus(true);
  const activity = useSessionStore((s) => s.knowledgeActivity);
  // Activity is read again on its Refresh, on focus and when a question ends.
  const [activityBump, setActivityBump] = useState(0);
  // Read again when the window comes back: the service may have been started meanwhile.
  useEffect(() => {
    const onFocus = () => { refresh(); setActivityBump((n) => n + 1); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const sel = useSessionStore(useShallow((s) => ({
    knowledgeSessions: s.knowledgeSessions,
    knowledgeRange: s.knowledgeRange, knowledgeInterim: s.knowledgeInterim, knowledgeTools: s.knowledgeTools,
    knowledgeThorough: s.knowledgeThorough,
  })));
  const thoroughCap = useSessionStore((s) => s.config?.silica?.thoroughSessions ?? 40);
  const queryId = useSessionStore((s) => s.knowledgeQueryId);
  const scope = useMemo(() => scopeOf(sel), [sel]);
  const live = useSessionStore((s) => s.sessions);
  const recorded = useRecordedSessions();
  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of recorded ?? []) m.set(s.sessionId, sessionDisplayName(s.sessionName, s.cwd, s.sessionId));
    for (const s of live) m.set(s.sessionId, sessionDisplayName(s.sessionName, s.cwd, s.sessionId));
    return m;
  }, [recorded, live]);
  const name = useCallback((id: string) => names.get(id) ?? id.slice(0, 8), [names]);
  const one = scope.sessions?.length === 1 ? scope.sessions[0] : null;
  const recordedName = one ? recorded?.find((s) => s.sessionId === one)?.sessionName ?? null : null;
  const gloveToken = useGloveToken(one, recordedName);

  const ready = status !== null && status.store.exists && !status.store.foreign;
  // `query` is the selected exchange; `thread` its whole conversation.
  const { query, error: queryError } = useKnowledgeQuery(ready, queryId,
    (full) => useSessionStore.setState({ knowledgeQueryId: full }));
  const thread = useKnowledgeThread(ready, query);
  // A question that ends changes what is behind: the counts and the status are read again.
  const [bump, setBump] = useState(0);
  const ended = query !== null && query.status !== 'running';
  useEffect(() => {
    if (!ended) return;
    setBump((n) => n + 1);
    refresh();
  }, [ended, query?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const { info, error: infoError, stale } = useKnowledgeScopeInfo(ready, scope, bump + (status?.store.updatedAt ?? 0));
  // Activity needs no store: the questions are kept apart from it and the calls are Layman's records.
  const { rows: activityRows, error: activityError } = useKnowledgeActivity(activity, scope, bump + activityBump);

  const [question, setQuestion] = useState('');
  const { asking, error: askError, ask: askScope } = useAsk();
  const silica = status ? silicaLine(status.silica) : null;
  const blocked = status === null ? (statusError ? 'The store’s state could not be read' : 'Reading the store’s state…')
    : !ready ? 'Generate the store first'
    : silica && !silica.ok ? 'Silica is not reachable: start it, then ask'
      : !stale && info?.tooWide ? 'Narrow the time range or choose fewer sessions'
        : !stale && info && info.turns === 0 ? 'No turns in this scope: widen it'
          : !stale && info && scope.thorough ? thoroughRefusal(info.sessions, thoroughCap)
            : null;
  const ask = async () => {
    const q = question.trim();
    if (!q || blocked || asking) return;
    if (await askScope(q, scope)) setQuestion('');
  };
  // What a question will cover, before it is asked: the scope is the tab's own and easy to forget.
  const scopeLine = `Asking: ${scopeWords(scope, name)}`;

  const [historyAt, setHistoryAt] = useState<DOMRect | null>(null);
  const closeHistory = useCallback(() => setHistoryAt(null), []);

  // The sources open, the one a citation points at, and a request to bring one into view.
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [lit, setLit] = useState<number | null>(null);
  const [scrollTo, setScrollTo] = useState<{ n: number; at: number } | null>(null);
  // A citation of another exchange than the selected: it is selected, then its source opened here.
  const pendingOpen = useRef<{ id: string; n: number } | null>(null);
  useEffect(() => {
    const p = pendingOpen.current;
    pendingOpen.current = null;
    setLit(null);
    if (p && p.id === queryId) {
      setOpen(new Set([p.n]));
      setScrollTo({ n: p.n, at: Date.now() });
    } else {
      setOpen(new Set());
    }
  }, [queryId]);
  const toggle = useCallback((n: number) => setOpen((o) => { const x = new Set(o); if (x.has(n)) x.delete(n); else x.add(n); return x; }), []);
  const select = useCallback((id: string) => useSessionStore.getState().showKnowledgeQuery(id), []);
  const openFact = useCallback((id: string, n: number) => {
    if (id !== queryId) {
      pendingOpen.current = { id, n };
      select(id);
      return;
    }
    setOpen((o) => new Set(o).add(n));
    setScrollTo({ n, at: Date.now() });
  }, [queryId, select]);

  // Stacked below 900 px of the tab's own width, not the window's.
  const body = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStacked(e.contentRect.width < STACK_BELOW_PX));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const content = (() => {
    if (activity) {
      return <ActivityPane rows={activityRows} error={activityError} name={name} onRefresh={() => setActivityBump((n) => n + 1)} />;
    }
    if (status === null) return <Centered>{statusError ? `The store’s state could not be read: ${statusError}` : 'Reading the store’s state…'}</Centered>;
    if (status.store.foreign) {
      return (
        <Centered>
          <span>The store folder ({status.store.dir}) holds something else. Choose an empty folder, or one that holds a Layman store.</span>
          <button type="button" onClick={() => useSessionStore.getState().openSettings('silica')} style={buttonStyle('plain')}>Open Settings → Silica</button>
        </Centered>
      );
    }
    if (!status.store.exists) {
      return (
        <Centered>
          <span>There is no knowledge store yet. Generate it from Layman’s records in Settings → Extensions → Silica.</span>
          <button type="button" onClick={() => useSessionStore.getState().openSettings('silica')} style={buttonStyle('plain')}>Generate the store</button>
        </Centered>
      );
    }
    if (queryId && !query) {
      return <Centered>{queryError ? `This question could not be read: ${queryError}` : 'Reading the question…'}</Centered>;
    }
    if (!query) {
      return (
        <Centered>
          <span style={{ maxWidth: 560 }}>
            Ask about what was said in these sessions. Silica checks every record it finds against Layman’s own,
            and the answer cites the records it used.
          </span>
          {silica && !silica.ok && <StartSilica text={silica.text} command={status.silica.start} />}
        </Centered>
      );
    }
    return (
      // data-print-stream: the print rules un-clip it and its panes, so the whole answer and every source print.
      <div data-print-stack="" data-print-stream="" style={{
        flex: 1, minHeight: 0, display: 'flex', flexDirection: stacked ? 'column' : 'row', overflow: stacked ? 'auto' : 'hidden',
      }}>
        <div style={{ flex: stacked ? 'none' : '3 1 0', minWidth: 0, overflowY: stacked ? 'visible' : 'auto', padding: sp('16px 20px') }}>
          {/* Keyed by the conversation: its own state (the follow-up's text, errors) must not follow to another. */}
          <AnswerPane key={query.threadId} thread={thread.length > 0 ? thread : [query]} selectedId={query.id} status={status} name={name}
            blocked={blocked} scope={scope} scopeLine={scopeLine} onSelect={select} onHoverFact={setLit} onOpenFact={openFact} />
        </div>
        <div style={{
          flex: stacked ? 'none' : '2 1 0', minWidth: 0, overflowY: stacked ? 'visible' : 'auto', padding: sp('16px 20px'),
          borderLeft: stacked ? 'none' : 'var(--stroke) solid var(--border)', borderTop: stacked ? 'var(--stroke) solid var(--border)' : 'none',
          background: 'var(--bg-raised)',
        }}>
          <ChecksPane query={query} open={open} onToggle={toggle} lit={lit} scrollTo={scrollTo} />
        </div>
      </div>
    );
  })();

  return (
    <div style={{ flex: 1, minHeight: 0, height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--bg)' }}>
      <ScopeBar scope={scope} name={name} recorded={recorded} gloveToken={gloveToken} info={ready ? info : null} stale={stale}
        infoError={infoError} status={status} onProbe={() => void test()} probing={testing} />
      <form data-print-hide="" onSubmit={(e) => { e.preventDefault(); void ask(); }} style={{
        display: 'flex', alignItems: 'center', gap: sp(8), padding: sp('8px 16px'), flexShrink: 0, borderBottom: 'var(--stroke) solid var(--border)',
      }}>
        {/* "Query", not "Ask": the row's submit button is Ask, and two buttons of one name read as one. */}
        <SegmentedControl options={[{ value: 'ask', label: 'Query' }, { value: 'activity', label: 'Activity' }]}
          value={activity ? 'activity' : 'ask'} onChange={(v) => useSessionStore.getState().setKnowledgeActivity(v === 'activity')} />
        {/* With a conversation shown, this starts another (a follow-up is asked below the last answer). */}
        <input type="text" aria-label={query ? 'New question' : 'Question'} value={question} onChange={(e) => setQuestion(e.target.value)}
          disabled={blocked !== null} placeholder={blocked ?? (query ? 'New question about these sessions…' : 'Ask about these sessions…')}
          style={{
            // A floor, or the scope line beside it takes the whole row on a narrow tab and the field vanishes.
            flex: 1, minWidth: 160, height: 30, padding: sp('0 10px'), fontSize: 13, fontFamily: 'var(--font-ui)', color: 'var(--text)',
            background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(6), outline: 'none',
          }} />
        {!activity && (
          <span title={scopeLine} style={{
            flexShrink: 1, minWidth: 0, maxWidth: '38%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontSize: 11.5, color: 'var(--text-muted)',
          }}>
            {scopeLine}
          </span>
        )}
        <button type="submit" disabled={blocked !== null || asking || !question.trim()} style={{ ...buttonStyle('primary'), opacity: blocked || !question.trim() ? 0.5 : 1 }}>Ask</button>
        <button type="button" data-popover-button="" aria-haspopup="dialog" aria-expanded={historyAt !== null} disabled={!ready}
          onClick={(e) => setHistoryAt(historyAt ? null : e.currentTarget.getBoundingClientRect())} style={buttonStyle('plain')}>History</button>
      </form>
      {askError && <div role="alert" style={{ padding: sp('6px 16px'), fontSize: 12, color: 'var(--warn)', borderBottom: 'var(--stroke) solid var(--border)' }}>{askError}</div>}
      <div ref={body} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>{content}</div>
      {historyAt && (
        <HistoryPopover anchor={historyAt} name={name} current={query?.threadId ?? null} onClose={closeHistory}
          onOpen={(id) => { closeHistory(); useSessionStore.getState().showKnowledgeQuery(id); }} />
      )}
      <NetTipHost />
    </div>
  );
}

/** Silica not reachable: what the probe found and the command that starts it. */
function StartSilica({ text, command }: { text: string; command: string }) {
  return (
    <div style={{ maxWidth: 640, display: 'flex', flexDirection: 'column', gap: sp(6), fontSize: 12, color: 'var(--warn)' }}>
      <span>{text}</span>
      <span style={{ color: 'var(--text-muted)' }}>Start it with:</span>
      <CommandLine command={command} />
    </div>
  );
}
