import { useState } from 'react';
import { useDbRecovery } from '../../../hooks/useDbRecovery.js';
import { TWICE, keptWords, sizeNote } from '../../../lib/db-recovery.js';
import { sp } from '../../../lib/density.js';
import { CustomRow, ROW_BUTTON } from './primitives.js';

const FAINT = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5, overflowWrap: 'anywhere' } as const;

/** After Start empty or a restore: the database set aside, with Undo. After an Undo: where the other one is. Else nothing. */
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
          <button disabled={running !== null} onClick={() => setConfirming(true)} style={ROW_BUTTON}>{running ? 'Restarting…' : 'Undo…'}</button>
        )}
      </div>
      <span style={FAINT}>
        {last.op === 'undo'
          ? <>On {new Date(last.at).toLocaleString()} your earlier database was put back. The one used in between, with {keptWords(last)}, is kept at <code>{last.file}</code>.</>
          : <>
            On {new Date(last.at).toLocaleString()} {last.op === 'restore' ? 'a backup was restored' : 'Layman started with an empty database'}. The one before
            {last.counts && <>, with {keptWords(last)},</>} is {undo
              ? <>kept at <code>{undo.file}</code>{sizeNote(undo.bytes)}. Delete it under Database backups when you no longer want it.</>
              : <>no longer at <code>{last.file}</code>, so this cannot be undone.</>}
          </>}
      </span>
      {confirming && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: sp(8) }}>
          <span style={{ ...FAINT, color: 'var(--text)' }}>
            Put the earlier database back? What was recorded since is kept in a file of its own, not merged.
            {last.op === 'start-empty' && ' Layman will probably show the recovery screen again.'}
            {status.syncRole === 'remote' && <span style={{ color: 'var(--warn)' }}> {TWICE}</span>}
          </span>
          <button onClick={() => { setConfirming(false); void run('undo'); }} style={ROW_BUTTON}>Put it back</button>
          <button onClick={() => setConfirming(false)} style={ROW_BUTTON}>Cancel</button>
        </div>
      )}
      {problem && <span role="alert" style={{ ...FAINT, color: 'var(--error)' }}>{problem}</span>}
    </CustomRow>
  );
}
