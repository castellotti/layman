/**
 * Settings → Extensions → Silica → Notes: what the person taught the Knowledge tab. Each note with
 * its text, when it was saved and until when it is taken as their word, a link to the conversation it
 * was said in, and Edit, Renew and Delete; then a field to add one. The list is `useKnowledgeNotes`,
 * which every `knowledge:notes` frame replaces, so nothing here applies a write's answer itself.
 */
import React, { useEffect, useState } from 'react';
import type { KnowledgeNote } from '../../../lib/knowledge-types.js';
import { useKnowledgeNotes } from '../../../hooks/useKnowledgeNotes.js';
import { addNote, deleteNote, editNote, listNotes, renewNote } from '../../../hooks/useKnowledge.js';
import { dayOf } from '../../../lib/knowledge-format.js';
import { buildPath } from '../../../lib/layman-url.js';
import { useSessionStore } from '../../../stores/sessionStore.js';
import { followHere, isPlainClick, linkButton } from '../../knowledge/kui.js';
import { NOTE_MAX } from '../../knowledge/RememberCard.js';
import { CustomRow } from './primitives.js';
import { rad, sp } from '../../../lib/density.js';

const help: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5 };
const field: React.CSSProperties = {
  width: '100%', resize: 'vertical', fontFamily: 'var(--font-ui)', fontSize: 12, lineHeight: 1.5, padding: sp('4px 7px'),
  borderRadius: rad(5), color: 'var(--text)', background: 'var(--bg)', border: 'var(--stroke) solid var(--border-strong)',
};
const small: React.CSSProperties = { ...linkButton, fontSize: 11 };

/** A write's refusal in words, shown until the next write. */
function useWrite(): { busy: boolean; error: string | null; run: (act: () => Promise<unknown>) => Promise<boolean> } {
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

function NoteRow({ note, now }: { note: KnowledgeNote; now: number }) {
  const [editing, setEditing] = useState<string | null>(null);
  const w = useWrite();
  const expired = note.expiresAt <= now;
  const path = note.queryId ? buildPath({ kind: 'knowledge', queryId: note.queryId }) : null;
  return (
    <li style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: sp(4), padding: sp('6px 0'), borderTop: 'var(--stroke) solid var(--border)' }}>
      {editing === null
        ? <div style={{ fontSize: 12, color: 'var(--text-body)', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{note.text}</div>
        : <textarea value={editing} onChange={(e) => setEditing(e.target.value)} maxLength={NOTE_MAX} rows={2} aria-label="Note text" style={field} />}
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(10), flexWrap: 'wrap', fontSize: 10.5, color: 'var(--text-faint)' }}>
        <span>Saved {dayOf(note.updatedAt)}</span>
        <span style={{ color: expired ? 'var(--warn)' : undefined }}>{expired ? `Expired ${dayOf(note.expiresAt)}` : `Until ${dayOf(note.expiresAt)}`}</span>
        {path && (
          <a href={path} onClick={(e) => { if (!isPlainClick(e)) return; followHere(e, path); useSessionStore.getState().setSettingsOpen(false); }}
            style={{ color: 'var(--text-muted)' }}>
            The conversation
          </a>
        )}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: sp(10) }}>
          {editing === null ? (
            <>
              <button type="button" style={small} disabled={w.busy} onClick={() => setEditing(note.text)}>Edit</button>
              <button type="button" style={small} disabled={w.busy} onClick={() => void w.run(() => renewNote(note.id))}
                title="Take it as your word for another full term from today">Renew</button>
              <button type="button" style={small} disabled={w.busy} onClick={() => void w.run(() => deleteNote(note.id))}>Delete</button>
            </>
          ) : (
            <>
              <button type="button" style={small} disabled={w.busy || editing.trim() === ''}
                onClick={() => void w.run(() => editNote(note.id, editing.trim())).then((ok) => ok && setEditing(null))}>Save</button>
              <button type="button" style={small} disabled={w.busy} onClick={() => setEditing(null)}>Cancel</button>
            </>
          )}
        </span>
      </div>
      {w.error && <div role="alert" style={{ fontSize: 11, color: 'var(--warn)' }}>{w.error}</div>}
    </li>
  );
}

export function NotesList() {
  const notes = useKnowledgeNotes((s) => s.notes);
  const [draft, setDraft] = useState('');
  const [readError, setReadError] = useState<string | null>(null);
  const add = useWrite();
  // Read once when no frame has filled the list yet; frames keep it current after that.
  useEffect(() => {
    if (useKnowledgeNotes.getState().notes !== null) return;
    listNotes().then((list) => useKnowledgeNotes.setState({ notes: list }), (err: Error) => setReadError(err.message));
  }, []);
  const now = Date.now();
  return (
    <>
      <CustomRow>
        <span style={help}>
          Notes are kept in Layman&rsquo;s database and written into the store as your word; Update, Generate and Remove never lose them.
          Every question is given the notes that match it, whatever sessions it asks about.
        </span>
      </CustomRow>
      <CustomRow>
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
          {readError && <div role="alert" style={{ fontSize: 11, color: 'var(--warn)' }}>{readError}</div>}
          {notes !== null && notes.length === 0 && <span style={help}>No notes yet. Add one here, or Remember one an answer proposes.</span>}
          {notes !== null && notes.length > 0 && (
            <ul aria-label="Notes" style={{ margin: 0, padding: 0 }}>
              {notes.map((n) => <NoteRow key={n.id} note={n} now={now} />)}
            </ul>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: sp(4), marginTop: sp(8) }}>
            <textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={NOTE_MAX} rows={2} style={field}
              aria-label="New note" placeholder="For example: the machines on the network are the sessions under ~/infra/." />
            <div style={{ display: 'flex', alignItems: 'center', gap: sp(10) }}>
              <button type="button" disabled={add.busy || draft.trim() === ''}
                onClick={() => void add.run(() => addNote(draft.trim())).then((ok) => ok && setDraft(''))}
                style={{
                  padding: sp('3px 10px'), fontSize: 11, color: 'var(--text-body)', background: 'transparent', borderRadius: rad(5),
                  border: 'var(--stroke) solid var(--border-strong)', cursor: add.busy || draft.trim() === '' ? 'not-allowed' : 'pointer',
                  opacity: add.busy || draft.trim() === '' ? 0.5 : 1,
                }}>
                Add note
              </button>
              {add.error && <span role="alert" style={{ fontSize: 11, color: 'var(--warn)' }}>{add.error}</span>}
            </div>
          </div>
        </div>
      </CustomRow>
    </>
  );
}
