import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeQuery, KnowledgeStep } from '../lib/knowledge-types.js';
import { isNewer, useKnowledgeStore } from './knowledgeStore.js';

const step = (kind: KnowledgeStep['kind'], ok: boolean | null): KnowledgeStep => ({ kind, startedAt: 0, ms: ok === null ? null : 1, ok, detail: '' });
const q = (over: Partial<KnowledgeQuery>): KnowledgeQuery => ({
  id: 'q', askedAt: 0, question: 'Q?', scope: { sessions: null, from: null, to: null, interim: false, tools: false },
  threadId: 'q', parentId: null, reanswerOf: null, modelChoice: '',
  status: 'running', answer: null, model: null, tokens: null, latencyMs: null, steps: [], facts: [], queries: [],
  coverage: null, left: 0, missing: 0, error: null, proposedNote: null, lookupCalls: 0, ...over,
});

describe('knowledgeStore', () => {
  beforeEach(() => useKnowledgeStore.setState({ byId: {} }));

  it('keeps the newer state when frames arrive out of order', () => {
    const later = q({ steps: [step('prepare', true), step('lookup', null)] });
    const earlier = q({ steps: [step('prepare', null)] });
    useKnowledgeStore.getState().put(later);
    useKnowledgeStore.getState().put(earlier);
    expect(useKnowledgeStore.getState().byId.q).toBe(later);
  });
  it('an ended question is never replaced by a running frame', () => {
    const done = q({ status: 'done', steps: [step('prepare', true)] });
    const running = q({ steps: [step('prepare', true), step('lookup', true), step('repair', null)] });
    expect(isNewer(running, done)).toBe(false);
    expect(isNewer(done, running)).toBe(true);
  });
  it('a step started beats the same steps finished without it, and equal progress replaces (facts filled in)', () => {
    expect(isNewer(q({ steps: [step('prepare', true), step('lookup', null)] }), q({ steps: [step('prepare', true)] }))).toBe(true);
    const a = q({ steps: [step('prepare', true)] });
    expect(isNewer(q({ steps: [step('prepare', true)], facts: [] }), a)).toBe(true);
  });
  it('a read that crossed the frame filling in the facts does not take them away', () => {
    const steps = [step('prepare', true), step('lookup', true), step('repair', true)];
    const withFacts = q({ steps, facts: [{ n: 1 } as KnowledgeQuery['facts'][number]] });
    expect(isNewer(q({ steps }), withFacts)).toBe(false);
    expect(isNewer(withFacts, q({ steps }))).toBe(true);
  });
  it('a proposed note Remembered or Dismissed is not brought back by a read from before the click', () => {
    const open = q({ status: 'done', proposedNote: 'Beta was retired in March.' });
    const saved = { ...open, noteState: 'saved' as const };
    expect(isNewer(open, saved)).toBe(false);
    expect(isNewer(saved, open)).toBe(true);
  });

  it('removes a conversation, or every ended one', () => {
    const s = useKnowledgeStore.getState();
    s.put(q({ id: 'a', status: 'done', threadId: 'a' }));
    s.put(q({ id: 'a2', status: 'done', threadId: 'a' }));
    s.put(q({ id: 'b', threadId: 'b' }));
    s.removeThread('a');
    expect(Object.keys(useKnowledgeStore.getState().byId)).toEqual(['b']);
    s.put(q({ id: 'c', status: 'failed' }));
    useKnowledgeStore.getState().removeEnded();
    expect(Object.keys(useKnowledgeStore.getState().byId)).toEqual(['b']);
  });
});
