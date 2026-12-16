import { useCallback, useEffect, useState } from 'react';
import { create } from 'zustand';
import type { KnowledgeStoreMessage } from '../lib/ws-protocol.js';
import type { KnowledgeStatus, StoreOp, StoreProgress, StoreResult } from '../lib/knowledge-format.js';
import { getJson } from './useNetTrace.js';

interface KnowledgeFrames {
  /** The operation running now, from the latest frame. */
  running: StoreProgress | null;
  /** How the last operation ended. */
  last: { op?: StoreOp; result?: StoreResult; error?: string } | null;
  /** Bumped by every frame that ends something, so the status is read again. */
  ended: number;
  apply: (m: KnowledgeStoreMessage) => void;
}

/** `knowledge:store` frames, applied by `useWebSocket`. Its own store, so a progress frame re-renders only the Silica section. */
export const useKnowledgeFrames = create<KnowledgeFrames>((set) => ({
  running: null,
  last: null,
  ended: 0,
  // A frame that ends something without a result or an error is Remove's: the last result no longer describes the store.
  apply: (m) => set((s) => m.running
    ? { running: m.running }
    : { running: null, ended: s.ended + 1, last: m.result || m.error ? { op: m.op, result: m.result, error: m.error } : null }),
}));

/** While an operation runs, the status is read again this often, so a tab that missed the end frame (a reconnect) does not stay busy. */
const RUNNING_POLL_MS = 2000;

/**
 * The knowledge store's status, read when `enabled` turns true, after every operation ends, and on
 * `refresh()`; the running operation's progress comes from the frames in between. null until the
 * first answer.
 */
export function useKnowledgeStatus(enabled: boolean): {
  status: KnowledgeStatus | null;
  running: StoreProgress | null;
  last: KnowledgeFrames['last'];
  error: string | null;
  refresh: () => void;
  /** Asks the Silica service again now (Settings' Test), rather than the probe the server reused. */
  test: () => Promise<void>;
  testing: boolean;
} {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const { running, last, ended } = useKnowledgeFrames();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    getJson<KnowledgeStatus>('/api/knowledge/status')
      .then((s) => {
        if (!live) return;
        setStatus(s);
        setError(null);
        // The server's answer is the truth about what runs: it replaces whatever the frames last said.
        useKnowledgeFrames.setState({ running: s.store.running });
      })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [enabled, tick, ended]);
  const busy = running !== null;
  useEffect(() => {
    if (!enabled || !busy) return;
    const t = setInterval(() => setTick((n) => n + 1), RUNNING_POLL_MS);
    return () => clearInterval(t);
  }, [enabled, busy]);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const [testing, setTesting] = useState(false);
  const test = useCallback(async () => {
    setTesting(true);
    try {
      setStatus(await getJson<KnowledgeStatus>('/api/knowledge/status?probe=1'));
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  }, []);
  return { status, running, last, error, refresh, test, testing };
}

/** Starts Generate or Update, or runs Remove. Resolves with the server's refusal in words, or null. */
export async function storeAction(action: 'generate' | 'update' | 'remove'): Promise<string | null> {
  const r = await fetch(`/api/knowledge/store/${action}`, { method: 'POST' });
  if (r.ok) return null;
  return (await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`;
}
