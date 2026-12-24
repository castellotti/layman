/**
 * The Knowledge tab's reads and writes: what a scope holds, a question by id and its conversation,
 * asking (a new question, a follow-up, a re-answer), and the kept conversations. Layman's own `/api/` only (the server asks Silica and the model).
 */
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ActivityRow, KnowledgeNote, KnowledgeQuery, KnowledgeQuerySummary, KnowledgeScope, KnowledgeScopeInfo, KnowledgeThreadSummary } from '../lib/knowledge-types.js';
import { scopeKey } from '../lib/knowledge-scope.js';
import { useKnowledgeStore } from '../stores/knowledgeStore.js';
import { useSessionStore } from '../stores/sessionStore.js';
import { getJson } from './useNetTrace.js';

/** A scope's counts are asked for this long after it last changed, so a run of clicks asks once. */
const SCOPE_DEBOUNCE_MS = 300;

async function send<T>(url: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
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

/** What a question is asked with besides its scope: the exchange it follows, and the model (`''`: Settings'). */
export interface AskExtra {
  parent?: string;
  model?: string;
}

/** Asks a question (a follow-up with `parent`); resolves with its id (its steps arrive as frames). Throws the server's refusal in words. */
export async function askQuestion(question: string, scope: KnowledgeScope, extra: AskExtra = {}): Promise<string> {
  return (await send<{ id: string }>('queries', 'POST', {
    question, scope, ...(extra.parent ? { parent: extra.parent } : {}), ...(extra.model ? { model: extra.model } : {}),
  })).id;
}

/** Answers an exchange's question again from its checked facts, with `model` (`''`: Settings'); resolves with the new id. */
export async function reanswer(id: string, model: string): Promise<string> {
  return (await send<{ id: string }>(`queries/${encodeURIComponent(id)}/reanswer`, 'POST', model ? { model } : {})).id;
}

/**
 * Runs a request that makes a new exchange and shows it once it is kept, with the request's
 * progress and refusal for the asker's own UI. `run` resolves true when it was made.
 */
export function useNewExchange(): { asking: boolean; error: string | null; run: (make: () => Promise<string>) => Promise<boolean> } {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (make: () => Promise<string>) => {
    setAsking(true);
    setError(null);
    try {
      const id = await make();
      setAsking(false);
      useKnowledgeStore.setState({ fresh: id });
      useSessionStore.getState().showKnowledgeQuery(id);
      return true;
    } catch (e) {
      setAsking(false);
      setError((e as Error).message);
      return false;
    }
  };
  return { asking, error, run };
}

/** Asks a question (a new conversation, or a follow-up with `extra.parent`) and shows it once it is kept. */
export function useAsk(): { asking: boolean; error: string | null; ask: (question: string, scope: KnowledgeScope, extra?: AskExtra) => Promise<boolean> } {
  const { asking, error, run } = useNewExchange();
  return { asking, error, ask: (question, scope, extra) => run(() => askQuestion(question, scope, extra)) };
}

/** The conversations, newest first: each its first question, how many exchanges, and its latest. */
export async function listThreads(limit = 100): Promise<KnowledgeThreadSummary[]> {
  return (await getJson<{ queries: KnowledgeThreadSummary[] }>(`/api/knowledge/queries?limit=${limit}`)).queries;
}

/** Deletes a whole conversation (by its id or any of its exchanges'); refused while one of them runs. */
export async function deleteThread(id: string, threadId: string): Promise<void> {
  await send(`threads/${encodeURIComponent(id)}`, 'DELETE');
  useKnowledgeStore.getState().removeThread(threadId);
}

/**
 * The conversation `selected` belongs to, oldest first: its exchanges as the server keeps them
 * (`GET /api/knowledge/threads/:id`, each read in full once), joined with what the frames bring
 * (a new follow-up appears without a read). Until the thread is read it is the selected exchange alone.
 */
export function useKnowledgeThread(enabled: boolean, selected: KnowledgeQuery | null): KnowledgeQuery[] {
  const threadId = selected?.threadId ?? null;
  const held = useKnowledgeStore(useShallow((s) => (threadId ? Object.values(s.byId).filter((q) => q.threadId === threadId) : [])));
  useEffect(() => {
    if (!enabled || !threadId) return;
    let live = true;
    getJson<{ exchanges: KnowledgeQuerySummary[] }>(`/api/knowledge/threads/${encodeURIComponent(threadId)}`)
      .then(async ({ exchanges }) => {
        // Only those not held: a held one is at least as new as a read (frames keep it current).
        const missing = exchanges.filter((x) => !(x.id in useKnowledgeStore.getState().byId));
        const read = await Promise.all(missing.map((x) => getJson<KnowledgeQuery>(`/api/knowledge/queries/${encodeURIComponent(x.id)}`).catch(() => null)));
        if (!live) return;
        for (const q of read) if (q) useKnowledgeStore.getState().put(q);
      })
      .catch(() => { /* the selected exchange is still shown, alone */ });
    return () => { live = false; };
  }, [enabled, threadId]);
  return useMemo(() => [...held].sort((a, b) => a.askedAt - b.askedAt || (a.id < b.id ? -1 : 1)), [held]);
}

/** Deletes every kept question but those still running; resolves with how many went. */
export async function deleteAllQuestions(): Promise<number> {
  const { deleted } = await send<{ deleted: number }>('queries', 'DELETE');
  useKnowledgeStore.getState().removeEnded();
  return deleted;
}

/** How many Activity rows the tab asks for. */
const ACTIVITY_ROWS = 200;

/**
 * Every Silica action in the scope, newest first (`POST /api/knowledge/activity`, the scope in the body:
 * a few hundred session ids passed the server's header limit as a query string): read when the
 * scope's sessions or time change and when `bump` does (a question ended, the refresh button, the
 * window's focus). Nothing polls.
 */
export function useKnowledgeActivity(enabled: boolean, scope: KnowledgeScope, bump: number): { rows: ActivityRow[] | null; error: string | null } {
  const body = JSON.stringify({ sessions: scope.sessions, from: scope.from, to: scope.to, limit: ACTIVITY_ROWS });
  const [state, setState] = useState<{ body: string; rows: ActivityRow[] | null; error: string | null }>({ body, rows: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    send<{ rows: ActivityRow[] }>('activity', 'POST', JSON.parse(body))
      .then((d) => { if (live) setState({ body, rows: d.rows, error: null }); })
      .catch((e: Error) => { if (live) setState({ body, rows: null, error: e.message }); });
    return () => { live = false; };
  }, [enabled, body, bump]);
  // Another scope's rows are kept until this one's arrive, so the list does not flash empty.
  return { rows: state.rows, error: state.body === body ? state.error : null };
}

/**
 * The notes (`/api/knowledge/notes`). Each write answers with the note, and every view hears the whole
 * list again by its `knowledge:notes` frame, so these return nothing the caller must apply.
 */
export const listNotes = (): Promise<KnowledgeNote[]> => getJson<{ notes: KnowledgeNote[] }>('/api/knowledge/notes').then((r) => r.notes);
export const addNote = (text: string, queryId: string | null = null): Promise<KnowledgeNote> => send('notes', 'POST', { text, queryId });
export const editNote = (id: string, text: string): Promise<KnowledgeNote> => send(`notes/${encodeURIComponent(id)}`, 'PUT', { text });
export const renewNote = (id: string): Promise<KnowledgeNote> => send(`notes/${encodeURIComponent(id)}`, 'PUT', { renew: true });
export const deleteNote = (id: string): Promise<unknown> => send(`notes/${encodeURIComponent(id)}`, 'DELETE');

/** Dismisses an answer's proposed note; the exchange is sent again (as a frame) with the card closed. */
export async function dismissNote(queryId: string): Promise<void> {
  const q = await send<KnowledgeQuery>(`queries/${encodeURIComponent(queryId)}/note`, 'PUT', { state: 'dismissed' });
  useKnowledgeStore.getState().put(q);
}
