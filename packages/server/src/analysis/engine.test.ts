import { describe, expect, it } from 'vitest';
import { AnalysisEngine } from './engine.js';
import type { AnalysisConfig } from './types.js';

/** An engine whose provider records the config of each call and answers with a fixed text. */
function engineWithSpy() {
  const engine = new AnalysisEngine({ provider: 'anthropic', model: 'settings-model' });
  const seen: AnalysisConfig[] = [];
  const internals = engine as unknown as {
    callProvider: (system: string, user: string, config: AnalysisConfig) => Promise<unknown>;
    lastRequestTime: number;
  };
  internals.callProvider = async (_system, _user, config) => {
    seen.push(config);
    internals.lastRequestTime = 0; // no gap between the test's calls
    return { text: 'ok', usage: { input_tokens: 3, output_tokens: 1 } };
  };
  return { engine, seen };
}

describe('AnalysisEngine.complete', () => {
  it('uses the model asked for, and reports it', async () => {
    const { engine, seen } = engineWithSpy();
    const reply = await engine.complete('system', 'user', { maxTokens: 50, temperature: 0, model: 'other-model' });
    expect(seen[0].model).toBe('other-model');
    expect(seen[0].maxTokens).toBe(50);
    expect(seen[0].temperature).toBe(0);
    expect(reply).toMatchObject({ text: 'ok', model: 'other-model', tokens: { input: 3, output: 1 } });
  });

  it("uses Settings' model without one, or with an empty one", async () => {
    const { engine, seen } = engineWithSpy();
    await engine.complete('system', 'user', { maxTokens: 50 });
    await engine.complete('system', 'user', { maxTokens: 50, model: '' });
    expect(seen.map((c) => c.model)).toEqual(['settings-model', 'settings-model']);
  });
});
