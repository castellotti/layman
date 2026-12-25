/**
 * The person's notes (what they taught the Knowledge tab), replaced whole by each `knowledge:notes`
 * frame (applied by `useWebSocket`), so every view shows the same list after any change, from any tab.
 * null until the list is first read or sent.
 */
import { create } from 'zustand';
import type { KnowledgeNote } from '../lib/knowledge-types.js';

export const useKnowledgeNotes = create<{ notes: KnowledgeNote[] | null }>(() => ({ notes: null }));
