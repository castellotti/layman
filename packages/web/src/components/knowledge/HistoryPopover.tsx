/**
 * The kept questions, newest first: the question, when, the scope in words, how it ended, and
 * Delete. ↑/↓ move in the list and Enter opens; Delete all asks first.
 */
import React, { useEffect, useRef, useState } from 'react';
import type { KnowledgeQuerySummary } from '../../lib/knowledge-types.js';
import { agoWords } from '../../lib/knowledge-format.js';
import { scopeWords } from '../../lib/knowledge-scope.js';
import { deleteAllQuestions, deleteQuestion, listQuestions } from '../../hooks/useKnowledge.js';
import { ConfirmDialog } from '../primitives/index.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { buttonStyle, Popover } from './kui.js';
import { rad, sp } from '../../lib/density.js';

const MARK: Record<KnowledgeQuerySummary['status'], { glyph: string; word: string; color: string }> = {
  running: { glyph: '◌', word: 'running', color: 'var(--info)' },
  done: { glyph: '✓', word: 'answered', color: 'var(--ok)' },
  failed: { glyph: '✕', word: 'failed', color: 'var(--warn)' },
};

export function HistoryPopover({ anchor, name, current, onOpen, onClose }: {
  anchor: DOMRect;
  name: (id: string) => string;
  /** The question shown now. */
  current: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<KnowledgeQuerySummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const now = Date.now();

  useEffect(() => {
    let live = true;
    listQuestions()
      .then((q) => { if (live) setItems(q); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);

  const remove = async (id: string) => {
    try {
      await deleteQuestion(id);
      setItems((xs) => xs?.filter((x) => x.id !== id) ?? null);
      // The question on screen is gone: the tab shows none, rather than failing to read it again.
      if (id === current) useSessionStore.getState().showKnowledgeQuery(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const removeAll = async () => {
    setConfirmAll(false);
    try {
      await deleteAllQuestions();
      // Running questions stay (the server keeps them), and so does the one on screen if it runs.
      const shownRuns = items?.some((x) => x.id === current && x.status === 'running') ?? false;
      setItems((xs) => xs?.filter((x) => x.status === 'running') ?? null);
      if (current && !shownRuns) useSessionStore.getState().showKnowledgeQuery(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  // ↑/↓ between the rows' open buttons; the list owns its arrows.
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>('button[data-open]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) { e.preventDefault(); next.focus(); }
  };

  return (
    <Popover anchor={anchor} width={460} label="Kept questions" onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: sp(6) }}>
        <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>Kept questions</span>
        {items && items.some((x) => x.status !== 'running') && (
          <button type="button" onClick={() => setConfirmAll(true)} style={{ ...buttonStyle('ghost'), marginLeft: 'auto', height: 22 }}>Delete all</button>
        )}
      </div>
      {error && <div role="alert" style={{ fontSize: 11.5, color: 'var(--warn)', marginBottom: sp(6) }}>{error}</div>}
      {items === null ? (!error && <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>Reading…</div>)
        : items.length === 0 ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>No question asked yet. Questions are kept on this host only.</div>
          : (
            <ul ref={list} data-own-arrows="" onKeyDown={onKey} aria-label="Kept questions" style={{ margin: 0, padding: 0, overflowY: 'auto', flex: 1, minHeight: 0 }}>
              {items.map((q) => {
                const m = MARK[q.status];
                return (
                  <li key={q.id} style={{
                    listStyle: 'none', display: 'flex', alignItems: 'center', gap: sp(6), borderRadius: rad(5),
                    background: q.id === current ? 'var(--bg-selected)' : 'transparent',
                  }}>
                    <button type="button" data-open="" onClick={() => onOpen(q.id)} style={{
                      flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: sp(2), textAlign: 'left', padding: sp('5px 8px'),
                      background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'var(--font-ui)',
                    }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: sp(6), width: '100%', minWidth: 0 }}>
                        <span title={m.word} style={{ color: m.color, flexShrink: 0 }}><span aria-hidden>{m.glyph}</span><span className="sr-only">{m.word}: </span></span>
                        <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{q.question}</span>
                        <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-faint)' }}>{agoWords(q.askedAt, now)}</span>
                      </span>
                      <span style={{ fontSize: 10.5, color: 'var(--text-faint)', paddingLeft: sp(16), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>
                        {scopeWords(q.scope, name)}
                      </span>
                    </button>
                    {q.status !== 'running' && (
                      <button type="button" aria-label={`Delete “${q.question.slice(0, 40)}”`} title="Delete this question"
                        onClick={() => void remove(q.id)} style={{ ...buttonStyle('ghost'), height: 22, width: 24, padding: 0 }}>✕</button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
      {confirmAll && (
        <ConfirmDialog title="Delete all kept questions?" body="Every question kept on this host goes, with its answer and checks. Questions still running stay."
          confirmLabel="Delete all" onCancel={() => setConfirmAll(false)} onConfirm={() => void removeAll()} />
      )}
    </Popover>
  );
}
