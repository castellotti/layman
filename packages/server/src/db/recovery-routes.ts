import { statSync } from 'fs';
import { join } from 'path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { laymanDbPath } from '../config/paths.js';
import type { LaymanConfig } from '../config/schema.js';
import { tildeHostPath } from '../netobs/discovery.js';
import { deleteBackup, listBackups, type BackupsState, type DatabaseBackups, type DatabaseFile } from './backups.js';
import { backupsDirOf } from './health.js';
import type { DatabaseRebuild, RebuildStatus } from './rebuild.js';
import { lastSwap, undoable, type LastSwap, type SwapOp } from './swap.js';

/** `retry`: open the database again as it is, for a user who mended the file themselves. */
export type RecoveryAction = SwapOp | 'retry';

/** What the routes ask of the supervisor, which restarts the server around a swap. */
export interface RecoveryControl {
  mode: 'running' | 'recovery';
  /** Changes when an action is over: a page that asked for one waits for another. */
  instance: number;
  /** Why the database could not be opened, in recovery mode. */
  error: string | null;
  /** The file itself is wrong, rather than locked or not readable: only then may it be set aside. */
  damaged: boolean;
  /** Why the last action did not happen, or null. */
  actionError: string | null;
  /** Hooks answered but not recorded, in recovery mode. */
  missedHooks: number;
  /** Outlives the servers: a rebuilt file waits here to be chosen. */
  rebuild: DatabaseRebuild;
  busy(): boolean;
  /** Runs after the reply has left; the outcome shows in the next server's status. */
  request(action: RecoveryAction, backup?: string): void;
}

/** Mirrored in packages/web/src/lib/db-recovery.ts. Paths are the host's. */
export interface DbRecoveryStatus {
  mode: 'running' | 'recovery';
  instance: number;
  busy: boolean;
  error: string | null;
  damaged: boolean;
  actionError: string | null;
  missedHooks: number;
  /** The database file and its size, or null when it is not there. */
  file: string;
  bytes: number | null;
  syncRole: LaymanConfig['sync']['role'];
  /** The database an Undo would put back. */
  undo: { file: string; bytes: number | null; at: number } | null;
  /** The last change made: what was moved away, and when. */
  last: LastSwap | null;
}

const sizeOf = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

function status(control: RecoveryControl, config: LaymanConfig): DbRecoveryStatus {
  const dbPath = laymanDbPath();
  const kept = (s: LastSwap) => join(backupsDirOf(dbPath), s.file);
  const undo = undoable(dbPath);
  const last = lastSwap(dbPath);
  return {
    mode: control.mode,
    instance: control.instance,
    busy: control.busy(),
    error: control.error,
    damaged: control.damaged,
    actionError: control.actionError,
    missedHooks: control.missedHooks,
    file: tildeHostPath(dbPath),
    bytes: sizeOf(dbPath),
    syncRole: config.sync.role,
    undo: undo && { file: tildeHostPath(kept(undo)), bytes: sizeOf(kept(undo)), at: undo.at },
    last: last && { ...last, file: tildeHostPath(kept(last)) },
  };
}

const urlOf = (url: string | undefined): URL | null => {
  try {
    return url ? new URL(url) : null;
  } catch {
    return null;
  }
};

/** Names no public DNS server answers for: addresses, and names of the local network (`mymac`, `mymac.local`). */
const LOCAL_NAME = /^(\[[\da-f:.]+\]|\d+(\.\d+){3}|[^.]+|[^.]+\.local)$/;

/**
 * A browser names the page a POST comes from, and any site can post to localhost. Changing the
 * database is only for Layman's own page (or a program, which sends no Origin).
 *
 * That the page and the address agree is not enough: a site can point its own name at 127.0.0.1
 * after its page has loaded (DNS rebinding), and they agree then too. So the name must be a local
 * one or one Layman was told of.
 */
export function fromOwnPage(
  { headers: { origin, host } }: Pick<FastifyRequest, 'headers'>,
  config: Pick<LaymanConfig, 'host' | 'publicUrl' | 'hookUrl'>,
): boolean {
  if (origin === undefined) return true;
  const page = urlOf(origin);
  if (!page) return false;
  const publicUrl = urlOf(config.publicUrl);
  if (page.origin === publicUrl?.origin) return true;
  return page.host === host
    && (LOCAL_NAME.test(page.hostname) || [config.host, publicUrl?.hostname, urlOf(config.hookUrl)?.hostname].includes(page.hostname));
}

const NOT_OWN_PAGE = 'This can only be done from Layman\'s own page. If this is it, open it at localhost or by its IP address, or set publicUrl in layman.json to the address you use.';

/** Answers a request to change the database that may not be made, or not now. True when it did. */
function refused(request: FastifyRequest, reply: FastifyReply, control: RecoveryControl, config: LaymanConfig): boolean {
  if (!fromOwnPage(request, config)) void reply.status(403).send({ error: NOT_OWN_PAGE });
  else if (control.busy()) void reply.status(409).send({ error: 'The database is already being changed.' });
  else return false;
  return true;
}

/** Mirrored in packages/web/src/lib/db-backups.ts. */
export interface BackupsStatus extends BackupsState {
  /** The folder, as the user's own machine names it. */
  dir: string;
  files: DatabaseFile[];
}

/**
 * The databases kept in `backups/`. The recovery server registers these without `live`: it can list
 * and restore, and there is no open database to copy or compare.
 */
export function registerDbBackupRoutes(
  fastify: FastifyInstance,
  control: RecoveryControl,
  { getConfig, live }: {
    getConfig: () => LaymanConfig;
    live?: { backups: DatabaseBackups; eventsSince: (file: DatabaseFile) => number | null };
  },
): void {
  const find = (name: string) => listBackups(laymanDbPath()).find((f) => f.name === name);
  const NOT_FOUND = { error: 'There is no such backup.' };

  fastify.get('/api/db/backups', async (): Promise<BackupsStatus> => ({
    dir: tildeHostPath(backupsDirOf(laymanDbPath())),
    files: listBackups(laymanDbPath()),
    ...(live?.backups.state() ?? { running: false, error: null }),
  }));

  fastify.post<{ Params: { name: string } }>('/api/db/backups/:name/restore', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    if (!find(request.params.name)?.restorable) return reply.status(404).send(NOT_FOUND);
    // Another program may be writing to a file that is only locked.
    if (control.mode === 'recovery' && !control.damaged) return reply.status(409).send({ error: 'The database file is not damaged, so it stays in place.' });
    control.request('restore', request.params.name);
    return reply.status(202).send({ instance: control.instance });
  });

  if (!live) return;

  fastify.get<{ Params: { name: string } }>('/api/db/backups/:name/since', async (request, reply) => {
    const file = find(request.params.name);
    return file ? { events: live.eventsSince(file) } : reply.status(404).send(NOT_FOUND);
  });

  /** Answers at once; `running` and `error` in the list say how it went. */
  fastify.post('/api/db/backups', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    try {
      live.backups.make('manual').catch(() => {});
    } catch (err) {
      return reply.status(409).send({ error: `No backup was made: ${(err as Error).message}.` });
    }
    return reply.status(202).send({ ok: true });
  });

  fastify.delete<{ Params: { name: string } }>('/api/db/backups/:name', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    if (!find(request.params.name)) return reply.status(404).send(NOT_FOUND);
    deleteBackup(laymanDbPath(), request.params.name);
    return { ok: true };
  });
}

/**
 * Reading a damaged database into a new one (`rebuild.ts`), and choosing the result.
 * @param options whether the database is known to be damaged, and how to copy it.
 */
export function registerDbRebuildRoutes(
  fastify: FastifyInstance,
  control: RecoveryControl,
  { getConfig, damaged, copy }: { getConfig: () => LaymanConfig; damaged: () => boolean; copy: (dest: string, signal: AbortSignal) => Promise<void> },
): void {
  const { rebuild } = control;
  fastify.get('/api/db/rebuild', async (): Promise<RebuildStatus> => rebuild.status());

  fastify.post('/api/db/rebuild', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    if (!damaged()) return reply.status(409).send({ error: 'The database is not damaged, so there is nothing to rebuild.' });
    try {
      rebuild.start({ copy, redact: getConfig().piiFilter });
    } catch (err) {
      return reply.status(409).send({ error: `The database was not read: ${(err as Error).message}.` });
    }
    return reply.status(202).send(rebuild.status());
  });

  fastify.delete('/api/db/rebuild', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    await rebuild.cancel();
    return rebuild.status();
  });

  fastify.post('/api/db/rebuild/use', async (request, reply) => {
    if (refused(request, reply, control, getConfig())) return reply;
    if (!rebuild.ready()) return reply.status(409).send({ error: 'There is no rebuilt database to use.' });
    control.request('rebuild');
    return reply.status(202).send({ instance: control.instance });
  });
}

export function registerDbRecoveryRoutes(
  fastify: FastifyInstance,
  control: RecoveryControl,
  { getConfig }: { getConfig: () => LaymanConfig },
): void {
  fastify.get('/api/db/recovery', async () => status(control, getConfig()));

  fastify.post<{ Params: { action: string } }>('/api/db/recovery/:action', async (request, reply) => {
    const { action } = request.params;
    if (action !== 'start-empty' && action !== 'undo' && action !== 'retry') return reply.status(404).send({ error: 'Not found' });
    if (refused(request, reply, control, getConfig())) return reply;
    // A database that opens still holds readable history, which starting empty would hide.
    if (action !== 'undo' && control.mode !== 'recovery') return reply.status(409).send({ error: 'The database is open: there is nothing to recover.' });
    if (action === 'undo' && !undoable(laymanDbPath())) return reply.status(409).send({ error: 'There is nothing to undo.' });
    control.request(action);
    return reply.status(202).send({ instance: control.instance });
  });
}
