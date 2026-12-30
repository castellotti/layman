import { useEffect, useState } from 'react';
import { App } from '../../App.js';
import { fetchRecovery, type DbRecoveryStatus } from '../../lib/db-recovery.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { RecoveryScreen } from './RecoveryScreen.js';

/** A server that does not answer this at once is not the recovery server, which has nothing else to do. */
const ASK_MS = 1500;

/**
 * The app, or the recovery screen when the server could not open its database. Asked before the app
 * is shown, which would only fail against that server, and again whenever the connection drops: the
 * server may have come back as the other one.
 */
export function Root() {
  const [recovery, setRecovery] = useState<DbRecoveryStatus | 'asking' | null>('asking');
  const wsStatus = useSessionStore((s) => s.wsStatus);
  const down = wsStatus === 'disconnected' || wsStatus === 'error';

  useEffect(() => {
    if (recovery !== 'asking' && !down) return;
    let current = true;
    fetchRecovery(AbortSignal.timeout(ASK_MS)).then(
      (s) => { if (current) setRecovery(s.mode === 'recovery' ? s : null); },
      () => { if (current) setRecovery((was) => (was === 'asking' ? null : was)); },
    );
    return () => { current = false; };
    // `wsStatus`, not `down`: each failed reconnection asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsStatus]);

  if (recovery === 'asking') return null;
  return recovery ? <RecoveryScreen initial={recovery} /> : <App />;
}
