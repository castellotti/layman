import React, { useRef, useState } from 'react';
import { useDbBackups } from '../../../hooks/useDbBackups.js';
import { useDbRecovery } from '../../../hooks/useDbRecovery.js';
import {
  KIND_WORDS, deleteWords, eventsSince, fileWords, removeBackup, restoreSyncWarning, restoreWords, startBackup, type DatabaseFile,
} from '../../../lib/db-backups.js';
import type { LaymanConfig } from '../../../lib/types.js';
import { sp } from '../../../lib/density.js';
import { CustomRow, ROW_BUTTON, ToggleRow } from './primitives.js';

const FAINT: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5, overflowWrap: 'anywhere' };
const BUTTONS: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: sp(8) };

type Asking = { name: string; what: 'delete' } | { name: string; what: 'restore'; newer: number | null };

/** The weekly backup's switch, and every kept database with what can be done with it. */
export function DatabaseBackups({ config, onToggle, onDeleted }: { config: LaymanConfig; onToggle: () => void; onDeleted: () => void }) {
  const { status, refresh } = useDbBackups();
  const { running: restoring, problem, clearProblem, run } = useDbRecovery();
  const [asking, setAsking] = useState<Asking | null>(null);
  /** The last question asked: an answer to an earlier one must not take its place. */
  const askedFor = useRef(0);
  const [error, setError] = useState<string | null>(null);

  const attempt = async (work: () => Promise<unknown>) => {
    setError(null);
    clearProblem();
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    refresh();
  };
  const ask = (next: Asking | null) => {
    askedFor.current++;
    setAsking(next);
  };
  const askRestore = async (f: DatabaseFile) => {
    const mine = ++askedFor.current;
    const newer = await eventsSince(f.name).catch(() => null);
    if (mine === askedFor.current) setAsking({ name: f.name, what: 'restore', newer });
  };

  const files = status?.files ?? [];
  const busy = restoring !== null;
  const making = status?.running ?? false;
  const shown = error ?? problem ?? (status?.error && !making ? `The last backup failed: ${status.error}` : null);
  const sync = restoreSyncWarning(config.sync.role);

  return (
    <>
      <ToggleRow
        label="Back up the database every week"
        desc="While recording is on. Each backup is checked, and the newest two are kept. They take as much room as the database"
        checked={config.databaseBackups}
        onChange={onToggle}
      />
      <CustomRow>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: sp(8) }}>
          <span style={{ fontSize: 12, color: 'var(--text)' }}>Database backups</span>
          <button disabled={making || busy} onClick={() => void attempt(startBackup)} style={{ ...ROW_BUTTON, opacity: making || busy ? 0.5 : 1 }}>
            {making ? 'Backing up…' : 'Back up now'}
          </button>
        </div>
        <span style={FAINT}>
          {files.length === 0 ? 'None yet.' : <>In <code>{status!.dir}</code>. Only weekly backups are ever deleted by themselves.</>}
        </span>
        {files.length > 0 && (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }}>
            {files.map((f) => (
              <li key={f.name} style={{ display: 'flex', flexDirection: 'column', gap: sp(6), padding: sp('6px 0'), borderTop: 'var(--stroke) solid var(--border-subtle)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: sp(8) }}>
                  <span title={f.name} style={{ ...FAINT, minWidth: 0 }}>
                    <span style={{ color: 'var(--text)' }}>{KIND_WORDS[f.kind]}</span>
                    <br />{fileWords(f)}
                    {f.kind === 'other' && <><br /><code>{f.name}</code></>}
                  </span>
                  {asking?.name !== f.name && (
                    <span style={{ display: 'flex', flexShrink: 0, gap: sp(6) }}>
                      {f.restorable && (
                        <button disabled={busy} aria-label={`Restore the ${KIND_WORDS[f.kind]} of ${fileWords(f)}`} onClick={() => void askRestore(f)} style={ROW_BUTTON}>Restore…</button>
                      )}
                      <button disabled={busy} aria-label={`Delete the ${KIND_WORDS[f.kind]} of ${fileWords(f)}`} onClick={() => ask({ name: f.name, what: 'delete' })} style={ROW_BUTTON}>Delete…</button>
                    </span>
                  )}
                </div>
                {asking?.name === f.name && (
                  <div style={BUTTONS}>
                    <span style={{ ...FAINT, color: 'var(--text)' }}>
                      {asking.what === 'delete' ? deleteWords(f, files) : <>
                        {restoreWords(asking.newer)} Layman restarts, and running sessions may need <code>/layman</code> again.
                        {sync && <span style={{ color: 'var(--warn)' }}> {sync}</span>}
                      </>}
                    </span>
                    <button
                      onClick={() => {
                        ask(null);
                        if (asking.what === 'restore') { setError(null); void run('restore', f.name).then(refresh); }
                        else void attempt(() => removeBackup(f.name)).then(onDeleted);
                      }}
                      style={asking.what === 'delete' ? { ...ROW_BUTTON, borderColor: 'var(--error)', color: 'var(--error)' } : ROW_BUTTON}
                    >
                      {asking.what === 'delete' ? 'Delete it' : 'Restore it'}
                    </button>
                    <button onClick={() => ask(null)} style={ROW_BUTTON}>Cancel</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {restoring === 'restore' && <span role="status" style={FAINT}>Checking the backup, then restarting Layman…</span>}
        {shown && <span role="alert" style={{ ...FAINT, color: 'var(--error)' }}>{shown}</span>}
      </CustomRow>
    </>
  );
}
