/**
 * The question being asked, before its answer: "Connecting…", then "Waiting for response…", and the
 * seconds since it was sent. `usePendingAsk` holds the clock (a 200 ms tick, stopped on unmount).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { rad, sp } from '../../lib/density.js';

export interface PendingAsk {
  question: string;
  phase: 'connecting' | 'waiting';
  startedAt: number;
  elapsedMs: number;
}

/** After this long without an answer, "Connecting…" becomes "Waiting for response…". */
const CONNECTING_MS = 800;

export function usePendingAsk(): { pending: PendingAsk | null; start: (question: string) => void; stop: () => void } {
  const [pending, setPending] = useState<PendingAsk | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clear = useCallback(() => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  const start = useCallback((question: string) => {
    const startedAt = Date.now();
    setPending({ question, phase: 'connecting', startedAt, elapsedMs: 0 });
    clear();
    timer.current = setInterval(() => {
      setPending((prev) => {
        if (!prev) return null;
        const elapsed = Date.now() - prev.startedAt;
        return { ...prev, elapsedMs: elapsed, phase: elapsed > CONNECTING_MS ? 'waiting' : 'connecting' };
      });
    }, 200);
  }, [clear]);

  const stop = useCallback(() => {
    clear();
    setPending(null);
  }, [clear]);

  useEffect(() => clear, [clear]);
  return { pending, start, stop };
}

const MONO: React.CSSProperties = { fontSize: 10, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' };

export function PendingExchange({ pending }: { pending: PendingAsk }) {
  return (
    <div style={{ border: 'var(--stroke) solid var(--border)', borderRadius: rad(6), padding: sp(8), background: 'var(--bg-raised)', display: 'flex', flexDirection: 'column', gap: sp(4) }}>
      <div style={{ display: 'flex', gap: sp(8), alignItems: 'flex-start' }}>
        <span style={{ color: 'var(--info)', fontSize: 11, flexShrink: 0, fontFamily: 'var(--font-mono)' }}>Q:</span>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', flex: 1, minWidth: 0, fontFamily: 'var(--font-ui)' }}>{pending.question}</span>
      </div>
      <div style={{ display: 'flex', gap: sp(8), marginLeft: sp(16), alignItems: 'center' }}>
        <span style={{ color: 'var(--ok)', fontSize: 11, flexShrink: 0, fontFamily: 'var(--font-mono)' }}>A:</span>
        <span style={MONO}>{pending.phase === 'connecting' ? 'Connecting…' : 'Waiting for response…'}</span>
        <span style={{ ...MONO, fontVariantNumeric: 'tabular-nums' }}>{(pending.elapsedMs / 1000).toFixed(1)}s</span>
      </div>
    </div>
  );
}
