import { useEffect, useRef, useState } from 'react';
import { App } from '../../App.js';
import { fetchRecovery, type DbRecoveryStatus } from '../../lib/db-recovery.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { RecoveryScreen } from './RecoveryScreen.js';

/** A server that does not answer this at once is not the recovery server, which has nothing else to do. */
const ASK_MS = 1500;

/**
 * The app, or the recovery screen when the server could not open its database. Asked before the app
 * is shown, which would only fail against that server, and again whenever the connection drops or
 * returns: the server may have come back as the other one, or with another database.
 */
export function Root() {
  const [recovery, setRecovery] = useState<DbRecoveryStatus | 'asking' | null>('asking');
  const wsStatus = useSessionStore((s) => s.wsStatus);
  /** The last change of the database file this page knows of; undefined until the server has said. */
  const change = useRef<number | null>();

  useEffect(() => {
    if (recovery !== 'asking' && wsStatus === 'connecting') return;
    let current = true;
    fetchRecovery(AbortSignal.timeout(ASK_MS)).then(
      (s) => {
        if (!current) return;
        const at = s.last?.at ?? null;
        // Another tab changed the database: what this one holds came from the other file.
        if (change.current !== undefined && change.current !== at && s.mode === 'running') window.location.reload();
        change.current = at;
        setRecovery(s.mode === 'recovery' ? s : null);
      },
      () => { if (current) setRecovery((was) => (was === 'asking' ? null : was)); },
    );
    return () => { current = false; };
    // Each failed reconnection asks again, and so does the one that succeeds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsStatus]);

  if (recovery === 'asking') return null;
  return recovery ? <RecoveryScreen initial={recovery} /> : <App />;
}
