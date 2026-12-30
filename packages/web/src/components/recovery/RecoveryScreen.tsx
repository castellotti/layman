import React, { useEffect, useState } from 'react';
import { useDbRecovery } from '../../hooks/useDbRecovery.js';
import { fetchRecovery, missedWords, sizeNote, syncWarning, type DbRecoveryStatus } from '../../lib/db-recovery.js';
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
  const busy = running !== null;

  if (opened) {
    return (
      <main style={MAIN}>
        <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: sp(14) }}>
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Layman is running again</h1>
          {problem && <p role="status" style={P}>{problem}</p>}
          <button onClick={() => window.location.reload()} style={BUTTON}>Open Layman</button>
        </div>
      </main>
    );
  }

  return (
    <main style={MAIN}>
      <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: sp(14) }}>
        <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Layman cannot open its database</h1>
        <p style={P}>
          {s.damaged ? 'The file is damaged' : 'Something keeps it from being opened, such as another program using it or its permissions'}: <span style={PATH}>{s.file}</span>{sizeNote(s.bytes)}. Nothing in it has been changed.
          {' '}{missedWords(s.missedHooks)}
        </p>
        {s.error && <p style={{ ...P, color: 'var(--text-muted)' }}>SQLite says: <span style={PATH}>{s.error}</span></p>}

        {problem && <p role="alert" style={{ ...P, color: 'var(--error)' }}>{problem}</p>}
        {busy && <p role="status" style={{ ...P, color: 'var(--text-muted)' }}>Restarting Layman…</p>}

        <div>
          {s.undo && (
            <Choice title="Undo">
              <p style={P}>
                Put back the database set aside on {new Date(s.undo.at).toLocaleString()}: <span style={PATH}>{s.undo.file}</span>{sizeNote(s.undo.bytes)}.
                The one that cannot be opened now is kept too.
              </p>
              <button disabled={busy} onClick={() => void run('undo')} style={BUTTON}>Undo</button>
            </Choice>
          )}
          <Choice title="Try again">
            <p style={P}>{s.damaged ? 'If you have repaired or replaced the file yourself, open it again.' : 'Once that is settled, open it again.'}</p>
            <button disabled={busy} onClick={() => void run('retry')} style={BUTTON}>Try again</button>
          </Choice>
          {s.damaged && <Choice title="Start empty">
            <p style={P}>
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
      </div>
    </main>
  );
}
