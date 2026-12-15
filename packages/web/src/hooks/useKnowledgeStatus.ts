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
  apply: (m) => set((s) => m.running
    ? { running: m.running }
    : { running: null, ended: s.ended + 1, last: m.result || m.error ? { op: m.op, result: m.result, error: m.error } : s.last }),
}));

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
} {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const { running, last, ended } = useKnowledgeFrames();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    getJson<KnowledgeStatus>('/api/knowledge/status')
      .then((s) => { if (live) { setStatus(s); setError(null); } })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [enabled, tick, ended]);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  return { status, running: running ?? status?.store.running ?? null, last, error, refresh };
}

/** Starts Generate or Update, or runs Remove. Resolves with the server's refusal in words, or null. */
export async function storeAction(action: 'generate' | 'update' | 'remove'): Promise<string | null> {
  const r = await fetch(`/api/knowledge/store/${action}`, { method: 'POST' });
  if (r.ok) return null;
  return (await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`;
}
