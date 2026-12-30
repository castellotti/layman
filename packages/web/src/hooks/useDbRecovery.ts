import { useCallback, useEffect, useState } from 'react';
import { fetchRecovery, runRecovery, type DbRecoveryStatus, type RecoveryAction } from '../lib/db-recovery.js';

/** The recovery status, read on mount, and a change that reloads the page once it has happened. */
export function useDbRecovery(initial: DbRecoveryStatus | null = null) {
  const [status, setStatus] = useState(initial);
  const [running, setRunning] = useState<RecoveryAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initial) return;
    const abort = new AbortController();
    fetchRecovery(abort.signal).then(setStatus, () => {});
    return () => abort.abort();
  }, [initial]);

  const run = useCallback(async (action: RecoveryAction) => {
    setRunning(action);
    setError(null);
    try {
      const next = await runRecovery(action);
      setStatus(next);
      if (action === 'retry' && next.mode === 'recovery') setError('It still cannot be opened.');
      // Everything on the page came from the other database.
      if (!next.actionError && (next.mode === 'running' || action === 'undo')) {
        // An empty database holds no session this address could name.
        if (action === 'start-empty') window.location.assign('/');
        else window.location.reload();
        return;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setRunning(null);
  }, []);

  const problem = error ?? (status?.actionError ? `Nothing was changed: ${status.actionError}` : null);
  return { status, setStatus, running, problem, run };
}
