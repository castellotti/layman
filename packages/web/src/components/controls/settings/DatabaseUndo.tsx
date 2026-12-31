import { useState } from 'react';
import { useDbRecovery } from '../../../hooks/useDbRecovery.js';
import { importMissingSessions } from '../../../lib/db-rebuild.js';
import { TWICE, keptWords, missedInRebuild, plural, sizeNote } from '../../../lib/db-recovery.js';
import { sp } from '../../../lib/density.js';
import { CONFIRM_ROW, CustomRow, FINE_PRINT, ROW_BUTTON } from './primitives.js';

const CHANGED = { 'start-empty': 'Layman started with an empty database', restore: 'a backup was restored', rebuild: 'the database was rebuilt', undo: '' };

/** For sessions a rebuild could not save at all: their agent may still have a transcript. */
function ImportMissing() {
  const [state, setState] = useState<'idle' | 'busy' | string>('idle');
  const start = () => {
    setState('busy');
    importMissingSessions().then(
      ({ discovered, totalEvents }) => setState(discovered === 0 ? 'No session was missing.' : `Added ${plural(discovered, 'session')} with ${plural(totalEvents, 'event')}.`),
      (err: Error) => setState(`The import failed: ${err.message}`),
    );
  };
  return (
    <div style={CONFIRM_ROW}>
      <span role="status" style={FINE_PRINT}>
        {state === 'idle' || state === 'busy'
          ? 'Sessions that were lost completely can be read from the agents’ transcripts. This also adds any session Layman never recorded, or that you deleted.'
          : state}
      </span>
      {(state === 'idle' || state === 'busy') && <button disabled={state === 'busy'} onClick={start} style={ROW_BUTTON}>{state === 'busy' ? 'Reading…' : 'Import missing sessions'}</button>}
    </div>
  );
}

/** After Start empty, a rebuild or a restore: the database set aside, with Undo. After an Undo: where the other one is. Else nothing. */
export function DatabaseUndo() {
  const { status, running, problem, run } = useDbRecovery();
  const [confirming, setConfirming] = useState(false);
  if (!status?.last) return null;
  const { undo, last } = status;
  const missed = last.op === 'rebuild' && missedInRebuild(last);

  return (
    <CustomRow>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: sp(8) }}>
        <span style={{ fontSize: 12, color: 'var(--text)' }}>Database set aside</span>
        {undo && !confirming && (
          <button disabled={running !== null} onClick={() => setConfirming(true)} style={ROW_BUTTON}>{running ? 'Restarting…' : 'Undo…'}</button>
        )}
      </div>
      <span style={FINE_PRINT}>
        {last.op === 'undo'
          ? <>On {new Date(last.at).toLocaleString()} your earlier database was put back. The one used in between, with {keptWords(last)}, is kept at <code>{last.file}</code>.</>
          : <>
            On {new Date(last.at).toLocaleString()} {CHANGED[last.op]}. The one before
            {last.counts && <>, with {keptWords(last)},</>} is {undo
              ? <>kept at <code>{undo.file}</code>{sizeNote(undo.bytes)}. Delete it under Database backups when you no longer want it.</>
              : <>no longer at <code>{last.file}</code>, so this cannot be undone.</>}
          </>}
      </span>
      {missed && <span style={{ ...FINE_PRINT, color: 'var(--warn)' }}>{missed}</span>}
      {last.op === 'rebuild' && status.syncRole !== 'remote' && <ImportMissing />}
      {confirming && (
        <div style={CONFIRM_ROW}>
          <span style={{ ...FINE_PRINT, color: 'var(--text)' }}>
            Put the earlier database back? What was recorded since is kept in a file of its own, not merged.
            {last.op === 'start-empty' && ' Layman will probably show the recovery screen again.'}
            {last.op === 'rebuild' && ' It is the damaged one.'}
            {status.syncRole === 'remote' && <span style={{ color: 'var(--warn)' }}> {TWICE}</span>}
          </span>
          <button onClick={() => { setConfirming(false); void run('undo'); }} style={ROW_BUTTON}>Put it back</button>
          <button onClick={() => setConfirming(false)} style={ROW_BUTTON}>Cancel</button>
        </div>
      )}
      {problem && <span role="alert" style={{ ...FINE_PRINT, color: 'var(--error)' }}>{problem}</span>}
    </CustomRow>
  );
}
