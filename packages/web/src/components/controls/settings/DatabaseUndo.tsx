import { useState } from 'react';
import { useDbRecovery } from '../../../hooks/useDbRecovery.js';
import { keptWords, sizeNote } from '../../../lib/db-recovery.js';
import { sp, rad } from '../../../lib/density.js';
import { CustomRow } from './primitives.js';

const FAINT = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5, overflowWrap: 'anywhere' } as const;
const BUTTON = { padding: sp('4px 10px'), fontSize: 10.5, fontWeight: 500, borderRadius: rad(5), background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', color: 'var(--text)', cursor: 'pointer' } as const;

/** After Start empty: the database set aside, with Undo. After an Undo: where the other one is. Else nothing. */
export function DatabaseUndo() {
  const { status, running, problem, run } = useDbRecovery();
  const [confirming, setConfirming] = useState(false);
  if (!status?.last) return null;
  const { undo, last } = status;

  return (
    <CustomRow>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: sp(8) }}>
        <span style={{ fontSize: 12, color: 'var(--text)' }}>Database set aside</span>
        {undo && !confirming && (
          <button disabled={running !== null} onClick={() => setConfirming(true)} style={BUTTON}>{running ? 'Restarting…' : 'Undo…'}</button>
        )}
      </div>
      <span style={FAINT}>
        {last.op === 'undo'
          ? <>On {new Date(last.at).toLocaleString()} your earlier database was put back. The one used in between, with {keptWords(last)}, is kept at <code>{last.file}</code>.</>
          : undo
            ? <>On {new Date(undo.at).toLocaleString()} Layman started with an empty database. The damaged one is kept at <code>{undo.file}</code>{sizeNote(undo.bytes)}. Delete it there when you no longer want it.</>
            : <>On {new Date(last.at).toLocaleString()} Layman started with an empty database. The damaged one is no longer at <code>{last.file}</code>, so this cannot be undone.</>}
      </span>
      {confirming && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: sp(8) }}>
          <span style={{ ...FAINT, color: 'var(--text)' }}>
            Put the damaged database back? What was recorded since is kept in a file of its own, not merged. Layman will probably show the recovery screen again.
          </span>
          <button onClick={() => { setConfirming(false); void run('undo'); }} style={BUTTON}>Put it back</button>
          <button onClick={() => setConfirming(false)} style={BUTTON}>Cancel</button>
        </div>
      )}
      {problem && <span role="alert" style={{ ...FAINT, color: 'var(--error)' }}>{problem}</span>}
    </CustomRow>
  );
}
