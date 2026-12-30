import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useDbBackups } from '../../hooks/useDbBackups.js';
import { useDbRecovery } from '../../hooks/useDbRecovery.js';
import { KIND_WORDS, eventsSince, fileWords, restoreSyncWarning, restoreWords } from '../../lib/db-backups.js';
import { sp, rad } from '../../lib/density.js';
import { RebuildChoice } from './RebuildChoice.js';
import { BUTTON, Choice, P } from './pieces.js';

const useRecoverDialog = create<{ open: boolean }>(() => ({ open: false }));
/** From the banner and from Settings. */
export const openRecoverDialog = () => useRecoverDialog.setState({ open: true });

/** The ways to mend a damaged database that still opens, compared before anything changes. */
export function RecoverDialog() {
  return useRecoverDialog((s) => s.open) ? <Dialog onClose={() => useRecoverDialog.setState({ open: false })} /> : null;
}

function Dialog({ onClose }: { onClose: () => void }) {
  const { status, running, problem, run } = useDbRecovery();
  const { status: kept } = useDbBackups();
  const [newer, setNewer] = useState<number | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const busy = running !== null;
  const backup = kept?.files.find((f) => f.restorable && !f.undo);
  const name = backup?.name;

  useEffect(() => {
    if (!name) return;
    let current = true;
    eventsSince(name).then((n) => { if (current) setNewer(n); }, () => {});
    return () => { current = false; };
  }, [name]);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    card.current?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const role = status?.syncRole ?? 'standalone';
  const restoreSync = restoreSyncWarning(role);

  return (
    <div data-print-hide role="dialog" aria-modal="true" aria-label="Recover the database" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div ref={card} tabIndex={-1} style={{
        width: 'min(560px, calc(100vw - 32px))', maxHeight: '85vh', overflowY: 'auto', boxSizing: 'border-box', padding: sp(20), outline: 'none',
        background: 'var(--bg-raised)', border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(8), fontFamily: 'var(--font-ui)', color: 'var(--text)',
      }}>
        <h1 style={{ margin: sp('0 0 8px'), fontSize: 15, fontWeight: 600 }}>Recover the database</h1>
        <p style={{ ...P, marginBottom: sp(14) }}>
          Part of the file cannot be read. Layman goes on with the rest, but may not record everything until this is mended.
        </p>
        <RebuildChoice syncRole={role} busy={busy} onUse={() => void run('rebuild')} />
        <Choice title="Restore a backup">
          {backup ? <>
            <p style={P}>{KIND_WORDS[backup.kind]}: {fileWords(backup)}. {restoreWords(newer)}</p>
            <p style={P}>Rebuilding already takes from a backup what cannot be read here, so restore only to go back to exactly that state. Other backups are in Settings → Recording &amp; import.</p>
            {restoreSync && <p style={{ ...P, color: 'var(--warn)' }}>{restoreSync}</p>}
            <button disabled={busy} onClick={() => void run('restore', backup.name)} style={BUTTON}>Restore it</button>
          </> : <p style={P}>There is none to restore.</p>}
        </Choice>
        {busy && <p role="status" style={{ ...P, color: 'var(--text-muted)' }}>{running === 'restore' ? 'Checking the backup, then restarting Layman…' : 'Restarting Layman…'}</p>}
        {problem && <p role="alert" style={{ ...P, color: 'var(--error)' }}>{problem}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: sp(8) }}>
          <button disabled={busy} onClick={onClose} style={BUTTON}>Close</button>
        </div>
      </div>
    </div>
  );
}
