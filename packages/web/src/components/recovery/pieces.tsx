import React from 'react';
import { sp, rad } from '../../lib/density.js';

export const BUTTON: React.CSSProperties = {
  padding: sp('6px 12px'), fontSize: 12, fontWeight: 500, borderRadius: rad(5), cursor: 'pointer',
  background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', color: 'var(--text)',
};
export const P: React.CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--text-body)' };
export const PATH: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: 11, overflowWrap: 'anywhere' };

/** One way on, on the recovery screen and in the dialog. */
export function Choice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: sp(8), padding: sp('14px 0'), borderTop: 'var(--stroke) solid var(--border-subtle)' }}>
      <h2 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{title}</h2>
      {children}
    </section>
  );
}
