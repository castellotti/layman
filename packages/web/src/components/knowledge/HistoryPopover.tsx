/**
 * The kept conversations, newest first: the first question, how many exchanges, when the latest was
 * asked, the scope in words, how the latest ended, and Delete (the whole conversation). Opening one
 * shows its latest exchange. ↑/↓ move in the list and Enter opens; Delete all asks first.
 */
import React, { useEffect, useRef, useState } from 'react';
import type { KnowledgeQuerySummary, KnowledgeThreadSummary } from '../../lib/knowledge-types.js';
import { agoWords } from '../../lib/knowledge-format.js';
import { scopeWords } from '../../lib/knowledge-scope.js';
import { deleteAllQuestions, deleteThread, listThreads } from '../../hooks/useKnowledge.js';
import { ConfirmDialog } from '../primitives/index.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { useKnowledgeStore } from '../../stores/knowledgeStore.js';
import { buttonStyle, moveFocusIn, Popover } from './kui.js';
import { rad, sp } from '../../lib/density.js';

const MARK: Record<KnowledgeQuerySummary['status'], { glyph: string; word: string; color: string }> = {
  running: { glyph: '◌', word: 'running', color: 'var(--info)' },
  done: { glyph: '✓', word: 'answered', color: 'var(--ok)' },
  failed: { glyph: '✕', word: 'failed', color: 'var(--warn)' },
};

export function HistoryPopover({ anchor, name, current, onOpen, onClose }: {
  anchor: DOMRect;
  name: (id: string) => string;
  /** The conversation shown now (its thread id). */
  current: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<KnowledgeThreadSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const now = Date.now();

  useEffect(() => {
    let live = true;
    listThreads()
      .then((q) => { if (live) setItems(q); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);

  const remove = async (t: KnowledgeThreadSummary) => {
    try {
      await deleteThread(t.lastId, t.threadId);
      setItems((xs) => xs?.filter((x) => x.threadId !== t.threadId) ?? null);
      // The conversation on screen is gone: the tab shows none, rather than failing to read it again.
      if (t.threadId === current) useSessionStore.getState().showKnowledgeQuery(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const removeAll = async () => {
    setConfirmAll(false);
    try {
      await deleteAllQuestions();
      // Running questions stay (the server keeps them, and the store keeps those it holds). The one on
      // screen is judged by the store, which the frames keep current, not by this list's older read.
      setItems((xs) => xs?.filter((x) => x.lastStatus === 'running') ?? null);
      const shown = useSessionStore.getState().knowledgeQueryId;
      if (shown && !(shown in useKnowledgeStore.getState().byId)) useSessionStore.getState().showKnowledgeQuery(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Popover anchor={anchor} width={460} label="Kept conversations" onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: sp(6) }}>
        <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)' }}>Kept conversations</span>
        {items && items.some((x) => x.lastStatus !== 'running') && (
          <button type="button" onClick={() => setConfirmAll(true)} style={{ ...buttonStyle('ghost'), marginLeft: 'auto', height: 22 }}>Delete all</button>
        )}
      </div>
      {error && <div role="alert" style={{ fontSize: 11.5, color: 'var(--warn)', marginBottom: sp(6) }}>{error}</div>}
      {items === null ? (!error && <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>Reading…</div>)
        : items.length === 0 ? <div style={{ fontSize: 11.5, color: 'var(--text-faint)', padding: sp(8) }}>No question asked yet. Conversations are kept on this host only.</div>
          : (
            <ul ref={list} data-own-arrows="" onKeyDown={(e) => moveFocusIn(list.current, 'button[data-open]', e)} aria-label="Kept conversations" style={{ margin: 0, padding: 0, overflowY: 'auto', flex: 1, minHeight: 0 }}>
              {items.map((q) => {
                const m = MARK[q.lastStatus];
                return (
                  <li key={q.threadId} style={{
                    listStyle: 'none', display: 'flex', alignItems: 'center', gap: sp(6), borderRadius: rad(5),
                    background: q.threadId === current ? 'var(--bg-selected)' : 'transparent',
                  }}>
                    <button type="button" data-open="" onClick={() => onOpen(q.lastId)} style={{
                      flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: sp(2), textAlign: 'left', padding: sp('5px 8px'),
                      background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'var(--font-ui)',
                    }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: sp(6), width: '100%', minWidth: 0 }}>
                        <span title={m.word} style={{ color: m.color, flexShrink: 0 }}><span aria-hidden>{m.glyph}</span><span className="sr-only">{m.word}: </span></span>
                        <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{q.question}</span>
                        {q.exchanges > 1 && <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-muted)' }}>· {q.exchanges} exchanges</span>}
                        <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-faint)' }}>{agoWords(q.lastAt, now)}</span>
                      </span>
                      <span style={{ fontSize: 10.5, color: 'var(--text-faint)', paddingLeft: sp(16), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>
                        {scopeWords(q.scope, name)}
                      </span>
                    </button>
                    {q.lastStatus !== 'running' && (
                      <button type="button" aria-label={`Delete “${q.question.slice(0, 40)}”`} title={q.exchanges > 1 ? 'Delete this conversation, every exchange of it' : 'Delete this question'}
                        onClick={() => void remove(q)} style={{ ...buttonStyle('ghost'), height: 22, width: 24, padding: 0 }}>✕</button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
      {confirmAll && (
        <ConfirmDialog title="Delete all kept conversations?" body="Every conversation kept on this host goes, with its answers and checks. Questions still running stay."
          confirmLabel="Delete all" onCancel={() => setConfirmAll(false)} onConfirm={() => void removeAll()} />
      )}
    </Popover>
  );
}
