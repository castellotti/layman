import { useCallback, useEffect, useState } from 'react';
import { discardRebuild, fetchRebuild, startRebuild, type RebuildStatus } from '../lib/db-rebuild.js';

const POLL_MS = 500;

/** Reading a damaged database: read on mount, polled while it runs. */
export function useDbRebuild() {
  const [status, setStatus] = useState<RebuildStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    fetchRebuild(abort.signal).then(setStatus, () => {});
    return () => abort.abort();
  }, []);

  const running = status?.state === 'running';
  useEffect(() => {
    if (!running) return;
    const abort = new AbortController();
    const timer = setInterval(() => { fetchRebuild(abort.signal).then(setStatus, () => {}); }, POLL_MS);
    return () => { clearInterval(timer); abort.abort(); };
  }, [running]);

  const attempt = useCallback(async (call: () => Promise<RebuildStatus>) => {
    setError(null);
    try {
      setStatus(await call());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  const start = useCallback(() => attempt(startRebuild), [attempt]);
  const discard = useCallback(() => attempt(discardRebuild), [attempt]);

  return { status, error: error ?? (status?.state === 'failed' ? `It could not be rebuilt: ${status.error}` : null), start, discard };
}
