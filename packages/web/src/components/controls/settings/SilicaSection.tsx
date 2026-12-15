import React, { useEffect, useState } from 'react';
import type { ClientMessage } from '../../../lib/ws-protocol.js';
import type { LaymanConfig, SilicaConfig } from '../../../lib/types.js';
import { SectionTitle, SectionIntro, ToggleRow, FieldRow, ActionRow, CustomRow, SubRows, Code } from './primitives.js';
import { PathRow } from './PathRow.js';
import { ConfirmDialog } from '../../primitives/index.js';
import { useKnowledgeStatus, storeAction } from '../../../hooks/useKnowledgeStatus.js';
import { progressLine, recordedHarnesses, resultLine, storeLine } from '../../../lib/knowledge-format.js';
import { useSessionStore } from '../../../stores/sessionStore.js';
import { sp, rad } from '../../../lib/density.js';

const DOC = 'https://github.com/castellotti/layman/blob/main/docs/extensions/silica.md';
const DEFAULTS: SilicaConfig = {
  enabled: false, url: 'http://127.0.0.1:8787/mcp', token: '', storeDir: '', harnesses: {},
  includeRemoteHosts: false, facts: 8, maxAnswerTokens: 1200, expandQueries: true,
};

const help: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5 };
const subhead: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', margin: sp('14px 0 2px') };

/** A whole number within bounds, or null: an out-of-range value is never sent (the server would refuse the update). */
function intIn(v: string, min: number, max: number): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * Silica: the knowledge store made from Layman's records, and (in a later round) the Knowledge tab
 * that asks it. Mirrors SilicaConfigSchema (CLAUDE.md "Type duplication"). This section only sends
 * config updates and calls `/api/knowledge/`; its state comes from `useKnowledgeStatus`.
 */
export function SilicaSection({ config, onSend }: { config: LaymanConfig; onSend: (msg: ClientMessage) => void }) {
  // An older server sends no `silica` block.
  const silica = { ...DEFAULTS, ...config.silica };
  // The server deep-merges silica and silica.harnesses, so only the changed field is sent.
  const update = (changes: Partial<SilicaConfig>) => onSend({ type: 'config:update', config: { silica: changes } as Partial<LaymanConfig> });
  const { status, running, last, error, refresh } = useKnowledgeStatus(silica.enabled);
  const openSettings = useSessionStore((s) => s.openSettings);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // "Press Update to apply" after a change to what goes in, until an operation ends.
  const [scopeChanged, setScopeChanged] = useState(false);
  const [facts, setFacts] = useState(String(silica.facts));
  const [answer, setAnswer] = useState(String(silica.maxAnswerTokens));
  useEffect(() => setFacts(String(silica.facts)), [silica.facts]);
  useEffect(() => setAnswer(String(silica.maxAnswerTokens)), [silica.maxAnswerTokens]);
  useEffect(() => { if (last) setScopeChanged(false); }, [last]);

  const act = async (action: 'generate' | 'update' | 'remove') => {
    setRefusal(await storeAction(action));
    if (action === 'remove') refresh();
  };
  const store = status?.store;
  const busy = running !== null;
  const harnesses = recordedHarnesses(status?.harnesses ?? {});

  return (
    <>
      <SectionTitle>Silica</SectionTitle>
      <SectionIntro>
        A knowledge store made from Layman&rsquo;s records, in the Open Knowledge Format, that{' '}
        <a href="https://github.com/castellotti/silica" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>Silica</a>{' '}
        checks fact by fact against what Layman recorded. Layman&rsquo;s database stays the source of truth: the store can be
        removed and generated again at any time. <a href={DOC} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>How it works</a>
      </SectionIntro>

      <ToggleRow
        label="Silica"
        desc="Keep a knowledge store of your sessions' prompts and answers, checked by a Silica service. Nothing leaves this machine except calls to the Silica service and the model you set."
        checked={silica.enabled}
        onChange={() => update({ enabled: !silica.enabled })}
      />

      {silica.enabled && (
        <>
          <div style={subhead}>Silica service</div>
          <FieldRow label="URL" value={silica.url} placeholder={DEFAULTS.url} onChange={(v) => update({ url: v })} />
          <FieldRow label="Token" type="password" value={silica.token} placeholder="None (a loopback service needs none)" onChange={(v) => update({ token: v })} />
          <CustomRow>
            <span style={help}>
              Start it with <Code>silica mcp --http --config {status?.deployment ?? '<data dir>/silica/silica.config.yaml'}</Code>,
              the file Layman writes beside the store when it generates or updates it. Bound to anything but loopback, Silica asks for a token of 16 characters or more.
            </span>
          </CustomRow>

          <div style={subhead}>Store</div>
          {/* Saved on blur or Enter, never per keystroke (PathRow): a half-typed folder would be generated into. */}
          <PathRow
            label="Store folder"
            value={silica.storeDir}
            // Empty means the default, which the server resolves (the data folder can be moved).
            placeholder={silica.storeDir ? '' : (status?.store.dir ?? '')}
            mode="dir"
            onCommit={(v) => update({ storeDir: v })}
          >
            <span style={help}>
              Leave empty for Layman&rsquo;s data folder, the only place both a Layman in Docker and a Silica on the host can see.
              Generate takes an empty folder or a Layman store, nothing else.
            </span>
          </PathRow>
          <CustomRow>
            <div style={{ display: 'flex', flexDirection: 'column', gap: sp(6) }} aria-live="polite">
              <span style={{ fontSize: 11.5, color: store?.foreign ? 'var(--warn)' : 'var(--text-body)' }}>
                {error ? `Could not read the store's state: ${error}` : store ? storeLine(store) : 'Reading the store…'}
              </span>
              {running && (
                <>
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={running.total}
                    aria-valuenow={running.done}
                    style={{ height: 3, borderRadius: rad(2), background: 'var(--bg-raised)', overflow: 'hidden' }}
                  >
                    <div style={{ height: '100%', width: `${running.total ? (100 * running.done) / running.total : 0}%`, background: 'var(--accent)' }} />
                  </div>
                  <span style={help}>{progressLine(running)}</span>
                </>
              )}
              {!running && last?.result && <span style={help}>{resultLine(last.op, last.result)}</span>}
              {!running && last?.error && <span style={{ ...help, color: 'var(--error)' }}>{last.error}</span>}
              {refusal && <span style={{ ...help, color: 'var(--error)' }}>{refusal}</span>}
            </div>
          </CustomRow>
          {store && !store.exists && (
            <ActionRow
              label="Generate"
              hint="Writes the store from every recorded session that goes in."
              disabled={busy || store.foreign}
              onClick={() => void act('generate')}
            />
          )}
          {store?.exists && (
            <>
              <ActionRow
                label="Update"
                hint="Makes the store match the records, writing only what changed."
                disabled={busy}
                onClick={() => void act('update')}
              />
              <ActionRow label="Remove" variant="danger" disabled={busy} onClick={() => setConfirmRemove(true)} />
            </>
          )}

          <div style={subhead}>What goes in</div>
          {harnesses.length > 0 ? (
            <SubRows
              items={harnesses.map((h) => ({
                id: h.id,
                label: `${h.label} (${h.sessions.toLocaleString('en-US')})`,
                checked: silica.harnesses[h.id] !== false,
                onChange: () => {
                  update({ harnesses: { [h.id]: silica.harnesses[h.id] === false } });
                  setScopeChanged(true);
                },
              }))}
            />
          ) : (
            <CustomRow><span style={help}>No recorded sessions yet.</span></CustomRow>
          )}
          <ToggleRow
            label="Sessions from other hosts"
            desc="Sessions synced from another Layman (Multi-host sync). Off: only what this host recorded."
            checked={silica.includeRemoteHosts}
            onChange={() => {
              update({ includeRemoteHosts: !silica.includeRemoteHosts });
              setScopeChanged(true);
            }}
          />
          {scopeChanged && store?.exists && <CustomRow><span style={{ ...help, color: 'var(--warn)' }}>Press Update to apply.</span></CustomRow>}

          <div style={subhead}>Answers</div>
          <FieldRow
            label="Facts per search"
            type="number"
            value={facts}
            action={intIn(facts, 1, 20) === null ? <span style={{ ...help, color: 'var(--error)' }}>1 to 20; not saved</span> : undefined}
            onChange={(v) => {
              setFacts(v);
              const n = intIn(v, 1, 20);
              if (n !== null) update({ facts: n });
            }}
          />
          <FieldRow
            label="Answer length"
            type="number"
            value={answer}
            action={intIn(answer, 100, 8000) === null ? <span style={{ ...help, color: 'var(--error)' }}>100 to 8,000; not saved</span> : undefined}
            onChange={(v) => {
              setAnswer(v);
              const n = intIn(v, 100, 8000);
              if (n !== null) update({ maxAnswerTokens: n });
            }}
          />
          <CustomRow><span style={help}>Facts asked of Silica per search (1 to 20, Silica&rsquo;s own ceiling), and the most tokens an answer may use (100 to 8,000).</span></CustomRow>
          <ToggleRow
            label="Search with the model's help"
            desc="Let the model turn a question into up to three searches first. Off: the question is the one search."
            checked={silica.expandQueries}
            onChange={() => update({ expandQueries: !silica.expandQueries })}
          />
          <CustomRow>
            <div style={{ display: 'flex', alignItems: 'center', gap: sp(12) }}>
              <span style={{ fontSize: 11.5, color: status?.model.configured === false ? 'var(--warn)' : 'var(--text-body)' }}>
                {!status ? '' : status.model.configured ? `Answers are written by ${status.model.name}.` : 'No model is set: questions get the checked records, without a written answer.'}
              </span>
              <button
                type="button"
                onClick={() => openSettings('model')}
                style={{
                  padding: sp('3px 10px'), fontSize: 11, color: 'var(--text-body)', background: 'transparent',
                  border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(5), cursor: 'pointer', whiteSpace: 'nowrap',
                }}
              >
                Models
              </button>
            </div>
          </CustomRow>
        </>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title="Remove the knowledge store?"
          body="Deletes the store folder. Layman's records are untouched, so it can be generated again exactly as it was, and kept questions stay."
          confirmLabel="Remove"
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false);
            void act('remove');
          }}
        />
      )}
    </>
  );
}
