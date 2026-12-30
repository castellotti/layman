import { useCallback, useEffect, useState } from 'react';
import { fetchBackups, type BackupsStatus } from '../lib/db-backups.js';

const POLL_MS = 1000;

/** The databases kept in `backups/`: read on mount and by `refresh`, and polled only while one is being made. */
export function useDbBackups() {
  const [status, setStatus] = useState<BackupsStatus | null>(null);
  const [asked, setAsked] = useState(0);
  const refresh = useCallback(() => setAsked((n) => n + 1), []);

  useEffect(() => {
    const abort = new AbortController();
    // Until it answers, the last list stays.
    fetchBackups(abort.signal).then(setStatus, () => {});
    return () => abort.abort();
  }, [asked]);

  const running = status?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [running, refresh]);

  return { status, refresh };
}
