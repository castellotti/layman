/**
 * The knowledge store's state as Settings → Extensions → Silica shows it. The types mirror
 * `packages/server/src/knowledge/generator.ts` and `routes.ts` (CLAUDE.md "Type duplication").
 */
import { formatBytes } from './net-format.js';

export type StoreOp = 'generate' | 'update';

export interface StoreProgress {
  op: StoreOp;
  done: number;
  total: number;
}

export interface StoreResult {
  sessions: number;
  written: number;
  removed: number;
  unchanged: number;
}

/** Mirrors `StoreStatus`, with `dir` as the host names it (`~/…`). */
export interface StoreStatus {
  dir: string;
  exists: boolean;
  foreign: boolean;
  sessions: number;
  turns: number;
  files: number;
  bytes: number;
  generatedAt: number | null;
  updatedAt: number | null;
  behind: number;
  running: StoreProgress | null;
}

/** Mirrors `SilicaProbe` (`silica-client.ts`), with the URL tried and the start command. */
export interface SilicaState {
  url: string;
  reachable: boolean;
  /** New enough for scoped search. */
  within: boolean;
  /** Serves a store named `layman`, and can read it. */
  layman: boolean;
  error: string | null;
  start: string;
}

/** `GET /api/knowledge/status`. */
export interface KnowledgeStatus {
  store: StoreStatus;
  /** The Silica service: where requests go, what the probe found, and the command that starts it. */
  silica: SilicaState;
  model: { configured: boolean; name: string };
  /** Recorded sessions per harness (agent type). */
  harnesses: Record<string, number>;
  /** The deployment file Silica is started with, as the host names it. */
  deployment: string;
}

/** Harness names as Settings → Connection → Harnesses shows them, plus Open WebUI (an extension). */
const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  'mistral-vibe': 'Mistral Vibe',
  cline: 'Cline',
  pi: 'pi',
  'open-webui': 'Open WebUI',
};

export function harnessLabel(agentType: string): string {
  return HARNESS_LABELS[agentType] ?? agentType;
}

/** The harnesses with recorded sessions, in the order Settings lists harnesses, then any other by name. */
export function recordedHarnesses(counts: Record<string, number>): Array<{ id: string; label: string; sessions: number }> {
  const known = Object.keys(HARNESS_LABELS);
  const rank = (id: string) => (known.includes(id) ? known.indexOf(id) : known.length);
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([id, sessions]) => ({ id, label: harnessLabel(id), sessions }));
}

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "12 Dec 14:02": short, and the same in every locale the tests run in. */
export function shortTime(ms: number, zone?: string): string {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: zone })
    .formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')} ${get('month')} ${get('hour')}:${get('minute')}`;
}

/**
 * The store's one state line: "906 sessions · 5,902 turns · 88 MB · generated 12 Dec 14:02 ·
 * 3 sessions behind", or what to do when there is none.
 */
export function storeLine(s: StoreStatus, zone?: string): string {
  if (s.foreign) return 'This folder holds something else. Choose an empty folder, or one that holds a Layman store.';
  if (!s.exists) return 'No store yet.';
  const when = s.updatedAt !== null && s.generatedAt !== null && s.updatedAt > s.generatedAt
    ? `updated ${shortTime(s.updatedAt, zone)}`
    : s.generatedAt !== null ? `generated ${shortTime(s.generatedAt, zone)}` : '';
  return [
    count(s.sessions, 'session'),
    count(s.turns, 'turn'),
    formatBytes(s.bytes),
    when,
    s.behind > 0 ? `${count(s.behind, 'session')} behind` : 'in step with the records',
  ].filter(Boolean).join(' · ');
}

/** "412 of 1,259 sessions" while an operation runs. */
export function progressLine(p: StoreProgress): string {
  const verb = p.op === 'generate' ? 'Generating' : 'Updating';
  return p.total > 0 ? `${verb}: ${p.done.toLocaleString('en-US')} of ${count(p.total, 'session')}` : `${verb}…`;
}

/** What an operation did, in words. */
export function resultLine(op: StoreOp | undefined, r: StoreResult): string {
  if (op === 'generate') return `Generated: ${count(r.sessions, 'session')}, ${count(r.written, 'file')}.`;
  return `Updated: ${count(r.written, 'file')} written, ${r.removed.toLocaleString('en-US')} removed, ${r.unchanged.toLocaleString('en-US')} unchanged.`;
}

/** What a probe of the Silica service found, in words, and whether it is fit for questions. */
export function silicaLine(s: SilicaState): { ok: boolean; text: string } {
  if (!s.reachable) return { ok: false, text: s.error ?? `Silica is not reachable at ${s.url}.` };
  if (!s.within || !s.layman) return { ok: false, text: `Silica answers at ${s.url}, but: ${s.error ?? 'it cannot serve questions.'}` };
  return { ok: true, text: `Silica answers at ${s.url}, is new enough for scoped search, and serves Layman's store.` };
}
