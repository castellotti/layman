/**
 * Checks: the five steps of a question as they run, then the Sources, one row per fact with its
 * state in words. Cited facts first in number order, then the rest under "Not cited".
 */
import React, { useEffect, useRef } from 'react';
import type { KnowledgeFact, KnowledgeQuery } from '../../lib/knowledge-types.js';
import { dayOf, factLabel, harnessLabel, sessionField, KNOWLEDGE_LEGEND, orderedFacts, seconds, shortTime, stateSentence, stepRows, verdictState, type StepState } from '../../lib/knowledge-format.js';
import { factRoute } from '../../lib/knowledge-cite.js';
import { buildPath } from '../../lib/layman-url.js';
import { usePrinting } from '../../hooks/usePrinting.js';
import { PlainBlock } from '../shared/PlainBlock.js';
import { asButton } from '../primitives/index.js';
import { followHere, StateChip } from './kui.js';
import { tokenColor } from '../../lib/tokens.js';
import { rad, sp } from '../../lib/density.js';

const STEP_GLYPH: Record<StepState, { glyph: string; color: string; word: string }> = {
  pending: { glyph: '○', color: 'var(--text-faint)', word: 'to come' },
  running: { glyph: '◌', color: 'var(--info)', word: 'running' },
  done: { glyph: '✓', color: 'var(--ok)', word: 'done' },
  failed: { glyph: '✕', color: 'var(--warn)', word: 'failed' },
  skipped: { glyph: '–', color: 'var(--text-faint)', word: 'skipped' },
};

const heading: React.CSSProperties = {
  fontSize: 10.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)', margin: 0,
};

/**
 * A fact's turn (an interim or tools fact opens the same turn; a session fact the session), as a
 * link: a plain click opens it here the way its address would, a modified one where the browser puts it.
 */
function OpenFact({ fact }: { fact: KnowledgeFact }) {
  const route = factRoute(fact);
  if (!route) return null;
  return (
    <a href={buildPath(route)} data-print-hide=""
      onClick={(e) => followHere(e, buildPath(route))}
      style={{
        alignSelf: 'flex-start', padding: sp('3px 9px'), borderRadius: rad(5), fontSize: 11, textDecoration: 'none',
        color: 'var(--text)', background: 'var(--bg-pill)', border: 'var(--stroke) solid var(--border-strong)',
      }}>
      {route.kind === 'turn' ? 'Open turn' : route.kind === 'knowledge' ? 'Open the conversation' : 'Open session'}
    </a>
  );
}

function SourceRow({ fact, open, lit, dim, onToggle }: { fact: KnowledgeFact; open: boolean; lit: boolean; dim: boolean; onToggle: () => void }) {
  const state = verdictState(fact);
  const label = factLabel(fact);
  const sid = fact.sessionId ?? '';
  const when = fact.at !== null ? shortTime(fact.at) : '';
  // A note's second line: whose word it is and until when, in place of a session.
  const where = fact.kind === 'note'
    ? ['Your note', fact.note ? `until ${dayOf(fact.note.expiresAt)}` : 'deleted since'].join(' · ')
    : [harnessLabel(fact.harness), fact.sessionName, when].filter(Boolean).join(' · ');
  const checked = fact.verdict.checkedAt ? shortTime(Date.parse(fact.verdict.checkedAt)) : '';
  return (
    <li id={`knowledge-source-${fact.n}`} style={{
      listStyle: 'none', borderRadius: rad(6), opacity: dim ? 0.78 : 1,
      background: lit ? tokenColor('accent', '12%') : open ? 'var(--bg-raised)' : 'transparent',
      border: `var(--stroke) solid ${lit ? tokenColor('accent', '45%') : 'transparent'}`,
    }}>
      {/* A role=button div, not a <button>: print hides buttons, and the number, state and title are content. */}
      <div {...asButton(`${fact.n}: ${KNOWLEDGE_LEGEND[state].word}, ${label}`, onToggle)} aria-expanded={open} style={{
        display: 'flex', flexDirection: 'column', gap: sp(3), width: '100%', textAlign: 'left', padding: sp('6px 8px'),
        cursor: 'pointer', color: 'var(--text)', fontFamily: 'var(--font-ui)',
      }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: sp(8), minWidth: 0, width: '100%' }}>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', minWidth: sp(14), textAlign: 'right' }}>{fact.n}</span>
          <StateChip state={state} />
          <span style={{ flex: 1, minWidth: 0, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        </span>
        <span style={{ paddingLeft: sp(22), fontSize: 10.5, color: 'var(--text-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {where}
        </span>
      </div>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: sp(6), padding: sp('0 10px 10px 30px'), fontSize: 11.5, color: 'var(--text-body)' }}>
          {state === 'updated' && (
            <div style={{ color: 'var(--info)' }}>The store said something else; Silica answered from Layman’s record and the file was corrected.</div>
          )}
          {/* A session fact's value is already in its label ("Turns: 39") when the field is known. */}
          {!sessionField(fact) && <PlainBlock text={fact.value.trim()} tone="prose" maxLines={12} />}
          {/* A note's sentence already says whose word it is and until when; Silica's own ("A person attested…") would repeat it. */}
          <div>{stateSentence(fact)}{fact.verdict.detail && fact.kind !== 'note' ? ` ${fact.verdict.detail}` : ''}</div>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-faint)', overflowWrap: 'anywhere' }}>
            {[sid ? `snapshots/${sid}.json` : fact.kind === 'note' ? `${fact.key.split('#')[0]}.md` : '', fact.verdict.sourceRev ? `rev ${fact.verdict.sourceRev.slice(0, 12)}` : '', checked ? `checked ${checked}` : '', fact.verdict.cached ? 'from Silica’s cache' : '']
              .filter(Boolean).join(' · ')}
          </div>
          <OpenFact fact={fact} />
        </div>
      )}
    </li>
  );
}

export function ChecksPane({ query, open, onToggle, lit, scrollTo }: {
  query: KnowledgeQuery;
  /** The source rows open (a citation opens its row). */
  open: ReadonlySet<number>;
  onToggle: (n: number) => void;
  /** The source a citation is pointing at. */
  lit: number | null;
  /** Bumped with a number to bring that source into view. */
  scrollTo: { n: number; at: number } | null;
}) {
  const printing = usePrinting();
  const rows = stepRows(query);
  const total = query.steps.reduce((ms, s) => ms + (s.ms ?? 0), 0);
  const { cited, rest } = orderedFacts(query.facts);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!scrollTo) return;
    list.current?.querySelector(`#knowledge-source-${scrollTo.n}`)?.scrollIntoView({ block: 'nearest' });
  }, [scrollTo]);
  // Facts the answer did not cite are dimmer, but only beside some it did: with no answer, every fact is the result.
  const row = (f: KnowledgeFact) => (
    <SourceRow key={f.n} fact={f} open={printing || open.has(f.n)} lit={lit === f.n} dim={!f.cited && cited.length > 0} onToggle={() => onToggle(f.n)} />
  );
  return (
    <section aria-label="Checks" ref={list} style={{ display: 'flex', flexDirection: 'column', gap: sp(10), minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'baseline' }}>
        <h3 style={heading}>Checks</h3>
        {total > 0 && <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>{seconds(total)}</span>}
      </div>
      <ol style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: sp(4) }}>
        {rows.map((r) => {
          const g = STEP_GLYPH[r.state];
          return (
            <li key={r.kind} style={{ listStyle: 'none', display: 'grid', gridTemplateColumns: `auto ${sp(64)} 1fr auto`, columnGap: sp(8), alignItems: 'baseline', fontSize: 12 }}>
              <span aria-hidden className={r.state === 'running' ? 'animate-spin' : undefined}
                style={{ display: 'inline-block', width: sp(12), textAlign: 'center', color: g.color, animationDuration: '1.2s' }}>{g.glyph}</span>
              <span style={{ color: r.state === 'skipped' || r.state === 'pending' ? 'var(--text-faint)' : 'var(--text)', fontWeight: 500 }}>
                {r.label}<span className="sr-only"> ({g.word})</span>
              </span>
              <span style={{ minWidth: 0, color: r.state === 'failed' ? 'var(--warn)' : 'var(--text-muted)', overflowWrap: 'anywhere' }}>{r.detail}</span>
              <span style={{ fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>{r.ms !== null ? seconds(r.ms) : ''}</span>
            </li>
          );
        })}
      </ol>
      {query.facts.length > 0 && (
        <>
          <h3 style={{ ...heading, marginTop: sp(6) }}>Sources</h3>
          <ul aria-label="Sources" style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: sp(2) }}>
            {cited.map(row)}
          </ul>
          {rest.length > 0 && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), fontSize: 10.5, color: 'var(--text-faint)' }}>
                <span style={{ flex: 1, borderTop: 'var(--stroke) solid var(--border)' }} />
                {cited.length > 0 ? 'Not cited' : 'Checked records'}
                <span style={{ flex: 1, borderTop: 'var(--stroke) solid var(--border)' }} />
              </div>
              <ul aria-label={cited.length > 0 ? 'Not cited' : 'Checked records'} style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: sp(2) }}>
                {rest.map(row)}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
