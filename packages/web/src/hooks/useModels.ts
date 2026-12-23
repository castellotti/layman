/**
 * The models the configured provider offers (`GET /api/models` for Settings → Models' provider and
 * endpoint), shared by every model picker on the page: Investigation's and the Knowledge tab's ask
 * the same question, so one answer serves them all. A list is kept five minutes; a failure is asked
 * again by the next picker to mount and at any change to Settings → Models (a key just entered, an
 * endpoint just started). The list is kept per provider, endpoint and key (the server sends the key),
 * the key only as a hash.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { useSessionStore } from '../stores/sessionStore.js';

export interface ModelList {
  models: string[];
  loading: boolean;
  error: string | null;
}

interface Entry extends ModelList { at: number }

const FRESH_MS = 5 * 60_000;
const NONE: ModelList = { models: [], loading: false, error: null };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();

function put(key: string, entry: Entry): void {
  cache.set(key, entry);
  for (const l of listeners) l();
}

async function load(key: string, provider: string, endpoint: string): Promise<void> {
  put(key, { models: cache.get(key)?.models ?? [], loading: true, error: null, at: Date.now() });
  try {
    const params = new URLSearchParams({ provider });
    if (endpoint) params.set('endpoint', endpoint);
    const res = await fetch(`/api/models?${params}`);
    const data = await res.json() as { models?: string[]; error?: string };
    if (!res.ok || data.error) put(key, { models: [], loading: false, error: data.error ?? `HTTP ${res.status}`, at: Date.now() });
    else put(key, { models: data.models ?? [], loading: false, error: null, at: Date.now() });
  } catch (err) {
    put(key, { models: [], loading: false, error: err instanceof Error ? err.message : String(err), at: Date.now() });
  }
}

/** FNV-1a: tells keys apart without keeping one in the cache's keys. */
function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useModels(): ModelList {
  const analysis = useSessionStore((s) => s.config?.analysis);
  const provider = analysis?.provider;
  const endpoint = analysis?.endpoint ?? '';
  const key = provider ? `${provider}\n${endpoint}\n${hashOf(analysis?.apiKey ?? '')}` : null;
  const entry = useSyncExternalStore(subscribe, () => (key ? cache.get(key) : undefined) ?? NONE);
  // `analysis` is a dependency so that a failure is asked again whenever Settings → Models changes.
  useEffect(() => {
    if (!key || !provider) return;
    const e = cache.get(key);
    if (!e || (!e.loading && (e.error !== null || Date.now() - e.at > FRESH_MS))) void load(key, provider, endpoint);
  }, [key, provider, endpoint, analysis]);
  return entry;
}

/** Forget every list (tests). */
export function resetModels(): void {
  cache.clear();
}
