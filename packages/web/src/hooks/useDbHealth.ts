/** The database's last check, replaced whole by each `db:health` frame (applied by `useWebSocket`). */
import { create } from 'zustand';
import type { DbHealth } from '../lib/ws-protocol.js';

export const useDbHealth = create<{ health: DbHealth | null }>(() => ({ health: null }));

async function post(path: string, body?: unknown): Promise<void> {
  const res = await fetch(path, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(error ?? `HTTP ${res.status}`);
  }
  useDbHealth.setState({ health: await res.json() as DbHealth });
}

export const checkDatabase = () => post('/api/db/check');
/** Closes the notice about this result only: one that arrived since stays on show. */
export const dismissDbHealth = (h: DbHealth) => post('/api/db/health/dismiss', { checkedAt: h.checkedAt });
