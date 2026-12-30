/** The database's last check, replaced whole by each `db:health` frame (applied by `useWebSocket`). */
import { create } from 'zustand';
import type { DbHealth } from '../lib/ws-protocol.js';

export const useDbHealth = create<{ health: DbHealth | null }>(() => ({ health: null }));

async function post(path: string): Promise<void> {
  const res = await fetch(path, { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  useDbHealth.setState({ health: await res.json() as DbHealth });
}

export const checkDatabase = () => post('/api/db/check');
export const dismissDbHealth = () => post('/api/db/health/dismiss');
