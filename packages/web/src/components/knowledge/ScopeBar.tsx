/**
 * The Knowledge tab's scope, in one row that wraps when narrow: Sessions, Time, Also search; and on
 * the right what the scope holds, whether the store is in step with the records, and Silica's state.
 */
import React, { useCallback, useState } from 'react';
import type { KnowledgeScope, KnowledgeScopeInfo } from '../../lib/knowledge-types.js';
import type { KnowledgeStatus } from '../../lib/knowledge-format.js';
import type { RecordedSession } from '../../lib/types.js';
import { rangeWords, sessionsWords } from '../../lib/knowledge-scope.js';
import { count, silicaLine } from '../../lib/knowledge-format.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { useStored } from '../../hooks/useStored.js';
import { useNetSegments } from '../../hooks/useNetSegments.js';
import { RangePicker } from '../network/RangePicker.js';
import { FilterChip } from '../primitives/index.js';
import { SessionChooser } from './SessionChooser.js';
import { buttonStyle } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** The network strip's burst gap, shared: the same runs are cut the same way on every tab. */
const GAP_KEY = 'layman.net.burstGap';

const scopeButton: React.CSSProperties = {
  ...buttonStyle('plain'), height: 24, fontSize: 11.5, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis',
};
const label: React.CSSProperties = { fontSize: 10.5, color: 'var(--text-faint)', textTransform: 'uppercase', letterSpacing: '0.06em' };

export function ScopeBar({ scope, name, recorded, gloveToken, info, stale, infoError, status, onProbe, probing }: {
  scope: KnowledgeScope;
  /** A session's display name by id. */
  name: (id: string) => string;
  recorded: RecordedSession[] | null;
  /** The glove session when the scope is one gloved session: its runs are offered as ranges. */
  gloveToken: string | null;
  info: KnowledgeScopeInfo | null;
  /** `info` is the previous scope's, until this one's counts arrive. */
  stale: boolean;
  infoError: string | null;
  status: KnowledgeStatus | null;
  onProbe: () => void;
  probing: boolean;
}) {
  const [sessionsAt, setSessionsAt] = useState<DOMRect | null>(null);
  const [timeAt, setTimeAt] = useState<DOMRect | null>(null);
  const range = useSessionStore((s) => s.knowledgeRange);
  const [gapHours, setGapHours] = useStored(GAP_KEY, 6, (raw) => (Number(raw) >= 1 && Number(raw) <= 24 ? Number(raw) : null));
  // A gloved session's runs, asked for only while the picker is open.
  const { segments, error: segmentsError } = useNetSegments(timeAt && gloveToken ? gloveToken : null, gapHours);
  const closeSessions = useCallback(() => setSessionsAt(null), []);
  const closeTime = useCallback(() => setTimeAt(null), []);
  const store = useSessionStore.getState();

  const silica = status ? silicaLine(status.silica) : null;
  const behind = info?.behind ?? 0;
  return (
    // Not printed: the answer states the scope it was asked about, in words.
    <div data-print-hide="" style={{
      display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: sp('6px 14px'), padding: sp('7px 16px'), flexShrink: 0,
      borderBottom: 'var(--stroke) solid var(--border)', background: 'var(--bg)', fontFamily: 'var(--font-ui)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
        <span style={label}>Sessions</span>
        <button type="button" data-popover-button="" aria-haspopup="dialog" aria-expanded={sessionsAt !== null}
          onClick={(e) => setSessionsAt(sessionsAt ? null : e.currentTarget.getBoundingClientRect())} style={scopeButton}
          title="Choose the sessions to ask about">
          {sessionsWords(scope.sessions, name)} ▾
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
        <span style={label}>Time</span>
        <button type="button" data-range-button="" aria-haspopup="dialog" aria-expanded={timeAt !== null}
          onClick={(e) => setTimeAt(timeAt ? null : e.currentTarget.getBoundingClientRect())} style={scopeButton}
          title={gloveToken ? 'Choose a run, a day or a span' : 'Choose a day or a span'}>
          {range ? rangeWords(range) : 'All time'} ▾
        </button>
        {range && <button type="button" aria-label="All time" title="Back to all time" onClick={() => store.setKnowledgeRange(null)} style={{ ...buttonStyle('ghost'), height: 22, padding: sp('0 6px') }}>✕</button>}
      </div>
      <div role="group" aria-label="Also search" style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
        <span style={label}>Also search</span>
        <span title="Also search what the agent wrote between tool calls">
          <FilterChip label="Messages" active={scope.interim} onClick={() => store.setKnowledgeSwitch('interim', !scope.interim)} />
        </span>
        <span title="Also search the names of the tools each turn used">
          <FilterChip label="Tool names" active={scope.tools} onClick={() => store.setKnowledgeSwitch('tools', !scope.tools)} />
        </span>
      </div>
      <span title="Reads each session in the scope in turn, then answers in parts. Slower, and uses more tokens.">
        <FilterChip label="Thorough" active={scope.thorough === true} onClick={() => store.setKnowledgeSwitch('thorough', !scope.thorough)} />
      </span>

      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: sp(10), fontSize: 11.5, color: 'var(--text-muted)' }}>
        <span aria-live="polite" style={{ fontFamily: 'var(--font-mono)' }}>
          {infoError ? '' : info && !stale ? `${count(info.turns, 'turn')} in ${count(info.sessions, 'session')}` : '…'}
        </span>
        {info && (info.outdated || behind > 0 ? (
          <button type="button" onClick={() => store.openSettings('silica')} style={{ ...buttonStyle('plain'), height: 22, fontSize: 11 }}
            title={info.outdated
              ? 'The store was written by an earlier Layman. Questions still work; Update in Settings → Extensions → Silica rewrites it once.'
              : 'A question brings the sessions it asks about up to date first (their new turns are added). Update in Settings → Extensions → Silica brings the whole store up to date.'}>
            {info.outdated ? 'store needs Update' : `${count(behind, 'session')} behind`}
          </button>
        ) : <span>store in step</span>)}
        {silica && (
          <span title={silica.text} style={{ display: 'inline-flex', alignItems: 'center', gap: sp(5) }}>
            <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: silica.ok ? 'var(--ok)' : 'var(--warn)' }} />
            {silica.ok ? 'Silica ready' : 'Silica not reachable'}
          </span>
        )}
        <button type="button" onClick={onProbe} disabled={probing} aria-label="Ask Silica again" title="Ask the Silica service again"
          style={{ ...buttonStyle('ghost'), height: 22, width: 24, padding: 0, borderRadius: rad(5), opacity: probing ? 0.5 : 1 }}>⟳</button>
      </div>

      {sessionsAt && <SessionChooser anchor={sessionsAt} sessions={recorded} chosen={scope.sessions} onClose={closeSessions} />}
      {timeAt && (
        <RangePicker anchor={timeAt} range={range} segments={segments} segmentsError={segmentsError} gapHours={gapHours} setGapHours={setGapHours}
          onPick={(r) => store.setKnowledgeRange(r)} onClose={closeTime} calendarOnly={!gloveToken} allLabel="All time" />
      )}
    </div>
  );
}
