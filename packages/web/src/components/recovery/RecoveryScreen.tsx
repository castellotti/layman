import React, { useEffect, useState } from 'react';
import { useDbRecovery } from '../../hooks/useDbRecovery.js';
import { fetchRecovery, TWICE, missedWords, sizeNote, syncWarning, type DbRecoveryStatus } from '../../lib/db-recovery.js';
import { useDbBackups } from '../../hooks/useDbBackups.js';
import { KIND_WORDS, fileWords, restoreSyncWarning } from '../../lib/db-backups.js';
import { sp, rad } from '../../lib/density.js';

const POLL_MS = 3000;

const BUTTON: React.CSSProperties = {
  padding: sp('6px 12px'), fontSize: 12, fontWeight: 500, borderRadius: rad(5), cursor: 'pointer',
  background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', color: 'var(--text)',
};
const DANGER: React.CSSProperties = { ...BUTTON, background: 'var(--error)', borderColor: 'var(--error)', color: 'var(--text-on-fill)' };
const MAIN: React.CSSProperties = { minHeight: '100vh', boxSizing: 'border-box', padding: sp('48px 16px'), background: 'var(--bg)', color: 'var(--text)', fontFamily: 'var(--font-ui)' };
const P: React.CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--text-body)' };
const PATH: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 11, overflowWrap: 'anywhere' };

function Page({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main style={MAIN}>
      <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: sp(14) }}>
        <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{title}</h1>
        {children}
      </div>
    </main>
  );
}

function Choice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: sp(8), padding: sp('14px 0'), borderTop: 'var(--stroke) solid var(--border-subtle)' }}>
      <h2 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{title}</h2>
      {children}
    </section>
  );
}

/** All of Layman while its database cannot be opened: what happened, and the ways on. */
export function RecoveryScreen({ initial }: { initial: DbRecoveryStatus }) {
  const { status, setStatus, running, problem, run } = useDbRecovery(initial);
  const { status: kept } = useDbBackups();
  const [confirming, setConfirming] = useState(false);
  const s = status ?? initial;
  // Only after an action that turned out not to be needed; anything else leaves this screen by itself.
  const opened = s.mode === 'running';

  // Counts the unrecorded events, and leaves when another tab, or a restart, settled it.
  useEffect(() => {
    if (running || opened) return;
    const timer = setInterval(() => {
      fetchRecovery().then((next) => {
        if (next.mode === 'running') window.location.reload();
        else setStatus(next);
      }, () => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, opened, setStatus]);

  const sync = syncWarning(s.syncRole);
  const restoreSync = restoreSyncWarning(s.syncRole, true);
  // Undo has its own place above.
  const restorable = (kept?.files ?? []).filter((f) => f.restorable && !f.undo);
  const busy = running !== null;

  if (opened) {
    return (
      <Page title="Layman is running again">
        {problem && <p role="status" style={P}>{problem}</p>}
        <button onClick={() => window.location.reload()} style={{ ...BUTTON, alignSelf: 'flex-start' }}>Open Layman</button>
      </Page>
    );
  }

  return (
    <Page title="Layman cannot open its database">
      <p style={P}>
        {s.damaged ? 'The file is damaged' : 'Something keeps it from being opened, such as another program using it or its permissions'}: <span style={PATH}>{s.file}</span>{sizeNote(s.bytes)}. Nothing in it has been changed.
        {' '}{missedWords(s.missedHooks)}
      </p>
      {s.error && <p style={{ ...P, color: 'var(--text-muted)' }}>SQLite says: <span style={PATH}>{s.error}</span></p>}

      {problem && <p role="alert" style={{ ...P, color: 'var(--error)' }}>{problem}</p>}
      {busy && <p role="status" style={{ ...P, color: 'var(--text-muted)' }}>{running === 'restore' ? 'Checking the backup, then restarting Layman…' : 'Restarting Layman…'}</p>}

      <div>
        {s.undo && (
          <Choice title="Undo">
            <p style={P}>
              Put back the database set aside on {new Date(s.undo.at).toLocaleString()}: <span style={PATH}>{s.undo.file}</span>{sizeNote(s.undo.bytes)}.
              The one that cannot be opened now is kept too.
            </p>
            {s.syncRole === 'remote' && <p style={{ ...P, color: 'var(--warn)' }}>{TWICE}</p>}
            <button disabled={busy} onClick={() => void run('undo')} style={BUTTON}>Undo</button>
          </Choice>
        )}
        <Choice title="Try again">
          <p style={P}>{s.damaged ? 'If you have repaired or replaced the file yourself, open it again.' : 'Once that is settled, open it again.'}</p>
          <button disabled={busy} onClick={() => void run('retry')} style={BUTTON}>Try again</button>
        </Choice>
        {s.damaged && restorable.length > 0 && (
          <Choice title="Restore a backup">
            <p style={P}>
              Go on from an earlier copy of the database, which is checked first. What was recorded after it is not in it.
              The damaged file is kept, and Undo in Settings → Recording &amp; import puts it back.
            </p>
            {restoreSync && <p style={{ ...P, color: 'var(--warn)' }}>{restoreSync}</p>}
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, width: '100%', display: 'flex', flexDirection: 'column', gap: sp(8) }}>
              {restorable.map((f) => (
                <li key={f.name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: sp(12) }}>
                  <span title={f.name} style={P}>{KIND_WORDS[f.kind]}<br /><span style={{ color: 'var(--text-muted)' }}>{fileWords(f)}</span></span>
                  <button disabled={busy} aria-label={`Restore the ${KIND_WORDS[f.kind]} of ${fileWords(f)}`} onClick={() => void run('restore', f.name)} style={{ ...BUTTON, flexShrink: 0 }}>Restore</button>
                </li>
              ))}
            </ul>
          </Choice>
        )}
        {s.damaged && <Choice title="Start empty">
          <p style={P}>
            {restorable.length > 0 && 'Only if no backup will do. '}
            Go on with a new, empty database. Your settings stay. The damaged file is moved to the <span style={PATH}>backups</span> folder
            beside it, never deleted, and <strong style={{ fontWeight: 600 }}>Undo</strong> in Settings → Recording &amp; import puts it back.
            Sessions already running are recorded again once you use <span style={PATH}>/layman</span> in them, or at once where a harness activates automatically.
          </p>
          {sync && <p style={{ ...P, color: 'var(--warn)' }}>{sync}</p>}
          {confirming ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: sp(8), alignItems: 'center' }}>
              <span style={{ fontSize: 12 }}>Your recorded history will not be shown until you undo this.</span>
              <button disabled={busy} onClick={() => { setConfirming(false); void run('start-empty'); }} style={DANGER}>Start empty</button>
              <button disabled={busy} onClick={() => setConfirming(false)} style={BUTTON}>Cancel</button>
            </div>
          ) : (
            <button disabled={busy} onClick={() => setConfirming(true)} style={BUTTON}>Start empty…</button>
          )}
        </Choice>}
      </div>
    </Page>
  );
}
