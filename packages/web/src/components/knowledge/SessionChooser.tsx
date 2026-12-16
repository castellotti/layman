/**
 * Choose the Knowledge tab's sessions: All sessions, the header's session, or several from the
 * recorded list (search, a harness filter, checkboxes). One session chosen here is the app's
 * ordinary choice (`setActiveSession`), so the header and the other tabs follow; several are the
 * tab's alone (`knowledgeSessions`).
 */
import React, { useMemo, useRef, useState } from 'react';
import type { RecordedSession } from '../../lib/types.js';
import { harnessLabel } from '../../lib/knowledge-format.js';
import { sessionDisplayName } from '../../lib/session-state.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { FilterChip, SearchInput } from '../primitives/index.js';
import { buttonStyle, Popover } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** Rows drawn at once: past this the list asks for a search rather than drawing a thousand rows. */
const MAX_ROWS = 200;

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export function SessionChooser({ anchor, sessions, chosen, onClose }: {
  anchor: DOMRect;
  /** The recorded sessions, newest first (the Sessions view's list). Null while it loads. */
  sessions: RecordedSession[] | null;
  /** The sessions the scope holds now (null: all). */
  chosen: string[] | null;
  onClose: () => void;
}) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const [query, setQuery] = useState('');
  const [harness, setHarness] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(chosen ?? []));
  const list = useRef<HTMLDivElement>(null);

  const harnesses = useMemo(() => [...new Set((sessions ?? []).map((s) => s.agentType))].sort(), [sessions]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (sessions ?? []).filter((s) => (harness === null || s.agentType === harness)
      && (!q || `${sessionDisplayName(s.sessionName, s.cwd, s.sessionId)} ${s.cwd} ${s.sessionId}`.toLowerCase().includes(q)));
  }, [sessions, query, harness]);

  const store = useSessionStore.getState();
  const all = () => { store.setActiveSession(null); onClose(); };
  const header = () => { store.setKnowledgeSessions(null); onClose(); };
  const apply = () => {
    const ids = [...picked];
    if (ids.length === 0) store.setActiveSession(null);
    else if (ids.length === 1) store.setActiveSession(ids[0]);
    else store.setKnowledgeSessions(ids);
    onClose();
  };
  const toggle = (id: string) => setPicked((p) => {
    const next = new Set(p);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  // ↑/↓ move between the rows' checkboxes; the list owns its arrows (`data-own-arrows`).
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const boxes = [...(list.current?.querySelectorAll<HTMLInputElement>('input[type=checkbox]') ?? [])];
    const at = boxes.indexOf(document.activeElement as HTMLInputElement);
    const next = boxes[Math.max(0, Math.min(boxes.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) { e.preventDefault(); next.focus(); }
  };

  const rowButton: React.CSSProperties = {
    display: 'block', width: '100%', textAlign: 'left', padding: sp('5px 8px'), borderRadius: rad(5), cursor: 'pointer',
    fontSize: 12, color: 'var(--text)', background: 'transparent', border: 'var(--stroke) solid transparent', fontFamily: 'var(--font-ui)',
  };
  const headerName = activeSessionId
    ? (() => { const s = sessions?.find((x) => x.sessionId === activeSessionId); return s ? sessionDisplayName(s.sessionName, s.cwd, s.sessionId) : activeSessionId.slice(0, 8); })()
    : null;
  return (
    <Popover anchor={anchor} width={420} label="Choose sessions" onClose={onClose}>
      <button type="button" onClick={all} aria-pressed={chosen === null} style={{ ...rowButton, fontWeight: chosen === null ? 600 : 400 }}>All sessions</button>
      {headerName && (
        <button type="button" onClick={header} style={rowButton}>
          This session <span style={{ color: 'var(--text-muted)' }}>· {headerName}</span>
        </button>
      )}
      <div style={{ borderTop: 'var(--stroke) solid var(--border)', margin: sp('6px 0') }} />
      <div style={{ display: 'flex', gap: sp(6), alignItems: 'center', flexWrap: 'wrap', marginBottom: sp(6) }}>
        <SearchInput value={query} onChange={setQuery} placeholder="Search sessions" flex={1} minWidth={160} />
      </div>
      {harnesses.length > 1 && (
        <div role="group" aria-label="Harness" style={{ display: 'flex', gap: sp(4), flexWrap: 'wrap', marginBottom: sp(6) }}>
          <FilterChip label="All" active={harness === null} onClick={() => setHarness(null)} />
          {harnesses.map((h) => <FilterChip key={h} label={harnessLabel(h)} active={harness === h} onClick={() => setHarness(harness === h ? null : h)} />)}
        </div>
      )}
      <div ref={list} data-own-arrows="" onKeyDown={onListKey} role="group" aria-label="Sessions" style={{ flex: 1, minHeight: 80, overflowY: 'auto' }}>
        {sessions === null ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>Reading the sessions…</div>
          : shown.length === 0 ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>No session matches.</div>
            : shown.slice(0, MAX_ROWS).map((s) => (
              <label key={s.sessionId} style={{
                display: 'flex', alignItems: 'center', gap: sp(8), padding: sp('4px 8px'), borderRadius: rad(5), cursor: 'pointer',
                background: picked.has(s.sessionId) ? 'var(--bg-selected)' : 'transparent',
              }}>
                <input type="checkbox" checked={picked.has(s.sessionId)} onChange={() => toggle(s.sessionId)} />
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--text)' }}>
                  {sessionDisplayName(s.sessionName, s.cwd, s.sessionId)}
                </span>
                <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>
                  {harnessLabel(s.agentType)} · {day(s.lastSeen)}
                </span>
              </label>
            ))}
        {shown.length > MAX_ROWS && (
          <div style={{ fontSize: 11, color: 'var(--text-faint)', padding: sp(8) }}>
            {(shown.length - MAX_ROWS).toLocaleString('en-US')} more: search to narrow the list.
          </div>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), marginTop: sp(8) }}>
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{picked.size === 0 ? 'None ticked: all sessions' : `${picked.size.toLocaleString('en-US')} ticked`}</span>
        {picked.size > 0 && <button type="button" onClick={() => setPicked(new Set())} style={buttonStyle('ghost')}>Clear</button>}
        <button type="button" onClick={apply} style={{ ...buttonStyle('plain'), marginLeft: 'auto' }}>Use these</button>
      </div>
    </Popover>
  );
}
