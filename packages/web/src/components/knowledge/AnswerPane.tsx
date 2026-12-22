/**
 * The answer: the question, the answer as markdown with each `[n]` a button to its source, and one
 * line of model, tokens and time; or, while it runs, fails or has no model, what that means.
 */
import React, { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { KnowledgeQuery } from '../../lib/knowledge-types.js';
import type { KnowledgeStatus } from '../../lib/knowledge-format.js';
import { answerLine } from '../../lib/knowledge-format.js';
import { answerCopyText, citeOf, linkCitations } from '../../lib/knowledge-cite.js';
import { scopeWords } from '../../lib/knowledge-scope.js';
import { askQuestion } from '../../hooks/useKnowledge.js';
import { MARKDOWN_PROSE, REMARK_PLUGINS } from '../../lib/markdown.js';
import { instanceUrlOf, useSessionStore } from '../../stores/sessionStore.js';
import { asButton, CopyButton, CopyLinkButton } from '../primitives/index.js';
import { SpeakButton } from '../tts/SpeakButton.js';
import { CommandLine, linkButton } from './kui.js';
import { rad, sp } from '../../lib/density.js';

function Quiet({ children }: { children: React.ReactNode }) {
  return <p style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.6, margin: sp('8px 0') }}>{children}</p>;
}

/**
 * A cited number in the answer: hovering or focusing it lights its source, activating it opens it.
 * A `role=button` span, not a `<button>`: print hides buttons, and the number is content.
 */
function Cite({ n, onHover, onOpen }: { n: number; onHover: (n: number | null) => void; onOpen: (n: number) => void }) {
  return (
    <span {...asButton(`Source ${n}`, () => onOpen(n))}
      onMouseEnter={() => onHover(n)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(n)} onBlur={() => onHover(null)}
      style={{
        display: 'inline', padding: sp('0 1px'), margin: 0, borderRadius: rad(2), cursor: 'pointer', fontSize: 'inherit', fontFamily: 'var(--font-mono)',
        color: 'var(--accent)', background: 'transparent', border: 'none', lineHeight: 'inherit', verticalAlign: 'baseline',
        textDecoration: 'underline', textDecorationColor: 'var(--border-strong)', textUnderlineOffset: '0.2em',
      }}>
      {n}
    </span>
  );
}

export function AnswerPane({ query, status, name, blocked, onHoverFact, onOpenFact }: {
  query: KnowledgeQuery;
  status: KnowledgeStatus | null;
  name: (id: string) => string;
  /** Why no question can be asked now (no store, Silica unreachable…), as the question field says; null when one can. */
  blocked: string | null;
  onHoverFact: (n: number | null) => void;
  onOpenFact: (n: number) => void;
}) {
  const numbers = useMemo(() => new Set(query.facts.map((f) => f.n)), [query.facts]);
  const markdown = useMemo(() => (query.answer ? linkCitations(query.answer, (n) => numbers.has(n)) : ''), [query.answer, numbers]);
  const components = useMemo(() => ({
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const n = citeOf(href);
      if (n !== null) return <Cite n={n} onHover={onHoverFact} onOpen={onOpenFact} />;
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
  }), [onHoverFact, onOpenFact]);

  const running = query.status === 'running';
  const failed = query.status === 'failed';
  const noModel = !running && !failed && query.answer === null && query.facts.length > 0;
  const nothing = !running && !failed && query.facts.length === 0;
  const unreachable = failed && status !== null && !status.silica.reachable;
  const openModels = () => useSessionStore.getState().openSettings('model');
  // The same question over every session, as a new kept question with the same range and switches.
  const [again, setAgain] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const askAll = async () => {
    setAgain({ busy: true, error: null });
    try {
      const id = await askQuestion(query.question, { ...query.scope, sessions: null });
      setAgain({ busy: false, error: null });
      useSessionStore.getState().showKnowledgeQuery(id);
    } catch (e) {
      setAgain({ busy: false, error: (e as Error).message });
    }
  };

  return (
    <section aria-label="Answer" style={{ display: 'flex', flexDirection: 'column', gap: sp(6), minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: sp(10) }}>
        <h2 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text)', lineHeight: 1.4, overflowWrap: 'anywhere' }}>
          {query.question}
        </h2>
        <div data-print-hide style={{ display: 'flex', alignItems: 'center', gap: sp(10), flexShrink: 0, paddingTop: sp(3) }}>
          {query.answer && <CopyButton text={() => answerCopyText(query, instanceUrlOf(useSessionStore.getState().config))} title="Copy the question, the answer and its sources" />}
          {query.answer && <SpeakButton id={`knowledge:${query.id}`} text={query.answer} />}
          <CopyLinkButton route={{ kind: 'knowledge', queryId: query.id }} title="Copy a link to this question" />
        </div>
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>{scopeWords(query.scope, name)}</div>

      {running && <Quiet>Checking the records…</Quiet>}
      {failed && (
        <div role="alert" style={{ fontSize: 12.5, color: 'var(--warn)', lineHeight: 1.6, margin: sp('8px 0') }}>
          {query.error ?? 'The question could not be answered.'}
          {unreachable && status && (
            <div style={{ marginTop: sp(8), color: 'var(--text-muted)' }}>
              Start Silica with:
              <div style={{ marginTop: sp(4) }}><CommandLine command={status.silica.start} /></div>
            </div>
          )}
        </div>
      )}
      {nothing && (
        <Quiet>
          Nothing in these sessions matches.
          {query.left > 0 || query.missing > 0 ? ` ${[
            query.left > 0 ? `${query.left.toLocaleString('en-US')} more sessions are behind the records (Update in Settings brings them in)` : '',
            query.missing > 0 ? `${query.missing.toLocaleString('en-US')} chosen sessions are not in the store (Settings → Extensions → Silica chooses what goes in)` : '',
          ].filter(Boolean).join('; ')}.` : ''}
          {!query.scope.interim || !query.scope.tools ? ' Try a wider time range, more sessions, or Also search Messages and Tool names.' : ' Try a wider time range or more sessions.'}
        </Quiet>
      )}
      {noModel && (
        <Quiet>
          No model is set (<button type="button" onClick={openModels} style={linkButton}>Settings → Models</button>). These are the checked records that match.
        </Quiet>
      )}
      {query.answer && (
        <>
          <div className={MARKDOWN_PROSE} style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>{markdown}</ReactMarkdown>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>{answerLine(query)}</div>
        </>
      )}
      {!running && query.scope.sessions !== null && (
        <div data-print-hide="" style={{ fontSize: 12, marginTop: sp(4), display: 'flex', alignItems: 'center', gap: sp(8), flexWrap: 'wrap' }}>
          <button type="button" onClick={() => void askAll()} disabled={again.busy || blocked !== null}
            style={{ ...linkButton, opacity: again.busy || blocked ? 0.5 : 1, cursor: blocked ? 'not-allowed' : 'pointer' }}
            title={blocked ?? 'Ask the same question of every session, with the same time range and Also search'}>
            Ask again across all sessions
          </button>
          {again.error && <span role="alert" style={{ color: 'var(--warn)' }}>{again.error}</span>}
        </div>
      )}
    </section>
  );
}
