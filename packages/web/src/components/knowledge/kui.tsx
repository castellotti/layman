/**
 * Small pieces the Knowledge tab's components share: a popover anchored under a button, the state
 * chip of a fact, the empty-state frame, Silica's start command, and ↑/↓ in a list. Theme tokens only.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { KNOWLEDGE_LEGEND, type KnowledgeStateKey } from '../../lib/knowledge-format.js';
import { tokenColor } from '../../lib/tokens.js';
import { CopyButton } from '../primitives/index.js';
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

/**
 * A write started by a click: `busy` while it runs, its refusal in words until the next one. `run`
 * resolves whether it succeeded, so a caller can close a field only then.
 */
export function useWrite(): { busy: boolean; error: string | null; run: (act: () => Promise<unknown>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (act: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await act();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** A text button that reads as a link. */
export const linkButton: React.CSSProperties = {
  background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--accent)', fontSize: 'inherit', fontFamily: 'inherit',
};

/** A command to run, with a Copy button (Silica's start command). */
export function CommandLine({ command }: { command: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: sp(8) }}>
      <code style={{
        flex: 1, minWidth: 0, overflowWrap: 'anywhere', textAlign: 'left', fontFamily: 'var(--font-mono)', fontSize: 11,
        padding: sp('6px 8px'), borderRadius: rad(5), background: 'var(--bg-code)', color: 'var(--code)',
      }}>
        {command}
      </code>
      <CopyButton text={command} title="Copy the command" />
    </div>
  );
}

/**
 * ↑/↓ between the elements `selector` finds in `list` (a list that owns its arrows, `data-own-arrows`):
 * the next or previous one, clamped at the ends; the first when focus is elsewhere.
 */
export function moveFocusIn(list: HTMLElement | null, selector: string, e: React.KeyboardEvent): void {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...(list?.querySelectorAll<HTMLElement>(selector) ?? [])];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = items[at < 0 ? 0 : Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
  if (next) { e.preventDefault(); next.focus(); }
}

/** A link's plain left click, which the page handles; a modified one is left to the browser. */
export const isPlainClick = (e: React.MouseEvent): boolean => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/**
 * A link's click that opens its address here the way the address would (through the router, as
 * Back does, so a missing entity's error names it); a modified click is left to the browser.
 */
export function followHere(e: React.MouseEvent, path: string): void {
  if (!isPlainClick(e)) return;
  e.preventDefault();
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
