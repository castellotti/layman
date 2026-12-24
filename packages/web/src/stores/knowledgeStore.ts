/**
 * The questions the Knowledge tab has seen, by id: fed by `knowledge:query` frames (one per step,
 * at most every 100 ms) and by reads of kept questions. Its own store, never `sessionStore`, so a
 * step re-renders the tab and nothing else.
 */
import { create } from 'zustand';
import type { KnowledgeQuery } from '../lib/knowledge-types.js';

/**
 * How far a question has got: ended beats running, then more finished steps beat fewer, then more
 * facts (they are filled in after the repair step, with no step of their own, so a read that crossed
 * that frame has the same steps and none of the facts), then a proposed note settled (Remember or
 * Dismiss) beats one still open, so a read from before the click does not bring the card back.
 */
function progress(q: KnowledgeQuery): [number, number, number, number, number] {
  return [q.status === 'running' ? 0 : 1, q.steps.filter((s) => s.ok !== null).length, q.steps.length, q.facts.length, q.noteState ? 1 : 0];
}

/**
 * Whether `next` may replace `cur`. A frame and a read can cross (a read answered before the last
 * frame went, a frame delayed behind a newer one): an older state must never replace a newer one.
 * Equal progress replaces.
 */
export function isNewer(next: KnowledgeQuery, cur: KnowledgeQuery | undefined): boolean {
  if (!cur) return true;
  const a = progress(next);
  const b = progress(cur);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

interface KnowledgeQueries {
  byId: Record<string, KnowledgeQuery>;
  /**
   * The exchange this tab just made (a question, a follow-up, a re-answer), until the address names it:
   * showing it is a new place (pushed), while selecting any other exchange of the conversation is not.
   */
  fresh: string | null;
  /** A frame or a read: kept only when it is not older than what is held. */
  put: (q: KnowledgeQuery) => void;
  /** Every exchange held of one conversation (after it is deleted). */
  removeThread: (threadId: string) => void;
  /** Every question held, except those still running (after Delete all). */
  removeEnded: () => void;
}

export const useKnowledgeStore = create<KnowledgeQueries>((set) => ({
  byId: {},
  fresh: null,
  put: (q) => set((s) => (isNewer(q, s.byId[q.id]) ? { byId: { ...s.byId, [q.id]: q } } : {})),
  removeThread: (threadId) => set((s) => ({ byId: Object.fromEntries(Object.entries(s.byId).filter(([, q]) => q.threadId !== threadId)) })),
  removeEnded: () => set((s) => ({ byId: Object.fromEntries(Object.entries(s.byId).filter(([, q]) => q.status === 'running')) })),
}));
