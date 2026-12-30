import { z } from 'zod';

export const AutoAllowRulesSchema = z.object({
  readOnly: z.boolean().default(true),
  safeEdits: z.boolean().default(false),
  trustedCommands: z.array(z.string()).default([]),
});

export const PROVIDER_OPTIONS = ['anthropic', 'openai', 'openai-compatible', 'litellm'] as const;
export type AnalysisProvider = typeof PROVIDER_OPTIONS[number];

export const AnalysisConfigSchema = z.object({
  provider: z.enum(PROVIDER_OPTIONS).default('anthropic'),
  model: z.string().default('sonnet'),
  endpoint: z.string().optional(),
  apiKey: z.string().optional(),
  maxTokens: z.number().int().positive().default(400),
  temperature: z.number().min(0).max(2).default(0.1),
});

export const DEFAULT_LAYMANS_PROMPT = 'Explain what the AI is doing here in absolute layman\'s terms to someone who has no understanding of technology';

export const DriftThresholdsSchema = z.object({
  green: z.number().min(0).max(100).default(15),
  yellow: z.number().min(0).max(100).default(30),
  orange: z.number().min(0).max(100).default(50),
}).refine(
  (v) => v.green < v.yellow && v.yellow < v.orange,
  { message: 'Drift thresholds must satisfy: green < yellow < orange' }
);

export const DriftMonitoringConfigSchema = z.object({
  enabled: z.boolean().default(false),
  checkIntervalToolCalls: z.number().int().min(1).max(100).default(10),
  checkIntervalMinutes: z.number().int().min(1).max(60).default(5),
  sessionDriftThresholds: DriftThresholdsSchema.default({}),
  rulesDriftThresholds: DriftThresholdsSchema.default({}),
  blockOnRed: z.boolean().default(false),
  remindOnOrange: z.boolean().default(true),
});

/**
 * Text-to-speech via a speaches server (OpenAI-compatible /v1/audio/speech).
 *
 * Two speed controls, not one, because speaches accepts no pitch parameter:
 * `speed` goes upstream and changes tempo with pitch preserved, while
 * `playbackRate` is applied to the audio element in the browser and — with
 * `preservePitch` off — gives the pitch-shifted "sped-up tape" effect instead.
 */
export const TtsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  endpoint: z.string().default('http://localhost:8000'),
  apiKey: z.string().default(''),
  /** Bypass the Layman proxy. Only works if speaches was started with allow_origins. */
  direct: z.boolean().default(false),
  model: z.string().default('speaches-ai/Kokoro-82M-v1.0-ONNX'),
  voice: z.string().default('af_heart'),
  speed: z.number().min(0.25).max(4).default(1.0),
  playbackRate: z.number().min(0.5).max(3).default(1.0),
  preservePitch: z.boolean().default(true),
  autoSpeak: z.enum(['none', 'final', 'all']).default('none'),
  /** Speak the layman's explanation instead of the raw response. Needs autoExplain. */
  speakLaymans: z.boolean().default(false),
  codeBlocks: z.enum(['skip', 'announce']).default('announce'),
  maxChars: z.number().int().min(200).max(20000).default(4000),
});

/**
 * Live token streaming — partial assistant output pushed to the dashboard as it
 * is generated. Only harnesses that expose a streaming hook can feed it (pi and
 * OpenCode today); for the rest its absence renders as no live row at all.
 */
export const LiveTokensConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Show the reasoning stream alongside the response stream. */
  showThinking: z.boolean().default(true),
});

/**
 * The activity map: what counts as Memory beyond Claude Code's own memory folder
 * (`~/.claude/projects/<project>/memory/`, always Memory). Read by `stationOf()`
 * in `events/station.ts` and its web copy; stations are derived at read time,
 * so a change here re-files all history at once.
 */
export const ActivityConfigSchema = z.object({
  /**
   * Path parts: a Files call on a path containing one of these is Memory. Matched as a
   * substring after separators and the home folder are normalised (`~/notes/` and
   * `/Users/me/notes/` are the same), so write a folder with its slashes: `notes` alone
   * also matches `footnotes`.
   */
  memoryPaths: z.array(z.string()).default([]),
  /**
   * MCP server names whose tools are Memory, matched whole. A Claude Code plugin's server
   * (`plugin_<plugin>_<server>`) matches its `<server>` name too.
   */
  memoryServers: z.array(z.string()).default([]),
});

/**
 * Styx: Matrix-style views of the destinations a session reached, and the same data
 * in the shape styx-godot reads (docs/extensions/styx.md). Off by default: with it
 * off there are no tabs and `/api/styx/` answers 404.
 */
export const StyxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * Where a local styx-godot web export lives, for the Matrix (Godot) tab. Empty:
   * `<Layman data dir>/styx/godot`, which a containerized Layman can see.
   */
  godotDir: z.string().default(''),
  /** Show the Matrix tabs and the Gibson tabs (each group needs `enabled`). */
  matrix: z.boolean().default(true),
  gibson: z.boolean().default(true),
  /** One switch per Styx tab, under its group's. A hidden tab is only not listed: its view still opens by link. */
  tabs: z
    .object({
      matrix: z.boolean().default(true),
      matrix2d: z.boolean().default(true),
      matrix3d: z.boolean().default(true),
      gibson: z.boolean().default(true),
      gibson2d: z.boolean().default(true),
      gibson3d: z.boolean().default(true),
    })
    .default({}),
});

/**
 * Silica: the knowledge store built from Layman's records and the Knowledge tab that asks
 * it questions (docs/extensions/silica.md). Off by default: with it off there is no tab and
 * `/api/knowledge/` answers 404.
 */
export const SilicaConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** The /mcp address of a running `silica mcp --http`. */
  url: z.string().default('http://127.0.0.1:8787/mcp'),
  /** Its bearer token; empty for a loopback service started without one. */
  token: z.string().default(''),
  /** The store folder. Empty: `<Layman data dir>/silica/store`. */
  storeDir: z.string().default(''),
  /** Harness (agent type) → in the store. A harness not named is in. */
  harnesses: z.record(z.boolean()).default({}),
  /** Sessions whose origin is another host (multi-host sync). */
  includeRemoteHosts: z.boolean().default(false),
  /** Facts asked of Silica per search query. Silica's own ceiling is 20. */
  facts: z.number().int().min(1).max(20).default(8),
  /** max_tokens of the answer. The Models section's own maxTokens (400) is for explanations. */
  maxAnswerTokens: z.number().int().min(100).max(8000).default(1200),
  /** Let the model turn the question into search queries first. */
  expandQueries: z.boolean().default(true),
  /** How long a note stays the person's word (its attestation in the store), in days from its last save. */
  noteDays: z.number().int().min(1).max(366).default(365),
  /** A Thorough question reads each session in its scope in turn: at most this many sessions. */
  thoroughSessions: z.number().int().min(5).max(100).default(40),
});

/**
 * glove — passive monitoring of sandboxed harnesses (github.com/castellotti/glove).
 *
 * glove v3 only. A glove session is a directory the user chose; the only data
 * Layman reads is what the session's grants export under `home`: with the
 * **observe** grant, `observe/<id>/net/` (network records) and
 * `observe/<id>/transcripts/` (Vibe and pi transcripts, tailed alongside native
 * ones, read-only); with the **filter** grant, `control/<id>/rules.json`, the one
 * file Layman may write. Off by default: native monitoring is entirely
 * unaffected either way.
 */
export const GloveConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * glove's home: `registry.json`, `observe/`, `control/`. Layman follows this
   * setting only, never `$GLOVE_HOME` (the container mounts `~/.glove`).
   * Replaces glove v2's `sessionsDir` (`~/.glove/envs`); `config.ts` migrates it.
   */
  home: z.string().default('~/.glove'),
  /**
   * Leave IP addresses unredacted by the PII filter in gloved sessions' events, so the network
   * views can join and show them (a fetch of `http://169.254.169.254/` stays joinable). Off:
   * redacted like every other session. Applies to events recorded from then on.
   */
  showIpAddresses: z.boolean().default(false),
  /**
   * Network views of gloved sessions (docs/extensions/glove.md → Network).
   * Only meaningful when `enabled` is true.
   */
  network: z
    .object({
      /** Read `<session>/net/` and show the Network, Map, Topology and Trace tabs. */
      enabled: z.boolean().default(true),
      /** One switch per network tab, under `enabled`. A hidden tab's view still opens by link. */
      tabs: z
        .object({
          network: z.boolean().default(true),
          map: z.boolean().default(true),
          topology: z.boolean().default(true),
          trace: z.boolean().default(true),
        })
        .default({}),
      /** False = read-only views: no block/allow toggles, nothing written. */
      controlEnabled: z.boolean().default(true),
      /** A local .mmdb (e.g. DB-IP IP to City Lite). Empty = no geolocation. Never fetched. */
      geoipDbPath: z.string().default(''),
      /**
       * Hosts and domain suffixes reached over the user's own VPN (`corp.example` covers
       * every subdomain). glove calls their flows `direct`; listed, the views show them as
       * a VPN route instead of untunnelled traffic. View only: rules and counts are unchanged.
       */
      vpnDomains: z.array(z.string()).default([]),
    })
    .default({}),
});

/**
 * Multi-host sync (docs/features.md → Multi-host sync; design in CLAUDE.md).
 *
 * `standalone` (default) is exactly today's behaviour — nothing new runs. A
 * `central` accepts pushes from enrolled remotes; a `remote` pushes its own data
 * to `centralUrl` and optionally mirrors everything else back. `hostId` is minted
 * once by `ensureHostIdentity()` and must never be edited by the UI — it is the
 * stable origin stamped onto every row, so the deep-merge in config.ts protects
 * it from a partial Settings update blanking it (which would orphan every row).
 */
export const SyncConfigSchema = z.object({
  role: z.enum(['standalone', 'central', 'remote']).default('standalone'),
  hostId: z.string().default(''),          // filled by ensureHostIdentity(); never edited by UI
  hostName: z.string().default(''),
  centralUrl: z.string().default(''),      // remote only
  token: z.string().default(''),           // remote only; plaintext, same trust level as apiKey
  intervalSeconds: z.number().int().min(2).max(300).default(5),
  mirror: z.boolean().default(false),      // remote only: pull everything else from central
  mirrorIntervalSeconds: z.number().int().min(15).max(3600).default(60),
  logRetentionDays: z.number().int().min(1).max(365).default(30),
});

/**
 * The web's theme ids (`packages/web/src/lib/themes.ts`, `THEMES`), the font, density and motion
 * choices and the default appearance, mirrored here so the server can validate what it stores. A
 * web test (`appearance-config.test.ts`) imports this file and fails when the two disagree.
 */
export const THEME_IDS = ['classic', 'ember', 'tide', 'phosphor', 'paper', 'daylight', 'contrast'] as const;
export const FONT_CHOICES = ['theme', 'sans', 'mono'] as const;
export const DENSITIES = ['comfortable', 'compact'] as const;
export const MOTIONS = ['full', 'reduced', 'off'] as const;
/** `#rgb` or `#rrggbb`, as the web's `HEX_COLOR` (`lib/color.ts`; held equal by a web test). */
export const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const isOverride = ([k, v]: [string, unknown]): boolean =>
  /^[a-z][a-z-]*$/.test(k) && typeof v === 'string' && HEX_COLOR.test(v);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isThemeId = (k: string): k is ThemeId => (THEME_IDS as readonly string[]).includes(k);
export type ThemeId = (typeof THEME_IDS)[number];

/** One theme's colours: token-shaped names with hex values. */
export type ThemeColours = Record<string, string>;
/** Per-theme colours on top of each theme, by theme id, so one theme's edits never reach another. */
export type Overrides = Partial<Record<ThemeId, ThemeColours>>;

/** A theme's colours valid as sent: every entry good (one bad entry fails the map). */
const validColours = (v: unknown): v is ThemeColours => isObject(v) && Object.entries(v).every(isOverride);

/**
 * Stored overrides with what this version cannot use dropped: unknown themes, bad entries, and
 * maps left empty. Anything that is not an object (an older flat map's values are strings, so
 * none of it survives) becomes `{}`.
 */
export function cleanOverrides(overrides: unknown): Overrides {
  if (!isObject(overrides)) return {};
  const out: Overrides = {};
  for (const [id, colours] of Object.entries(overrides)) {
    if (!isThemeId(id) || !isObject(colours)) continue;
    const kept = Object.fromEntries(Object.entries(colours).filter(isOverride)) as ThemeColours;
    if (Object.keys(kept).length) out[id] = kept;
  }
  return out;
}

/**
 * The themes of an overrides *update* that are valid as sent, each replacing that theme's map (an
 * empty map clears it). A theme whose map holds any bad entry is left out, keeping its current
 * map whole: applying only the good entries would silently remove the user's others. Null when no
 * theme survives.
 */
function validOverridesUpdate(update: unknown): Overrides | null {
  if (!isObject(update)) return null;
  const out = Object.fromEntries(Object.entries(update).filter(([id, v]) => isThemeId(id) && validColours(v))) as Overrides;
  return Object.keys(out).length ? out : null;
}

/** `current` with each theme `update` names replaced, and themes left with no colours dropped. */
export function mergeOverrides(current: Overrides, update: Overrides | undefined): Overrides {
  return cleanOverrides({ ...current, ...update });
}

/** Each appearance field's valid values, without fallbacks: what an update must hold to be kept. */
const APPEARANCE_FIELDS = {
  /** A theme id, or `system` to follow the OS between `darkTheme` and `lightTheme`. */
  theme: z.enum([...THEME_IDS, 'system']),
  darkTheme: z.enum(THEME_IDS),
  lightTheme: z.enum(THEME_IDS),
  font: z.enum(FONT_CHOICES),
  density: z.enum(DENSITIES),
  motion: z.enum(MOTIONS),
};

/** A field that takes `fallback` when absent or invalid. */
const orDefault = <T extends z.ZodTypeAny>(schema: T, fallback: z.infer<T>) => schema.catch(fallback).default(fallback);

/**
 * How the dashboard looks. A stored field this version does not know (a cut theme, a setting
 * from a newer version, a hand-edited typo) falls back to its default instead of failing the
 * whole config, so a stale `layman.json` can never stop Layman starting. The web normalises the
 * same way (`normalizeAppearance`) and drops override names that are not its tokens. An *update*
 * is filtered first instead (`validAppearanceUpdate`), so a bad value keeps the current choice.
 */
export const AppearanceSchema = z.object({
  theme: orDefault(APPEARANCE_FIELDS.theme, 'classic'),
  darkTheme: orDefault(APPEARANCE_FIELDS.darkTheme, 'classic'),
  lightTheme: orDefault(APPEARANCE_FIELDS.lightTheme, 'daylight'),
  font: orDefault(APPEARANCE_FIELDS.font, 'sans'),
  density: orDefault(APPEARANCE_FIELDS.density, 'compact'),
  motion: orDefault(APPEARANCE_FIELDS.motion, 'full'),
  overrides: z.unknown().transform(cleanOverrides),
});

/**
 * The fields of an appearance update that hold valid values; the rest are dropped. `overrides`
 * keeps only the themes sent validly (`validOverridesUpdate`); the caller merges them per theme.
 */
export function validAppearanceUpdate(update: unknown): Partial<AppearanceConfig> {
  if (!isObject(update)) return {};
  const out = Object.fromEntries(
    Object.entries(update).filter(([k, v]) =>
      Object.prototype.hasOwnProperty.call(APPEARANCE_FIELDS, k) && APPEARANCE_FIELDS[k as keyof typeof APPEARANCE_FIELDS].safeParse(v).success),
  ) as Partial<AppearanceConfig>;
  const overrides = validOverridesUpdate(update.overrides);
  if (overrides) out.overrides = overrides;
  return out;
}

export type AppearanceConfig = z.infer<typeof AppearanceSchema>;

export const LaymanConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(8880),
  host: z.string().default('localhost'),
  autoAnalyze: z.union([
    z.enum(['all', 'medium', 'high', 'none']),
    z.literal('risky').transform(() => 'medium' as const), // migrate old value
  ]).default('none'),
  autoAnalyzeDepth: z.enum(['quick', 'detailed']).default('detailed'),
  autoExplain: z.enum(['all', 'medium', 'high', 'none']).default('none'),
  autoExplainDepth: z.enum(['quick', 'detailed']).default('quick'),
  analysis: AnalysisConfigSchema.default({}),
  autoAllow: AutoAllowRulesSchema.default({}),
  hookTimeout: z.number().int().min(10).max(3600).default(300),
  /** Replaces the old top-level `theme` (dark | light | system); `migrateTheme` reads that once. */
  appearance: AppearanceSchema.catch(() => AppearanceSchema.parse({})).default({}),
  open: z.boolean().default(true),
  autoApprove: z.union([
    z.enum(['all', 'medium', 'low', 'none']),
    z.boolean().transform(b => b ? 'all' : 'none' as const),
  ]).default('medium'), // 'all'=approve everything, 'medium'=approve low+medium, 'low'=approve only low, 'none'=always prompt
  laymansPrompt: z.string().default(DEFAULT_LAYMANS_PROMPT),
  hookUrl: z.string().optional(),
  /**
   * Base URL used when generating outbound links (copy-link buttons, markdown
   * exports).  Persisted, unlike hookUrl — it is a user preference, not an
   * invocation detail.  Empty falls back to hookUrl, then host:port.
   */
  publicUrl: z.string().default(''),
  sessionRecording: z.boolean().default(false),
  recordingRecovery: z.boolean().default(false),
  historyImport: z.boolean().default(false),
  /** Back the database up once a week while recording is on (`db/backups.ts`). */
  databaseBackups: z.boolean().default(true),
  piiFilter: z.boolean().default(true),
  showFullCommand: z.boolean().default(false),
  switchToNewestSession: z.boolean().default(false),
  /**
   * Dashboard: a quiet session (`SessionInfo.quiet`: instructions loaded, a setting changed,
   * nothing more) is listed with its pane closed, and opens by itself once it does something.
   */
  dashboardHoldQuiet: z.boolean().default(true),
  collapseHistory: z.boolean().default(true),
  autoScroll: z.boolean().default(true),
  declinedClients: z.array(z.string()).default([]),
  idleThresholdMinutes: z.number().int().min(1).max(60).default(5),
  autoActivateClients: z.array(z.string()).default([]),
  /**
   * Client agent types whose tool calls Layman is allowed to suspend for approval.
   *
   * Only consulted for harnesses whose blocking is opt-in — currently just pi,
   * whose stated position is that a coding agent should not impose permission
   * popups and that confirmation flows belong to the user. Empty by default, so
   * pi runs unblocked until the user asks otherwise.
   *
   * A per-client array rather than a `pi`-specific boolean so the same toggle
   * generalises if another harness ever wants opt-in blocking. Harnesses that
   * block unconditionally (claude-code, Cline) ignore this entirely.
   */
  approvalClients: z.array(z.string()).default([]),
  driftMonitoring: DriftMonitoringConfigSchema.default({}),
  liveTokens: LiveTokensConfigSchema.default({}),
  activity: ActivityConfigSchema.default({}),
  glove: GloveConfigSchema.default({}),
  styx: StyxConfigSchema.default({}),
  silica: SilicaConfigSchema.default({}),
  sync: SyncConfigSchema.default({}),
  tts: TtsConfigSchema.default({}),
  setupWizardComplete: z.boolean().default(false),
  openWebUiUrl: z.string().default(''),
  openWebUiApiKey: z.string().default(''),
});

export type LaymanConfig = z.infer<typeof LaymanConfigSchema>;
export type SyncConfig = z.infer<typeof SyncConfigSchema>;
export type LiveTokensConfig = z.infer<typeof LiveTokensConfigSchema>;
export type ActivityConfig = z.infer<typeof ActivityConfigSchema>;
export type GloveConfig = z.infer<typeof GloveConfigSchema>;
export type StyxConfig = z.infer<typeof StyxConfigSchema>;
export type SilicaConfig = z.infer<typeof SilicaConfigSchema>;
export type AnalysisConfigType = z.infer<typeof AnalysisConfigSchema>;
export type TtsConfig = z.infer<typeof TtsConfigSchema>;
export type AutoAllowRules = z.infer<typeof AutoAllowRulesSchema>;

/** What a Settings update may carry: any fields, and of `appearance` only the choices it changes. */
export type ConfigUpdate = Omit<Partial<LaymanConfig>, 'appearance'> & { appearance?: Partial<AppearanceConfig> };
