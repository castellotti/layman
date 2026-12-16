/**
 * Small pieces the Knowledge tab's components share: a popover anchored under a button, the state
 * chip of a fact, and the empty-state frame. Theme tokens only.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { KNOWLEDGE_LEGEND, type KnowledgeStateKey } from '../../lib/knowledge-format.js';
import { tokenColor } from '../../lib/tokens.js';
import { rad, sp } from '../../lib/density.js';

export { buttonStyle } from '../network/ControlPopover.js';

/** A popover under `anchor`, closed by Escape or a press outside it (not on the button that opened it, `data-popover-button`). */
export function Popover({ anchor, width, label, onClose, children }: {
  anchor: DOMRect; width: number; label: string; onClose: () => void; children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 6 });
  useLayoutEffect(() => {
    setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)), top: anchor.bottom + 6 });
  }, [anchor, width]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element).closest?.('[data-popover-button]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mousedown', onDown); };
  }, [onClose]);
  return createPortal(
    <div ref={ref} role="dialog" aria-label={label} data-print-hide="" style={{
      position: 'fixed', left: pos.left, top: pos.top, width, maxHeight: `calc(100vh - ${pos.top + 16}px)`, zIndex: 60,
      display: 'flex', flexDirection: 'column', padding: sp(10), borderRadius: rad(8), fontFamily: 'var(--font-ui)',
      background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', boxShadow: '0 16px 40px rgba(0,0,0,0.55)',
    }}>
      {children}
    </div>,
    document.body,
  );
}

/** A fact's state: its glyph and word in the legend's colour (the word is the text, for every reader). */
export function StateChip({ state }: { state: KnowledgeStateKey }) {
  const e = KNOWLEDGE_LEGEND[state];
  return (
    <span title={e.sentence} style={{
      display: 'inline-flex', alignItems: 'center', gap: sp(4), padding: sp('1px 6px'), borderRadius: rad(4), flexShrink: 0,
      fontSize: 10.5, fontWeight: 500, whiteSpace: 'nowrap', color: `var(--${e.token})`,
      background: tokenColor(e.token, '12%'), border: `var(--stroke) solid ${tokenColor(e.token, '35%')}`,
    }}>
      <span aria-hidden>{e.glyph}</span>{e.word}
    </span>
  );
}

/** A whole-tab message: what is wrong and what to do. */
export function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: sp(12),
      padding: sp(24), textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.5,
    }}>
      {children}
    </div>
  );
}

/** A text button that reads as a link. */
export const linkButton: React.CSSProperties = {
  background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--accent)', fontSize: 'inherit', fontFamily: 'inherit',
};
