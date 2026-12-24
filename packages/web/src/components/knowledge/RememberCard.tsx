/**
 * "Remember this?": the note an answer proposed, under its exchange, for the person to keep or not.
 * The text can be edited first; Remember saves it as a note linked to the exchange, Dismiss closes the
 * card. Either is kept in the exchange's record, so the card does not come back. Nothing is saved
 * without the click. Not printed: it is a question to the person, not part of the answer.
 */
import { useState } from 'react';
import type { KnowledgeQuery } from '../../lib/knowledge-types.js';
import { addNote, dismissNote } from '../../hooks/useKnowledge.js';
import { useKnowledgeStore } from '../../stores/knowledgeStore.js';
import { tokenColor } from '../../lib/tokens.js';
import { rad, sp } from '../../lib/density.js';
import { linkButton } from './kui.js';

/** A note's most characters (the server's `MAX_NOTE_CHARS`). */
export const NOTE_MAX = 1_000;

export function RememberCard({ query }: { query: KnowledgeQuery }) {
  const [text, setText] = useState(query.proposedNote ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = text.trim() === '';

  const run = async (act: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await act();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remember = () => run(async () => {
    await addNote(text.trim(), query.id);
    // The server marks the exchange saved and sends it; closing here too keeps a slow frame from showing the card again.
    useKnowledgeStore.getState().put({ ...query, noteState: 'saved' });
  });

  return (
    <section data-print-hide="" aria-label="Remember this?" style={{
      display: 'flex', flexDirection: 'column', gap: sp(6), marginLeft: sp(16), padding: sp('8px 10px'), borderRadius: rad(6),
      background: tokenColor('accent', '8%'), border: `var(--stroke) solid ${tokenColor('accent', '35%')}`,
    }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
        <span aria-hidden style={{ color: 'var(--accent)', marginRight: sp(6) }}>✎</span>Remember this?
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
        Kept as your note: later questions take it as your word, not checked against a record. You can edit it first.
      </div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={NOTE_MAX} rows={2} aria-label="Note to remember"
        style={{
          resize: 'vertical', fontFamily: 'var(--font-ui)', fontSize: 12.5, lineHeight: 1.5, padding: sp('5px 8px'), borderRadius: rad(5),
          color: 'var(--text)', background: 'var(--bg)', border: 'var(--stroke) solid var(--border-strong)',
        }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(10) }}>
        <button type="button" onClick={() => void remember()} disabled={busy || empty}
          style={{
            padding: sp('3px 12px'), borderRadius: rad(5), fontSize: 12, fontWeight: 500, cursor: busy || empty ? 'not-allowed' : 'pointer',
            color: 'var(--text-on-fill)', background: 'var(--ok)', border: 'none', opacity: busy || empty ? 0.5 : 1,
          }}>
          Remember
        </button>
        <button type="button" onClick={() => void run(() => dismissNote(query.id))} disabled={busy} style={{ ...linkButton, fontSize: 12 }}>
          Dismiss
        </button>
        {error && <span role="alert" style={{ fontSize: 11.5, color: 'var(--warn)' }}>{error}</span>}
      </div>
    </section>
  );
}
