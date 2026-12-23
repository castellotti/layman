/**
 * Choose the Knowledge tab's sessions: All sessions, the header's session as a shortcut, or some
 * from the recorded list (search, a harness filter, a folder, checkboxes). The choice is the tab's alone
 * (`knowledgeSessions`): the header and the other tabs never follow it, and it never follows them.
 * What "Use these" applies is `lib/knowledge-chooser.ts`'s rule: the rows ticked and shown.
 */
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RecordedSession } from '../../lib/types.js';
import { harnessLabel } from '../../lib/knowledge-format.js';
import { applied, chooserRows, filterWords, folderTree, hiddenTicked, selectAll, shownSessions, usedIds } from '../../lib/knowledge-chooser.js';
import { FolderField } from './FolderField.js';
import { sessionDisplayName } from '../../lib/session-state.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { FilterChip, SearchInput } from '../primitives/index.js';
import { buttonStyle, moveFocusIn, Popover } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** Rows drawn at once: past this the list asks for a search rather than drawing a thousand rows. */
const MAX_ROWS = 200;
/** The popover's narrowest width, and its margin from the window's edges when the chips need more. */
const MIN_WIDTH = 420;
const EDGE = 16;

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const n = (x: number) => x.toLocaleString('en-US');
/** A footer button's style, disabled or not: the popover is portalled outside every disabled rule. */
const footerButton = (kind: 'ghost' | 'plain', disabled: boolean): React.CSSProperties => ({
  ...buttonStyle(kind), ...(disabled ? { opacity: 0.45, cursor: 'not-allowed' } : {}),
});

export function SessionChooser({ anchor, sessions, chosen, onClose }: {
  anchor: DOMRect;
  /** The recorded sessions, newest first (the Sessions view's list). Null while it loads. */
  sessions: RecordedSession[] | null;
  /** The sessions the scope holds now (null: all). */
  chosen: string[] | null;
  onClose: () => void;
}) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const live = useSessionStore((s) => s.sessions);
  const [query, setQuery] = useState('');
  const [harness, setHarness] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  // The scope's own sessions are ticked to begin with; none for all sessions.
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(chosen ?? []));
  const list = useRef<HTMLDivElement>(null);

  // The chosen sessions the recorded list lacks are rows too (read once per visit, it misses newer ones).
  // Read once, with the chooser: the live list changing under it must not move the rows.
  const [liveAtOpen] = useState(() => live);
  const { rows: all, unrecorded } = useMemo(() => chooserRows(sessions ?? [], sessions ? chosen : null, liveAtOpen), [sessions, chosen, liveAtOpen]);
  const harnesses = useMemo(() => [...new Set(all.map((s) => s.agentType).filter(Boolean))].sort(), [all]);
  const folders = useMemo(() => folderTree(all), [all]);
  const filters = useMemo(() => ({ query, harness, folder }), [query, harness, folder]);
  const shown = useMemo(() => shownSessions(all, filters), [all, filters]);
  // Walked once per tick or filter change, not at every render (a refit of the width re-renders too).
  const { used, hidden, result } = useMemo(() => ({
    used: usedIds(ticked, shown).length,
    hidden: hiddenTicked(ticked, shown, all),
    result: sessions === null ? 'none' as const : applied(ticked, shown, all.length),
  }), [ticked, shown, all, sessions]);

  // As wide as the harness chips need on one row, within the window: measured, since labels, the chosen
  // chip's weight and density vary. The chips' own box is watched, so any of them changing refits.
  const chips = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(MIN_WIDTH);
  useLayoutEffect(() => {
    const row = chips.current;
    if (!row) return;
    const fit = () => {
      const box = row.parentElement;
      const last = row.lastElementChild;
      if (!box || !last) return;
      // The chips' extent from the row's start (not scrollWidth, which rounds), plus the popover's padding.
      const need = last.getBoundingClientRect().right - row.getBoundingClientRect().left + row.scrollLeft;
      const chrome = box.getBoundingClientRect().width - row.clientWidth;
      setWidth(Math.min(Math.max(MIN_WIDTH, Math.ceil(need + chrome + 1)), window.innerWidth - 2 * EDGE));
    };
    fit();
    const ro = new ResizeObserver(fit);
    for (const c of row.children) ro.observe(c);
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, [harnesses]);

  const store = useSessionStore.getState();
  const choose = (ids: string[] | null) => { store.setKnowledgeSessions(ids); onClose(); };
  const toggle = (id: string) => setTicked((p) => {
    const next = new Set(p);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const rowButton: React.CSSProperties = {
    display: 'block', width: '100%', textAlign: 'left', padding: sp('5px 8px'), borderRadius: rad(5), cursor: 'pointer',
    fontSize: 12, color: 'var(--text)', background: 'transparent', border: 'var(--stroke) solid transparent', fontFamily: 'var(--font-ui)',
  };
  const headerName = activeSessionId
    ? (() => { const s = all.find((x) => x.sessionId === activeSessionId); return s ? sessionDisplayName(s.sessionName, s.cwd, s.sessionId) : activeSessionId.slice(0, 8); })()
    : null;
  const thisPressed = activeSessionId !== null && chosen?.length === 1 && chosen[0] === activeSessionId;
  return (
    <Popover anchor={anchor} width={width} label="Choose sessions" onClose={onClose}>
      <button type="button" onClick={() => choose(null)} aria-pressed={chosen === null} style={{ ...rowButton, fontWeight: chosen === null ? 600 : 400 }}>All sessions</button>
      {activeSessionId && (
        <button type="button" onClick={() => choose([activeSessionId])} aria-pressed={thisPressed} style={{ ...rowButton, fontWeight: thisPressed ? 600 : 400 }}>
          This session <span style={{ color: 'var(--text-muted)' }}>· {headerName}</span>
        </button>
      )}
      <div style={{ borderTop: 'var(--stroke) solid var(--border)', margin: sp('6px 0') }} />
      <div style={{ display: 'flex', gap: sp(6), alignItems: 'center', marginBottom: sp(6) }}>
        <SearchInput value={query} onChange={setQuery} placeholder="Search sessions" flex={1} minWidth={160} />
      </div>
      <FolderField folders={folders} folder={folder} onChange={setFolder} />
      {/* Always mounted (hidden with one harness) so the popover's width is measured from it; scrolls only past the window. */}
      <div ref={chips} role="group" aria-label="Harness" style={{
        display: harnesses.length > 1 ? 'flex' : 'none', flexWrap: 'nowrap', whiteSpace: 'nowrap', gap: sp(4), marginBottom: sp(6), overflowX: 'auto', flexShrink: 0,
      }}>
        {/* A chip never shrinks: its label stays on one line and the row is measured at its full width. */}
        <span style={{ flexShrink: 0 }}><FilterChip label="All" active={harness === null} onClick={() => setHarness(null)} /></span>
        {harnesses.map((h) => (
          <span key={h} style={{ flexShrink: 0 }}>
            <FilterChip label={harnessLabel(h)} active={harness === h} onClick={() => setHarness(harness === h ? null : h)} />
          </span>
        ))}
      </div>
      <div ref={list} data-own-arrows="" onKeyDown={(e) => moveFocusIn(list.current, 'input[type=checkbox]', e)} role="group" aria-label="Sessions" style={{ flex: 1, minHeight: 80, overflowY: 'auto' }}>
        {sessions === null ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>Reading the sessions…</div>
          : shown.length === 0 ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>No session matches.</div>
            : shown.slice(0, MAX_ROWS).map((s) => (
              <label key={s.sessionId} style={{
                display: 'flex', alignItems: 'center', gap: sp(8), padding: sp('4px 8px'), borderRadius: rad(5), cursor: 'pointer',
                background: ticked.has(s.sessionId) ? 'var(--bg-selected)' : 'transparent',
              }}>
                <input type="checkbox" checked={ticked.has(s.sessionId)} onChange={() => toggle(s.sessionId)} />
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--text)' }}>
                  {sessionDisplayName(s.sessionName, s.cwd, s.sessionId)}
                </span>
                <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>
                  {[s.agentType ? harnessLabel(s.agentType) : '', unrecorded.has(s.sessionId) ? 'not recorded yet' : day(s.lastSeen)].filter(Boolean).join(' · ')}
                </span>
              </label>
            ))}
        {shown.length > MAX_ROWS && (
          <div style={{ fontSize: 11, color: 'var(--text-faint)', padding: sp(8) }}>
            {n(shown.length - MAX_ROWS)} more: search to narrow the list. Select all ticks them too.
          </div>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), marginTop: sp(8) }}>
        <button type="button" onClick={() => setTicked(selectAll(ticked, shown))} disabled={shown.length === 0}
          title={`Tick every session shown (${n(shown.length)})`} style={footerButton('ghost', shown.length === 0)}>Select all</button>
        <button type="button" onClick={() => setTicked(new Set())} disabled={ticked.size === 0} style={footerButton('ghost', ticked.size === 0)}>Clear</button>
        {/* The reason Use these is disabled is said here in words, not only in its title, which a disabled button never shows to a keyboard. */}
        <span aria-live="polite" style={{ flex: 1, minWidth: 0, fontSize: 11, color: 'var(--text-muted)' }}>
          {sessions === null ? '' : used === 0 ? 'None ticked: tick sessions, or choose All sessions' : `${n(used)} ticked`}
          {sessions !== null && hidden > 0 && (
            <span style={{ color: 'var(--warn)' }}> · {n(hidden)} hidden by the {filterWords(filters)}, not used</span>
          )}
        </span>
        <button type="button" disabled={result === 'none'} onClick={() => { if (result !== 'none') choose(result); }}
          title={result === null ? 'Every session is ticked: asks about all sessions' : undefined}
          style={footerButton('plain', result === 'none')}>Use these</button>
      </div>
    </Popover>
  );
}
