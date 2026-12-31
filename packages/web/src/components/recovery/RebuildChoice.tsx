import { useDbRebuild } from '../../hooks/useDbRebuild.js';
import { filledWords, lostAnything, lostWords, rebuildSyncWarning, savedWords, stageWords } from '../../lib/db-rebuild.js';
import type { DbRecoveryStatus } from '../../lib/db-recovery.js';
import { sp, rad } from '../../lib/density.js';
import { BUTTON, Choice, P } from './pieces.js';

/** Reads what is left of the database, says what would be kept and lost, and only then offers to use it. */
export function RebuildChoice({ syncRole, busy, onUse }: { syncRole: DbRecoveryStatus['syncRole']; busy: boolean; onUse: () => void }) {
  const { status, error, start, discard } = useDbRebuild(busy);
  const { state, result, backup } = status ?? { state: 'idle' as const, result: null, backup: null };
  const filled = result && filledWords({ result, backup });
  const sync = result && rebuildSyncWarning(syncRole, result);

  return (
    <Choice title="Rebuild from what can be read">
      {state === 'ready' && result ? <>
        <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: sp(4) }}>
          <p style={{ ...P, color: 'var(--text)', fontWeight: 600 }}>{savedWords(result)}</p>
          <p style={{ ...P, color: lostAnything(result) ? 'var(--warn)' : 'var(--ok)' }}>{lostWords(result)}</p>
          {filled && <p style={P}>{filled}</p>}
        </div>
        <p style={P}>
          What was recorded since you started this is added too, as far as it can be read. Layman restarts, and the damaged file is kept: Undo in
          Settings → Recording &amp; import puts it back.
        </p>
        {sync && <p style={{ ...P, color: 'var(--warn)' }}>{sync}</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: sp(8) }}>
          <button disabled={busy} onClick={onUse} style={BUTTON}>Use the rebuilt database</button>
          <button disabled={busy} onClick={() => void discard()} style={BUTTON}>Discard it</button>
        </div>
      </> : <>
        <p style={P}>
          Reads every page of a copy, fills what is missing from the last backup if there is one, and shows what would be
          kept and lost. Nothing changes until you choose it. It needs free space for about two more copies of the database.
        </p>
        {state === 'running' && status ? <>
          <p role="status" style={{ ...P, color: 'var(--text-muted)' }}>{stageWords(status)}</p>
          <div aria-hidden style={{ width: '100%', height: 4, borderRadius: rad(2), background: 'var(--bg-card)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${status.stage === 'reading' ? status.done * 80 : status.stage === 'copying' ? 0 : 90}%`, background: 'var(--accent)' }} />
          </div>
          <button onClick={() => void discard()} style={BUTTON}>Stop</button>
        </> : (
          <button disabled={busy} onClick={() => void start()} style={BUTTON}>{state === 'failed' ? 'Try again' : 'See what can be kept'}</button>
        )}
      </>}
      {error && <p role="alert" style={{ ...P, color: 'var(--error)' }}>{error}</p>}
    </Choice>
  );
}
