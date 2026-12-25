import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { mkdtempSync, writeFileSync } from 'fs';
import { loadConfig, setConfig, updateConfig, withoutEnvSilica } from './config.js';
import { LaymanConfigSchema, SilicaConfigSchema, type ConfigUpdate } from './schema.js';
import { silicaDir, silicaStoreDir } from './paths.js';

const DEFAULTS = {
  enabled: false,
  url: 'http://127.0.0.1:8787/mcp',
  token: '',
  storeDir: '',
  harnesses: {},
  includeRemoteHosts: false,
  facts: 8,
  maxAnswerTokens: 1200,
  expandQueries: true,
  noteDays: 365,
  thoroughSessions: 40,
};

describe('silica config', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is off by default, with the loopback service and the default store', () => {
    expect(LaymanConfigSchema.parse({}).silica).toEqual(DEFAULTS);
    expect(SilicaConfigSchema.parse({})).toEqual(DEFAULTS);
  });

  it('an update carrying only enabled keeps url and token (deep merge)', () => {
    setConfig(LaymanConfigSchema.parse({ silica: { url: 'http://silica:8787/mcp', token: 'a'.repeat(16) } }));
    const next = updateConfig({ silica: { enabled: true } } as unknown as ConfigUpdate);
    expect(next.silica).toMatchObject({ enabled: true, url: 'http://silica:8787/mcp', token: 'a'.repeat(16) });
  });

  it("an update carrying one harness's switch keeps the others", () => {
    setConfig(LaymanConfigSchema.parse({ silica: { harnesses: { pi: false, codex: true } } }));
    const next = updateConfig({ silica: { harnesses: { cline: false } } } as unknown as ConfigUpdate);
    expect(next.silica.harnesses).toEqual({ pi: false, codex: true, cline: false });
  });

  it('an update that omits silica leaves it alone', () => {
    setConfig(LaymanConfigSchema.parse({ silica: { enabled: true, facts: 12 } }));
    expect(updateConfig({ port: 8881 }).silica).toMatchObject({ enabled: true, facts: 12 });
  });

  it('takes the service from LAYMAN_SILICA_URL and LAYMAN_SILICA_TOKEN', async () => {
    vi.stubEnv('LAYMAN_DATA_DIR', mkdtempSync(join(tmpdir(), 'layman-silica-')));
    vi.stubEnv('LAYMAN_SILICA_URL', 'http://silica:8787/mcp');
    vi.stubEnv('LAYMAN_SILICA_TOKEN', 't'.repeat(16));
    const config = await loadConfig();
    vi.unstubAllEnvs();
    expect(config.silica).toMatchObject({ enabled: false, url: 'http://silica:8787/mcp', token: 't'.repeat(16), facts: 8 });
  });

  it('takes them over saved defaults (any save writes the whole block), never over values chosen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'layman-silica-'));
    vi.stubEnv('LAYMAN_DATA_DIR', dir);
    vi.stubEnv('LAYMAN_SILICA_URL', 'http://silica:8787/mcp');
    vi.stubEnv('LAYMAN_SILICA_TOKEN', 't'.repeat(16));
    writeFileSync(join(dir, 'layman.json'), JSON.stringify({ silica: { ...DEFAULTS, enabled: true } }));
    expect((await loadConfig()).silica).toMatchObject({ enabled: true, url: 'http://silica:8787/mcp', token: 't'.repeat(16) });
    writeFileSync(join(dir, 'layman.json'), JSON.stringify({ silica: { ...DEFAULTS, url: 'http://other:8787/mcp', token: 'u'.repeat(16) } }));
    expect((await loadConfig()).silica).toMatchObject({ url: 'http://other:8787/mcp', token: 'u'.repeat(16) });
    writeFileSync(join(dir, 'layman.json'), JSON.stringify({ port: 8880 }));
    expect((await loadConfig()).silica).toMatchObject({ url: 'http://silica:8787/mcp', token: 't'.repeat(16) });
  });

  it('gives way to them again at once when a chosen URL or token is cleared or set back to the default', () => {
    vi.stubEnv('LAYMAN_SILICA_URL', 'http://silica:8787/mcp');
    vi.stubEnv('LAYMAN_SILICA_TOKEN', 't'.repeat(16));
    setConfig(LaymanConfigSchema.parse({ silica: { url: 'http://other:8787/mcp', token: 'u'.repeat(16) } }));
    const next = updateConfig({ silica: { url: DEFAULTS.url, token: '' } } as unknown as ConfigUpdate);
    expect(next.silica).toMatchObject({ url: 'http://silica:8787/mcp', token: 't'.repeat(16) });
    expect(updateConfig({ silica: { url: '' } } as unknown as ConfigUpdate).silica.url).toBe('http://silica:8787/mcp');
  });

  it('does not save a URL or token that came from the environment, so the variable stays in charge', () => {
    vi.stubEnv('LAYMAN_SILICA_URL', 'http://silica:8787/mcp');
    vi.stubEnv('LAYMAN_SILICA_TOKEN', 't'.repeat(16));
    const fromEnv = SilicaConfigSchema.parse({ url: 'http://silica:8787/mcp', token: 't'.repeat(16) });
    expect(withoutEnvSilica(fromEnv)).not.toHaveProperty('url');
    expect(withoutEnvSilica(fromEnv)).not.toHaveProperty('token');
    const chosen = SilicaConfigSchema.parse({ url: 'http://other:8787/mcp', token: 'u'.repeat(16) });
    expect(withoutEnvSilica(chosen)).toMatchObject({ url: 'http://other:8787/mcp', token: 'u'.repeat(16) });
    vi.unstubAllEnvs();
  });

  it('refuses facts beyond Silica\'s ceiling of 20', () => {
    expect(() => SilicaConfigSchema.parse({ facts: 21 })).toThrow();
  });
});

describe('silica paths', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('keeps everything under <data dir>/silica, the store by default in store/', () => {
    vi.stubEnv('LAYMAN_DATA_DIR', '/data/layman');
    expect(silicaDir()).toBe('/data/layman/silica');
    expect(silicaStoreDir('')).toBe('/data/layman/silica/store');
    expect(silicaStoreDir('  ')).toBe('/data/layman/silica/store');
  });

  it('takes a set folder, with ~ expanded, and ignores a relative one', () => {
    vi.stubEnv('LAYMAN_DATA_DIR', '/data/layman');
    expect(silicaStoreDir('/srv/knowledge')).toBe('/srv/knowledge');
    expect(silicaStoreDir('~/knowledge')).toBe(join(homedir(), 'knowledge'));
    expect(silicaStoreDir('knowledge')).toBe('/data/layman/silica/store');
  });
});
