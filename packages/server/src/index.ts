#!/usr/bin/env node
import { Command } from 'commander';
import { spawn } from 'child_process';
import { existsSync, writeFileSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

import { startSupervised, type Supervised } from './supervisor.js';
import { finishPendingSwap, swapUnfinished } from './db/swap.js';
import { HookInstaller, findOrphanedProjectHooks, removeRetiredHooks, repairOrphanedProjectHooks } from './hooks/installer.js';
import { loadConfig, resolveHookUrl, setConfig } from './config/config.js';
import { migrateLegacyData, laymanDbPath } from './config/paths.js';
import type { LaymanConfig } from './config/schema.js';

/** Finish a change of the database file that was cut short (db/swap.ts). */
function finishDatabaseSwap(): void {
  const dbPath = laymanDbPath();
  try {
    const op = finishPendingSwap(dbPath);
    if (op) console.log(`[db] Finished a change of the database that was interrupted (${op}).`);
  } catch (err) {
    console.error(`[db] A change of the database was interrupted and could not be finished: ${(err as Error).message}`);
    // Put back as it was: carry on with it. Otherwise nothing may open or create a database there.
    if (swapUnfinished(dbPath)) process.exit(1);
  }
}

/**
 * Move Layman's data/config out of the legacy ~/.claude location on first
 * launch (non-destructive copy). Runs before loadConfig/openDatabase so both
 * read from the new path. No-op once migrated. See config/paths.ts.
 */
function prepareData(): void {
  // First, or the migration would copy an old database into the gap a cut-short swap left.
  finishDatabaseSwap();
  for (const msg of migrateLegacyData()) console.log(`[layman] ${msg}`);
}

const PID_FILE = join(tmpdir(), 'layman.pid');
const __dirname = dirname(fileURLToPath(import.meta.url));
const { version: VERSION } = JSON.parse(
  readFileSync(resolve(__dirname, '../package.json'), 'utf-8')
) as { version: string };

const program = new Command();

program
  .name('layman')
  .description('Claude Code companion — monitor and approve tool calls via a browser UI')
  .version(VERSION);

// ── layman start ──────────────────────────────────────────────────────────────
program
  .command('start')
  .description('Start the Layman server')
  .option('-p, --port <number>', 'Port to listen on', '8880')
  .option('--host <host>', 'Host to bind to', 'localhost')
  .option('--analysis-model <model>', 'Analysis model (haiku|sonnet|opus or full model name)')
  .option('--analysis-endpoint <url>', 'Custom OpenAI-compatible endpoint URL')
  .option('--analysis-api-key <key>', 'API key for analysis model')
  .option('--auto-analyze <mode>', 'Auto-analyze mode: all|risky|none')
  .option('--no-open', 'Do not open browser automatically')
  .option('--hook-timeout <seconds>', 'Hook timeout in seconds', '300')
  .option('--hook-url <url>', 'URL written into hook config (overrides host:port, useful for Docker)')
  .action(async (options) => {
    // Only include analysis in cliFlags when explicitly passed — otherwise
    // the defaults would override the user's saved runtime config on every restart.
    const analysisFlags: Partial<LaymanConfig['analysis']> = {};
    if (options.analysisEndpoint !== undefined) {
      analysisFlags.provider = 'openai-compatible';
      analysisFlags.endpoint = options.analysisEndpoint;
    }
    if (options.analysisModel !== undefined) analysisFlags.model = options.analysisModel;
    if (options.analysisApiKey !== undefined) analysisFlags.apiKey = options.analysisApiKey;

    const cliFlags: Partial<LaymanConfig> = {
      port: parseInt(options.port, 10),
      host: options.host,
      ...(options.autoAnalyze !== undefined ? { autoAnalyze: options.autoAnalyze as 'all' | 'medium' | 'high' | 'none' } : {}),
      open: options.open !== false,
      hookTimeout: parseInt(options.hookTimeout, 10),
      hookUrl: options.hookUrl,
      ...(Object.keys(analysisFlags).length > 0 ? { analysis: analysisFlags as LaymanConfig['analysis'] } : {}),
    };

    prepareData();
    const config = await loadConfig(cliFlags);
    setConfig(config);

    await startServer(config);
  });

// ── layman stop ───────────────────────────────────────────────────────────────
program
  .command('stop')
  .description('Stop the Layman server')
  .action(async () => {
    const config = await loadConfig({});

    // Signal running server to shutdown
    if (existsSync(PID_FILE)) {
      try {
        const pidStr = readFileSync(PID_FILE, 'utf-8').trim();
        const pid = parseInt(pidStr, 10);
        process.kill(pid, 'SIGTERM');
        console.log(`Sent shutdown signal to Layman server (PID ${pid})`);
      } catch {
        // Server may already be stopped
      }
    }

    // Try HTTP shutdown as fallback
    try {
      await fetch(`http://${config.host}:${config.port}/api/shutdown`, { method: 'POST' });
    } catch {
      // Server may not be running
    }

    console.log('Layman stopped.');
  });

// ── layman wrap ───────────────────────────────────────────────────────────────
program
  .command('wrap <command...>')
  .description('Start Layman server, run command, cleanup on exit')
  .option('-p, --port <number>', 'Port to listen on', '8880')
  .option('--host <host>', 'Host to bind to', 'localhost')
  .option('--analysis-model <model>', 'Analysis model')
  .option('--analysis-endpoint <url>', 'Custom OpenAI-compatible endpoint URL')
  .option('--analysis-api-key <key>', 'API key for analysis model')
  .option('--auto-analyze <mode>', 'Auto-analyze mode: all|risky|none')
  .option('--no-open', 'Do not open browser automatically')
  .option('--hook-timeout <seconds>', 'Hook timeout in seconds', '300')
  .option('--hook-url <url>', 'URL written into hook config (overrides host:port, useful for Docker)')
  .action(async (commandArgs: string[], options) => {
    const analysisFlags: Partial<LaymanConfig['analysis']> = {};
    if (options.analysisEndpoint !== undefined) {
      analysisFlags.provider = 'openai-compatible';
      analysisFlags.endpoint = options.analysisEndpoint;
    }
    if (options.analysisModel !== undefined) analysisFlags.model = options.analysisModel;
    if (options.analysisApiKey !== undefined) analysisFlags.apiKey = options.analysisApiKey;

    const cliFlags: Partial<LaymanConfig> = {
      port: parseInt(options.port, 10),
      host: options.host,
      ...(options.autoAnalyze !== undefined ? { autoAnalyze: options.autoAnalyze as 'all' | 'medium' | 'high' | 'none' } : {}),
      open: options.open !== false,
      hookTimeout: parseInt(options.hookTimeout, 10),
      hookUrl: options.hookUrl,
      ...(Object.keys(analysisFlags).length > 0 ? { analysis: analysisFlags as LaymanConfig['analysis'] } : {}),
    };

    prepareData();
    const config = await loadConfig(cliFlags);
    setConfig(config);

    const server = await startServer(config, { noExit: true });

    const [cmd, ...args] = commandArgs;
    console.log(`\nRunning: ${commandArgs.join(' ')}\n`);

    const child = spawn(cmd, args, {
      stdio: 'inherit',
      shell: false,
    });

    const cleanup = async (): Promise<void> => {
      await server.stop();
    };

    child.on('exit', (code) => {
      void cleanup().finally(() => {
        process.exit(code ?? 0);
      });
    });

    process.on('SIGINT', () => {
      child.kill('SIGINT');
    });

    process.on('SIGTERM', () => {
      child.kill('SIGTERM');
    });
  });

// ── layman status ─────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show Layman server status')
  .option('-p, --port <number>', 'Port to check', '8880')
  .option('--host <host>', 'Host to check', 'localhost')
  .action(async (options) => {
    const url = `http://${options.host}:${options.port}`;
    try {
      const response = await fetch(`${url}/api/status`);
      if (response.ok) {
        const status = await response.json() as {
          pendingCount: number;
          eventCount: number;
          uptime: number;
        };
        console.log(`Layman is running at ${url}`);
        console.log(`  Pending approvals: ${status.pendingCount}`);
        console.log(`  Events recorded: ${status.eventCount}`);
        console.log(`  Uptime: ${status.uptime}s`);

        const installer = new HookInstaller({
          serverUrl: url,
          hookTimeout: 300,
        });
        const setupStatus = installer.getStatus();
        console.log(`  Hooks installed: ${setupStatus.hooksInstalled ? 'yes' : 'no'}`);
        console.log(`  Command installed: ${setupStatus.commandInstalled ? 'yes' : 'no'}`);
      } else {
        const { error } = await response.json().catch(() => ({})) as { error?: string };
        console.log(error ?? 'Layman server responded with an error.');
      }
    } catch {
      console.log(`Layman is not running at ${url}`);

      const installer = new HookInstaller({
        serverUrl: url,
        hookTimeout: 300,
      });
      if (installer.isInstalled()) {
        console.log('  Warning: Hooks are installed but server is not running!');
        console.log('  Run `layman start` to start the server.');
      }
    }
  });

// ─────────────────────────────────────────────────────────────────────────────

async function startServer(
  config: LaymanConfig,
  opts: { noExit?: boolean } = {}
): Promise<Supervised> {
  let server: Supervised;
  try {
    server = await startSupervised({
      version: VERSION,
      onFatal: (err) => {
        console.error('Failed to start Layman server again:', err);
        process.exit(1);
      },
    });
  } catch (err) {
    console.error('Failed to start Layman server:', err);
    process.exit(1);
  }

  const port = server.getPort();

  // Runs whether or not the user reinstalls: a retired hook breaks the harness.
  try {
    const removed = removeRetiredHooks(resolveHookUrl(config));
    if (removed > 0) console.log(`[layman] Removed ${removed} retired worktree hook(s) from ~/.claude/settings.json`);
  } catch (err) {
    console.warn('[layman] Could not remove retired hooks:', err);
  }

  // Write PID file
  writeFileSync(PID_FILE, String(process.pid));

  const url = `http://${config.host}:${port}`;

  console.log(`\nLayman v${VERSION} running at ${url}`);
  console.log(server.mode() === 'recovery'
    ? 'Its database is damaged and cannot be opened: open the address above to recover it.\n'
    : 'Use /layman in your AI agent to activate monitoring for a session\n');

  if (config.open) {
    void openBrowser(url);
  }

  const shutdown = async (): Promise<void> => {
    console.log('\nShutting down Layman...');
    await server.stop();
    if (existsSync(PID_FILE)) {
      try {
        const { unlinkSync } = await import('fs');
        unlinkSync(PID_FILE);
      } catch {
        // Ignore
      }
    }
    if (!opts.noExit) process.exit(0);
  };

  if (!opts.noExit) {
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  }

  return server;
}

async function openBrowser(url: string): Promise<void> {
  try {
    const { default: open } = await import('open');
    await open(url);
  } catch {
    // Browser open failed — not critical
  }
}

// ── layman repair-hooks ───────────────────────────────────────────────────────
// Lives on the CLI rather than the HTTP API because the Docker container only
// mounts ~/.claude and friends — it cannot see a project's .claude directory,
// which is exactly where these orphans live.
program
  .command('repair-hooks [dir]')
  .description("Remove orphaned project-level Layman hooks that duplicate the global ones")
  .option('--dry-run', 'Report what would be removed without writing')
  .action(async (dir: string | undefined, options: { dryRun?: boolean }) => {
    const projectDir = resolve(dir ?? process.cwd());
    const config = await loadConfig({});
    const serverUrl = resolveHookUrl(config);

    const reports = options.dryRun
      ? findOrphanedProjectHooks(projectDir, serverUrl)
      : repairOrphanedProjectHooks(projectDir, serverUrl);

    if (reports.length === 0) {
      console.log(`No orphaned Layman hooks found in ${projectDir}`);
      return;
    }

    const total = reports.reduce((n, r) => n + r.hookCount, 0);
    console.log(
      options.dryRun
        ? `Would remove ${total} orphaned Layman hook(s):`
        : `Removed ${total} orphaned Layman hook(s):`,
    );

    for (const report of reports) {
      console.log(`\n  ${report.path}`);
      console.log(`    events: ${report.events.join(', ')}`);
      if (report.duplicatedEvents.length > 0) {
        console.log(`    duplicated: ${report.duplicatedEvents.join(', ')}`);
      }
    }

    console.log(
      options.dryRun
        ? '\nRe-run without --dry-run to apply.'
        : '\nLayman installs hooks globally in ~/.claude/settings.json; these project-level\n' +
          'copies were merged on top of them, so every hook fired twice.',
    );
  });

// ── layman dedupe-pi-replays ──────────────────────────────────────────────────
// A one-off for databases recorded before the pi watcher skipped what a restart's replay had
// already recorded: each restart could record a young session's turns again. See db/dedupe.ts.
// Stop Layman first (or run it inside the container) so only one process writes the database.
program
  .command('dedupe-pi-replays')
  .description('Remove pi events recorded more than once by restarts of an older Layman')
  .option('--apply', 'Delete the copies (default: report only)')
  .action(async (options: { apply?: boolean }) => {
    const { openDatabase } = await import('./db/database.js');
    const { findPiReplayDuplicates, deleteEvents } = await import('./db/dedupe.js');
    finishDatabaseSwap();
    const db = openDatabase();
    try {
      const plan = findPiReplayDuplicates(db);
      if (plan.ids.length === 0) {
        console.log(`No replayed pi events found in ${laymanDbPath()}`);
        return;
      }
      if (!options.apply) {
        console.log(`Would remove ${plan.ids.length} copied pi event(s) across ${plan.sessions} session(s) from ${laymanDbPath()}.`);
        console.log('Re-run with --apply to delete them. The earliest copy of each is kept.');
        return;
      }
      const n = deleteEvents(db, plan.ids);
      console.log(`Removed ${n} copied pi event(s) across ${plan.sessions} session(s).`);
    } finally {
      db.close();
    }
  });

program.parse(process.argv);
