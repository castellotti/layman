import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { cosmiconfig } from 'cosmiconfig';
import { cleanOverrides, LaymanConfigSchema, mergeOverrides, SilicaConfigSchema, validAppearanceUpdate } from './schema.js';
import { laymanConfigPath } from './paths.js';
import type { AppearanceConfig, ConfigUpdate, LaymanConfig } from './schema.js';

const explorer = cosmiconfig('layman', {
  searchPlaces: [
    '.laymanrc',
    '.laymanrc.json',
    '.laymanrc.yml',
    '.laymanrc.yaml',
    'layman.config.js',
    'layman.config.ts',
    'package.json',
  ],
});

/**
 * Derive the path for the auto-saved runtime config.
 * Stored in Layman's harness-agnostic data dir (see config/paths.ts);
 * historically this lived at ~/.claude/layman.json.
 */
function getRuntimeConfigPath(): string {
  return laymanConfigPath();
}

/** Fields not worth persisting (they're CLI/startup-only concerns). */
const EPHEMERAL_KEYS: (keyof LaymanConfig)[] = ['port', 'host', 'open', 'hookUrl'];

export function saveConfig(config: LaymanConfig): void {
  const path = getRuntimeConfigPath();
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    // Strip ephemeral keys before saving
    const toSave: Partial<LaymanConfig> = { ...config };
    for (const key of EPHEMERAL_KEYS) delete toSave[key];
    toSave.silica = withoutEnvSilica(config.silica);

    writeFileSync(path, JSON.stringify(toSave, null, 2) + '\n', 'utf-8');
  } catch {
    // Non-fatal — settings just won't persist this run
  }
}

function loadRuntimeConfig(): Partial<LaymanConfig> {
  const path = getRuntimeConfigPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as Partial<LaymanConfig>;
  } catch {
    return {};
  }
}

/**
 * `silica` as saved: a URL or token that came from `LAYMAN_SILICA_URL` / `LAYMAN_SILICA_TOKEN` is
 * left out, or the first save would pin it (and a later change of the variable would do nothing,
 * and the token would be on disk). A value the user set to something else is kept and wins.
 */
export function withoutEnvSilica(silica: LaymanConfig['silica'] | undefined): LaymanConfig['silica'] | undefined {
  if (!silica) return silica;
  const out: Partial<LaymanConfig['silica']> = { ...silica };
  if (process.env.LAYMAN_SILICA_URL && out.url === process.env.LAYMAN_SILICA_URL) delete out.url;
  if (process.env.LAYMAN_SILICA_TOKEN && out.token === process.env.LAYMAN_SILICA_TOKEN) delete out.token;
  return out as LaymanConfig['silica'];
}

/**
 * `LAYMAN_SILICA_URL` / `LAYMAN_SILICA_TOKEN` over a saved value that is only the default (the
 * loopback URL, an empty token): any Settings save writes the whole `silica` block, so without
 * this a container started beside Silica would go on calling 127.0.0.1 with no token. A value
 * the user chose still wins (Settings says so); one set back to the default, or cleared, gives way
 * again at once (`updateConfig` applies this too).
 */
const SILICA_DEFAULTS = SilicaConfigSchema.parse({});

function envOverDefaults(saved: Partial<LaymanConfig['silica']>): Partial<LaymanConfig['silica']> {
  const out: Partial<LaymanConfig['silica']> = {};
  const url = process.env.LAYMAN_SILICA_URL;
  const token = process.env.LAYMAN_SILICA_TOKEN;
  if (url && (!saved.url || saved.url === SILICA_DEFAULTS.url)) out.url = url;
  if (token && !saved.token) out.token = token;
  return out;
}

export async function loadConfig(
  cliFlags: Partial<LaymanConfig> = {}
): Promise<LaymanConfig> {
  // Static file config (cosmiconfig — .laymanrc etc.)
  let fileConfig: Partial<LaymanConfig> = {};
  try {
    const result = await explorer.search();
    if (result && !result.isEmpty) {
      fileConfig = result.config as Partial<LaymanConfig>;
    }
  } catch {
    // No config file — use defaults
  }

  // Auto-saved runtime config (layman.json in the data dir; see config/paths.ts)
  let runtimeFile = loadRuntimeConfig();

  // Existing users who already have a config file should not see the wizard
  if (Object.keys(runtimeFile).length > 0 && runtimeFile.setupWizardComplete === undefined) {
    runtimeFile.setupWizardComplete = true;
  }

  // Env vars
  const envConfig: Partial<LaymanConfig> = {};
  if (process.env.LAYMAN_PORT) envConfig.port = parseInt(process.env.LAYMAN_PORT, 10);
  if (process.env.LAYMAN_HOST) envConfig.host = process.env.LAYMAN_HOST;
  if (process.env.LAYMAN_AUTO_ANALYZE) {
    envConfig.autoAnalyze = process.env.LAYMAN_AUTO_ANALYZE as 'all' | 'medium' | 'high' | 'none';
  }
  if (process.env.LAYMAN_AUTO_APPROVE) {
    const raw = process.env.LAYMAN_AUTO_APPROVE;
    if (raw === 'true' || raw === 'all') envConfig.autoApprove = 'all';
    else if (raw === 'false' || raw === 'none') envConfig.autoApprove = 'none';
    else if (raw === 'medium' || raw === 'low') envConfig.autoApprove = raw;
  }
  // Silica's service, for a container started beside it (the lowest layer: Settings wins).
  if (process.env.LAYMAN_SILICA_URL || process.env.LAYMAN_SILICA_TOKEN) {
    envConfig.silica = {
      ...(process.env.LAYMAN_SILICA_URL ? { url: process.env.LAYMAN_SILICA_URL } : {}),
      ...(process.env.LAYMAN_SILICA_TOKEN ? { token: process.env.LAYMAN_SILICA_TOKEN } : {}),
    } as LaymanConfig['silica'];
  }
  if (process.env.ANTHROPIC_API_KEY && !envConfig.analysis) {
    envConfig.analysis = { provider: 'anthropic', model: 'sonnet', maxTokens: 400, temperature: 0.1 };
  }

  // The old top-level `theme` becomes `appearance.theme`, in each source before the merge, so a
  // source's appearance keeps its precedence over another's.
  fileConfig = migrateTheme(fileConfig);
  runtimeFile = migrateTheme(runtimeFile);

  // Merge order: defaults → env vars → static file → auto-saved runtime → CLI flags
  // CLI flags (port, host, etc.) always win; runtime file wins over static file
  const merged = {
    ...envConfig,
    ...fileConfig,
    ...runtimeFile,
    ...cliFlags,
    analysis: {
      ...envConfig.analysis,
      ...fileConfig.analysis,
      ...runtimeFile.analysis,
      ...cliFlags.analysis,
    },
    autoAllow: {
      ...envConfig.autoAllow,
      ...fileConfig.autoAllow,
      ...runtimeFile.autoAllow,
      ...cliFlags.autoAllow,
    },
    // Deep-merge sync so a partial runtime/file config can never blank the
    // persisted hostId (which would orphan every row stamped with it).
    sync: {
      ...envConfig.sync,
      ...fileConfig.sync,
      ...runtimeFile.sync,
      ...cliFlags.sync,
    },
    // Deep-merge so a file setting only memoryServers keeps memoryPaths.
    activity: {
      ...envConfig.activity,
      ...fileConfig.activity,
      ...runtimeFile.activity,
      ...cliFlags.activity,
    },
    // Deep-merge so a partial config (only `styx.enabled`) keeps `godotDir`.
    styx: {
      ...envConfig.styx,
      ...fileConfig.styx,
      ...runtimeFile.styx,
      ...cliFlags.styx,
      tabs: {
        ...envConfig.styx?.tabs,
        ...fileConfig.styx?.tabs,
        ...runtimeFile.styx?.tabs,
        ...cliFlags.styx?.tabs,
      },
    },
    // Deep-merge so a partial config (only `silica.enabled`) keeps `url`, and one harness's
    // switch keeps the others'.
    silica: {
      ...envConfig.silica,
      ...fileConfig.silica,
      ...runtimeFile.silica,
      ...cliFlags.silica,
      ...envOverDefaults({ ...fileConfig.silica, ...runtimeFile.silica, ...cliFlags.silica }),
      harnesses: {
        ...envConfig.silica?.harnesses,
        ...fileConfig.silica?.harnesses,
        ...runtimeFile.silica?.harnesses,
        ...cliFlags.silica?.harnesses,
      },
    },
    appearance: mergeAppearance(envConfig.appearance, fileConfig.appearance, runtimeFile.appearance, cliFlags.appearance),
    // Deep-merge glove and glove.network so a partial config (e.g. only
    // `glove.enabled`) can neither blank `home` nor reset the network block.
    glove: {
      ...envConfig.glove,
      ...fileConfig.glove,
      ...runtimeFile.glove,
      ...cliFlags.glove,
      network: {
        ...envConfig.glove?.network,
        ...fileConfig.glove?.network,
        ...runtimeFile.glove?.network,
        ...cliFlags.glove?.network,
        tabs: {
          ...envConfig.glove?.network?.tabs,
          ...fileConfig.glove?.network?.tabs,
          ...runtimeFile.glove?.network?.tabs,
          ...cliFlags.glove?.network?.tabs,
        },
      },
    },
  };

  merged.glove = migrateGloveHome(merged.glove);
  return LaymanConfigSchema.parse(merged);
}

/**
 * glove v2's `glove.sessionsDir` (`~/.glove/envs`) became v3's `glove.home`
 * (`~/.glove`): its parent. Read once, when `home` is absent; the schema then
 * drops the old key, and the next save writes only `home`.
 */
export function migrateGloveHome<T extends Record<string, unknown> | undefined>(glove: T): T {
  if (!glove || typeof glove.home === 'string' || typeof glove.sessionsDir !== 'string') return glove;
  const { sessionsDir, ...rest } = glove;
  const trimmed = (sessionsDir as string).replace(/\/+$/, '');
  const home = trimmed.includes('/') ? trimmed.slice(0, trimmed.lastIndexOf('/')) || '/' : '~/.glove';
  return { ...rest, home } as unknown as T;
}

/** What each value of the old top-level `theme` field meant, as a theme id. */
const LEGACY_THEME: Record<string, AppearanceConfig['theme']> = { dark: 'classic', light: 'daylight', system: 'system' };

/**
 * The old top-level `theme` (`dark` | `light` | `system`) becomes `appearance.theme`, unless the
 * same config already chose one. Returns a copy without the old key (the schema would drop it
 * anyway); the next save writes only `appearance`.
 */
export function migrateTheme<T extends object>(config: T): T {
  if (!('theme' in config)) return config;
  const { theme, ...rest } = config as Record<string, unknown>;
  const legacy = LEGACY_THEME[String(theme)];
  const appearance = rest.appearance && typeof rest.appearance === 'object' ? rest.appearance as Record<string, unknown> : {};
  if (legacy && appearance.theme === undefined) rest.appearance = { ...appearance, theme: legacy };
  return rest as T;
}

/**
 * The config sources' appearance blocks, lowest precedence first, merged field by field so a
 * partial block (only `theme`) keeps the other choices. Each source's invalid fields are dropped
 * first, so one falls back to a lower source's valid choice rather than straight to the default.
 * `overrides` is taken whole from the highest source that holds an overrides object, even an
 * empty one: merging per theme, or skipping an empty map, would bring back colours the user
 * cleared in Settings from a lower source on the next start.
 */
export function mergeAppearance(...sources: unknown[]): Partial<AppearanceConfig> {
  const out: Partial<AppearanceConfig> = {};
  for (const s of sources) {
    Object.assign(out, validAppearanceUpdate(s));
    // A source holding an overrides object wins whole, even an empty one: that is how the
    // runtime file records "the user cleared them". A stored map keeps its good entries: a
    // hand-edited typo must not cost the rest.
    const o = s && typeof s === 'object' ? (s as { overrides?: unknown }).overrides : undefined;
    if (o && typeof o === 'object' && !Array.isArray(o)) out.overrides = cleanOverrides(o);
  }
  return out;
}

let runtimeConfig: LaymanConfig | null = null;

/** The URL hooks are installed under: `hookUrl` if set, else the listen address. */
export function resolveHookUrl(config: Pick<LaymanConfig, 'hookUrl' | 'host' | 'port'>): string {
  return config.hookUrl ?? `http://${config.host}:${config.port}`;
}

export function getConfig(): LaymanConfig {
  if (!runtimeConfig) throw new Error('Config not initialized. Call loadConfig() first.');
  return runtimeConfig;
}

export function setConfig(config: LaymanConfig): void {
  runtimeConfig = config;
}

function appearanceAfter(current: AppearanceConfig, update: unknown): AppearanceConfig {
  const valid = validAppearanceUpdate(update);
  return { ...current, ...valid, overrides: mergeOverrides(current.overrides, valid.overrides) };
}

export function updateConfig(updates: ConfigUpdate): LaymanConfig {
  if (!runtimeConfig) throw new Error('Config not initialized.');
  // No `migrateTheme` here: the dashboard never read `theme`, and a stale tab sending the whole
  // old config (`theme: 'dark'`, the old default) would overwrite the user's choice. The schema
  // drops the key.
  runtimeConfig = LaymanConfigSchema.parse({
    ...runtimeConfig,
    ...updates,
    analysis: { ...runtimeConfig.analysis, ...updates.analysis },
    autoAllow: { ...runtimeConfig.autoAllow, ...updates.autoAllow },
    // Deep-merge so a Settings update that omits sync.hostId (or sends only a
    // role change) keeps the persisted identity instead of minting a new one.
    sync: { ...runtimeConfig.sync, ...updates.sync },
    activity: { ...runtimeConfig.activity, ...updates.activity },
    // Deep-merge so an update carrying only `styx.enabled` keeps `godotDir`.
    styx: { ...runtimeConfig.styx, ...updates.styx, tabs: { ...runtimeConfig.styx.tabs, ...updates.styx?.tabs } },
    // Deep-merge so an update carrying only `silica.enabled` keeps `url`, and one harness's
    // switch keeps the others'.
    silica: {
      ...runtimeConfig.silica,
      ...updates.silica,
      ...envOverDefaults({ ...runtimeConfig.silica, ...updates.silica }),
      harnesses: { ...runtimeConfig.silica.harnesses, ...updates.silica?.harnesses },
    },
    // Deep-merge so an update carrying one appearance choice keeps the others, and one
    // carrying a value this version does not know keeps the current choice. `overrides` merge
    // per theme: a theme sent replaces that theme's map (so one colour can be removed, and an
    // empty map clears the theme); themes not sent keep theirs.
    appearance: appearanceAfter(runtimeConfig.appearance, updates.appearance),
    // Deep-merge so a Settings update carrying only `glove.enabled` keeps
    // `home` and the network block (and one carrying only a network
    // toggle keeps the rest of it).
    glove: {
      ...runtimeConfig.glove,
      ...updates.glove,
      network: {
        ...runtimeConfig.glove.network,
        ...updates.glove?.network,
        tabs: { ...runtimeConfig.glove.network.tabs, ...updates.glove?.network?.tabs },
      },
    },
  });
  return runtimeConfig;
}
