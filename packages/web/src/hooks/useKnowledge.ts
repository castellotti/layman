/**
 * The Knowledge tab's reads and writes: what a scope holds, a question by id, asking, and the kept
 * questions. Layman's own `/api/` only (the server asks Silica and the model).
 */
import { useEffect, useState } from 'react';
import type { ActivityRow, KnowledgeQuery, KnowledgeQuerySummary, KnowledgeScope, KnowledgeScopeInfo } from '../lib/knowledge-types.js';
import { scopeKey } from '../lib/knowledge-scope.js';
import { useKnowledgeStore } from '../stores/knowledgeStore.js';
import { getJson } from './useNetTrace.js';

/** A scope's counts are asked for this long after it last changed, so a run of clicks asks once. */
const SCOPE_DEBOUNCE_MS = 300;

async function send<T>(url: string, method: 'POST' | 'DELETE', body?: unknown): Promise<T> {
  const r = await fetch(`/api/knowledge/${url}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

/**
 * What the scope holds (`POST /api/knowledge/scope`), asked again when the scope changes (after a
 * pause) and when `bump` does (a question ended, the store changed). Null while there is no answer
 * for this scope; `error` is the server's refusal in words (no store, a folder refused).
 */
export function useKnowledgeScopeInfo(enabled: boolean, scope: KnowledgeScope, bump: number): { info: KnowledgeScopeInfo | null; error: string | null; stale: boolean } {
  const key = scopeKey(scope);
  const [state, setState] = useState<{ key: string; info: KnowledgeScopeInfo | null; error: string | null }>({ key, info: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const t = setTimeout(() => {
      send<KnowledgeScopeInfo>('scope', 'POST', scope)
        .then((info) => { if (live) setState({ key, info, error: null }); })
        .catch((e: Error) => { if (live) setState({ key, info: null, error: e.message }); });
    }, SCOPE_DEBOUNCE_MS);
    return () => { live = false; clearTimeout(t); };
    // The scope is read through its key: a new object with the same contents asks nothing.
  }, [enabled, key, bump]); // eslint-disable-line react-hooks/exhaustive-deps
  // Another scope's counts are kept until this one's arrive (no flicker), flagged stale: nothing may be decided on them.
  return state.key === key ? { info: state.info, error: state.error, stale: false } : { info: state.info, error: null, stale: true };
}

/**
 * A question by id or prefix: the one the frames keep in `knowledgeStore`, read from the server
 * when it is not there (a kept question opened by its address). A prefix read resolves to the full
 * id; `onResolved` is told, so the address can name the question in full.
 */
export function useKnowledgeQuery(enabled: boolean, id: string | null, onResolved: (id: string) => void): { query: KnowledgeQuery | null; error: string | null } {
  const held = useKnowledgeStore((s) => (id ? s.byId[id] ?? null : null));
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  useEffect(() => {
    if (!enabled || !id || held) return;
    let live = true;
    getJson<KnowledgeQuery>(`/api/knowledge/queries/${encodeURIComponent(id)}`)
      .then((q) => {
        if (!live) return;
        useKnowledgeStore.getState().put(q);
        if (q.id !== id) onResolved(q.id);
      })
      .catch((e: Error) => { if (live) setError({ id, message: e.message }); });
    return () => { live = false; };
  }, [enabled, id, held === null]); // eslint-disable-line react-hooks/exhaustive-deps
  return { query: held, error: error && error.id === id && !held ? error.message : null };
}

/** Asks a question; resolves with its id (its steps arrive as frames). Throws the server's refusal in words. */
export async function askQuestion(question: string, scope: KnowledgeScope): Promise<string> {
  return (await send<{ id: string }>('queries', 'POST', { question, scope })).id;
}

/** The kept questions, newest first. */
export async function listQuestions(limit = 100): Promise<KnowledgeQuerySummary[]> {
  return (await getJson<{ queries: KnowledgeQuerySummary[] }>(`/api/knowledge/queries?limit=${limit}`)).queries;
}

export async function deleteQuestion(id: string): Promise<void> {
  await send(`queries/${encodeURIComponent(id)}`, 'DELETE');
  useKnowledgeStore.getState().remove(id);
}

/** Deletes every kept question but those still running; resolves with how many went. */
export async function deleteAllQuestions(): Promise<number> {
  const { deleted } = await send<{ deleted: number }>('queries', 'DELETE');
  useKnowledgeStore.getState().removeEnded();
  return deleted;
}

/** The address of a scope's Activity: its sessions (absent: all) and its time range. */
export function activityUrl(scope: Pick<KnowledgeScope, 'sessions' | 'from' | 'to'>, limit = 200): string {
  const q = new URLSearchParams();
  if (scope.sessions !== null) q.set('sessions', scope.sessions.join(','));
  if (scope.from !== null) q.set('from', String(scope.from));
  if (scope.to !== null) q.set('to', String(scope.to));
  q.set('limit', String(limit));
  return `/api/knowledge/activity?${q.toString()}`;
}

/**
 * Every Silica action in the scope, newest first (`GET /api/knowledge/activity`): read when the
 * scope's sessions or time change and when `bump` does (a question ended, the refresh button, the
 * window's focus). Nothing polls.
 */
export function useKnowledgeActivity(enabled: boolean, scope: KnowledgeScope, bump: number): { rows: ActivityRow[] | null; error: string | null } {
  const url = activityUrl(scope);
  const [state, setState] = useState<{ url: string; rows: ActivityRow[] | null; error: string | null }>({ url, rows: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    getJson<{ rows: ActivityRow[] }>(url)
      .then((d) => { if (live) setState({ url, rows: d.rows, error: null }); })
      .catch((e: Error) => { if (live) setState({ url, rows: null, error: e.message }); });
    return () => { live = false; };
  }, [enabled, url, bump]);
  // Another scope's rows are kept until this one's arrive, so the list does not flash empty.
  return { rows: state.rows, error: state.url === url ? state.error : null };
}
