import React, { useEffect, useRef, useState } from 'react';
import type { ClientMessage } from '../../../lib/ws-protocol.js';
import type { LaymanConfig, SilicaConfig } from '../../../lib/types.js';
import { SectionTitle, SectionIntro, ToggleRow, FieldRow, ActionRow, CustomRow, SubRows, Code } from './primitives.js';
import { PathRow } from './PathRow.js';
import { NotesList } from './NotesList.js';
import { ConfirmDialog, CopyButton } from '../../primitives/index.js';
import { useKnowledgeStatus, storeAction } from '../../../hooks/useKnowledgeStatus.js';
import { progressLine, recordedHarnesses, resultLine, silicaLine, storeLine } from '../../../lib/knowledge-format.js';
import { inSessionSetup, PI_SETTINGS_FILE } from '../../../lib/knowledge-setup.js';
import { useSessionStore } from '../../../stores/sessionStore.js';
import { sp, rad } from '../../../lib/density.js';

const DOC = 'https://github.com/castellotti/layman/blob/main/docs/extensions/silica.md';
const DEFAULTS: SilicaConfig = {
  enabled: false, url: 'http://127.0.0.1:8787/mcp', token: '', storeDir: '', harnesses: {},
  includeRemoteHosts: false, facts: 8, maxAnswerTokens: 1200, expandQueries: true, noteDays: 365, thoroughSessions: 40,
};

const help: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5 };
const subhead: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', margin: sp('14px 0 2px') };

/** A whole number within bounds, or null: an out-of-range value is never sent (the server would refuse the update). */
function intIn(v: string, min: number, max: number): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** A number field that keeps what is typed and saves it only while it is within bounds. */
function IntRow({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (n: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const bounds = `${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`;
  return (
    <FieldRow
      label={label}
      type="number"
      value={draft}
      action={intIn(draft, min, max) === null ? <span style={{ ...help, color: 'var(--error)' }}>{bounds}; not saved</span> : undefined}
      onChange={(v) => {
        setDraft(v);
        const n = intIn(v, min, max);
        if (n !== null) onSave(n);
      }}
    />
  );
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
  const { status, running, last, error, refresh, test, testing } = useKnowledgeStatus(silica.enabled);
  // The status says whether a saved URL or token beats the container's: read it again once the server
  // has the new value (session:config), or the note outlives the value it was about.
  const seenService = useRef<string | null>(null);
  useEffect(() => {
    const key = `${silica.url}\n${silica.token}`;
    if (seenService.current !== null && seenService.current !== key) refresh();
    seenService.current = key;
  }, [silica.url, silica.token, refresh]);
  const openSettings = useSessionStore((s) => s.openSettings);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // "Press Update to apply" after a change to what goes in, until an operation ends.
  const [scopeChanged, setScopeChanged] = useState(false);
  useEffect(() => { if (last) setScopeChanged(false); }, [last]);

  const act = async (action: 'generate' | 'update' | 'remove') => {
    setRefusal(await storeAction(action));
    if (action === 'remove') refresh();
  };
  const store = status?.store;
  const busy = running !== null;
  const harnesses = recordedHarnesses(status?.harnesses ?? {});
  const service = status ? silicaLine(status.silica) : null;
  const start = status?.silica.start ?? 'silica mcp --http --max-output 2000000 --config <data dir>/silica/silica.config.yaml';
  const container = status?.silica.container ?? null;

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
          <ActionRow label={testing ? 'Testing…' : 'Test'} hint="Asks the service now whether it answers, is new enough, and serves Layman's store." disabled={testing} onClick={() => void test()} />
          <CustomRow>
            <div style={{ display: 'flex', flexDirection: 'column', gap: sp(4) }} aria-live="polite">
              {service && <span style={{ fontSize: 11.5, color: service.ok ? 'var(--text-body)' : 'var(--warn)' }}>{service.text}</span>}
              <span style={help}>
                {service && !status?.silica.reachable ? 'Start it with:' : 'Started with:'}{' '}
                <Code>{start}</Code> <CopyButton text={start} title="Copy the command" />
              </span>
              {container ? (
                <>
                  <span style={help}>
                    Silica runs in its own container beside Layman (<Code>docker-compose.silica.yml</Code>), with a token both
                    containers share. The command restarts both.
                  </span>
                  {(container.urlOverridden || container.tokenOverridden) && (
                    <span style={{ ...help, color: 'var(--warn)' }}>
                      {container.urlOverridden ? `The URL above is used instead of the container's (${container.url})` : 'The token above is used instead of the container\'s'}
                      {container.urlOverridden && container.tokenOverridden ? ', and so is the token' : ''}. Clear{' '}
                      {container.urlOverridden && container.tokenOverridden ? 'them' : 'it'} to use the container&rsquo;s Silica.
                    </span>
                  )}
                </>
              ) : (
                <span style={help}>
                  The file is the one Layman writes beside the store when it generates or updates it. <Code>--max-output</Code> lets an
                  answer hold long turns whole. Bound to anything but loopback, Silica asks for a token of 16 characters or more.
                </span>
              )}
            </div>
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
          <IntRow label="Facts per search" value={silica.facts} min={1} max={20} onSave={(n) => update({ facts: n })} />
          <IntRow label="Answer length" value={silica.maxAnswerTokens} min={100} max={8000} onSave={(n) => update({ maxAnswerTokens: n })} />
          <CustomRow><span style={help}>Facts asked of Silica per search (1 to 20, Silica&rsquo;s own ceiling), and the most tokens an answer may use (100 to 8,000).</span></CustomRow>
          <ToggleRow
            label="Search with the model's help"
            desc="Let the model turn a question into up to three searches first. Off: the question is the one search."
            checked={silica.expandQueries}
            onChange={() => update({ expandQueries: !silica.expandQueries })}
          />
          <IntRow label="Thorough: sessions at most" value={silica.thoroughSessions} min={5} max={100} onSave={(n) => update({ thoroughSessions: n })} />
          <CustomRow><span style={help}>A Thorough question (the switch in the tab&rsquo;s scope bar) reads each session in its scope in turn and answers in parts, then combines them. It is refused for a scope of more sessions than this (5 to 100): narrow it with In folder or the time range.</span></CustomRow>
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

          <div style={subhead}>Notes</div>
          <NotesList />
          <IntRow label="Notes last (days)" value={silica.noteDays} min={1} max={366} onSave={(n) => update({ noteDays: n })} />
          <CustomRow><span style={help}>How long a note is taken as your word after it is saved or renewed (1 to 366 days). Past it, a note is shown as expired until you renew it.</span></CustomRow>

          {status && (
            <>
              <div style={subhead}>Inside your sessions</div>
              {status.store.exists && !status.store.foreign
                ? <InSession paths={status.inSession} />
                : <CustomRow><span style={help}>Generate the store first: Silica inside a session reads it, and the file its set-up names is written with it.</span></CustomRow>}
            </>
          )}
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

/** Text to copy, kept as written (several lines), with Copy. */
function CopyBlock({ label, text }: { label: string; text: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: sp(8) }}>
      <pre aria-label={label} style={{
        flex: 1, minWidth: 0, margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: 10.5, lineHeight: 1.5,
        padding: sp('6px 8px'), borderRadius: rad(5), background: 'var(--bg-code)', color: 'var(--code)',
      }}>
        {text}
      </pre>
      <CopyButton text={text} title={`Copy: ${label}`} />
    </div>
  );
}

/**
 * Silica inside a monitored Claude Code or Pi session, searching this same store: Silica's own
 * set-up with Layman's paths filled in, to copy. Layman installs nothing for it.
 */
function InSession({ paths }: { paths: { store: string; deployment: string } }) {
  const setup = inSessionSetup(paths);
  return (
    <CustomRow>
      <div style={{ display: 'flex', flexDirection: 'column', gap: sp(8) }}>
        <span style={{ fontSize: 11.5, color: 'var(--text-body)' }}>
          The same store can be searched from inside Claude Code and Pi by Silica&rsquo;s own plugin and extension. The calls the
          agent makes to Silica&rsquo;s tools appear in the Knowledge tab&rsquo;s Activity under the session&rsquo;s name; Silica&rsquo;s
          own lookup before each prompt does not. Layman installs nothing for this.
        </span>
        <span style={help}>Store folder: <Code>{paths.store}</Code> <CopyButton text={paths.store} title="Copy the store folder" /></span>
        <span style={help}>
          Claude Code: build and install Silica&rsquo;s plugin, with <Code>store_path</Code> set to the store. Its results are cut at
          32,000 characters (the plugin has no setting for it), so a lookup that meets a very long answer may return fewer facts.
        </span>
        <CopyBlock label="Claude Code set-up" text={setup.claudeCode} />
        <span style={help}>Pi: build Silica&rsquo;s extension and run Pi with it, and put this in <Code>{PI_SETTINGS_FILE}</Code>.</span>
        <CopyBlock label="Pi set-up" text={setup.piRun} />
        <CopyBlock label={PI_SETTINGS_FILE} text={setup.piSettings} />
        <span style={help}>
          Read it from a session, never write it: the store&rsquo;s write mode is <Code>recipe</Code>, so a session&rsquo;s Silica only
          describes a change and never makes one; Layman keeps the store.
        </span>
        <span style={help}>
          A sandboxed session cannot see this folder until glove mounts it: see{' '}
          <a href={`${DOC}#inside-your-sessions`} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>docs/extensions/silica.md</a>.
        </span>
      </div>
    </CustomRow>
  );
}
