/**
 * The conversation: each exchange through the shared `ChatExchange` (the question, the answer as
 * markdown with each `[n]` a button to its source, the meta line), or, while one runs, fails or has
 * no model, what that means. Selecting an exchange (its question) shows its sources in the Checks
 * pane. After the last: Ask again with another model (from the same facts), and the follow-up box.
 */
import React, { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { KnowledgeQuery, KnowledgeScope } from '../../lib/knowledge-types.js';
import type { KnowledgeStatus } from '../../lib/knowledge-format.js';
import { answerCopyText, citeExchange, citeOf, linkCitations } from '../../lib/knowledge-cite.js';
import { scopeWords } from '../../lib/knowledge-scope.js';
import { reanswer, useAsk, useNewExchange } from '../../hooks/useKnowledge.js';
import { MARKDOWN_PROSE, REMARK_PLUGINS } from '../../lib/markdown.js';
import { scrollBehavior } from '../../lib/theme-runtime.js';
import { instanceUrlOf, useSessionStore } from '../../stores/sessionStore.js';
import { asButton, CopyButton, CopyLinkButton } from '../primitives/index.js';
import { SpeakButton } from '../tts/SpeakButton.js';
import { ChatExchange } from '../chat/ChatExchange.js';
import { RememberCard } from './RememberCard.js';
import { ModelPicker } from '../chat/ModelPicker.js';
import { ReplyBar } from '../chat/ReplyBar.js';
import { CommandLine, linkButton } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** A conversation holds at most this many exchanges (the server's `MAX_EXCHANGES`). */
const MAX_EXCHANGES = 20;
const FULL = `A conversation holds at most ${MAX_EXCHANGES} exchanges. Start a new question.`;
const SETTINGS_MODEL = 'Settings’ model';

/** An exchange's element id, which the pane scrolls to. */
const exchangeDomId = (id: string) => `knowledge-exchange-${id}`;

function Quiet({ children }: { children: React.ReactNode }) {
  return <p style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.6, margin: sp('2px 0') }}>{children}</p>;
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

const ignoreHover = () => {};

export function AnswerPane({ thread, selectedId, status, name, blocked, scope, scopeLine, onSelect, onHoverFact, onOpenFact }: {
  /** The conversation, oldest first; holds the selected exchange. */
  thread: KnowledgeQuery[];
  selectedId: string;
  status: KnowledgeStatus | null;
  name: (id: string) => string;
  /** Why no question can be asked now (no store, Silica unreachable…), as the question field says; null when one can. */
  blocked: string | null;
  /** The scope bar's scope, which a follow-up is asked with, and it in words. */
  scope: KnowledgeScope;
  scopeLine: string;
  onSelect: (id: string) => void;
  onHoverFact: (n: number | null) => void;
  /** A citation activated: `id`'s source `n` (the view selects `id` first when it is another). */
  onOpenFact: (id: string, n: number) => void;
}) {
  // The selected exchange (a click, an arrival at its address, a new follow-up) is brought into view.
  useEffect(() => {
    document.getElementById(exchangeDomId(selectedId))?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
  }, [selectedId]);

  const last = thread[thread.length - 1];
  return (
    <section aria-label="Conversation" style={{ display: 'flex', flexDirection: 'column', gap: sp(18), minWidth: 0 }}>
      {thread.map((q, i) => (
        <Exchange key={q.id} query={q} status={status} name={name}
          selected={q.id === selectedId} selectable={thread.length > 1}
          // The scope in words for the first exchange, and again whenever a follow-up's differs.
          showScope={i === 0 || scopeWords(q.scope, name) !== scopeWords(thread[i - 1].scope, name)}
          onSelect={onSelect} onHoverFact={q.id === selectedId ? onHoverFact : ignoreHover} onOpenFact={onOpenFact} />
      ))}
      {/* Keyed by the last exchange and whether it runs: its pickers' defaults (the model that wrote the
          answer is known only once it ends) and its errors must not follow to the next. */}
      <ThreadTail key={`${last.id}:${last.status === 'running'}`} thread={thread} status={status} blocked={blocked} scope={scope} scopeLine={scopeLine} />
    </section>
  );
}

function Exchange({ query, status, name, selected, selectable, showScope, onSelect, onHoverFact, onOpenFact }: {
  query: KnowledgeQuery;
  status: KnowledgeStatus | null;
  name: (id: string) => string;
  selected: boolean;
  selectable: boolean;
  showScope: boolean;
  onSelect: (id: string) => void;
  onHoverFact: (n: number | null) => void;
  onOpenFact: (id: string, n: number) => void;
}) {
  const numbers = useMemo(() => new Set(query.facts.map((f) => f.n)), [query.facts]);
  const exchange = citeExchange(query.id);
  const markdown = useMemo(() => (query.answer ? linkCitations(query.answer, (n) => numbers.has(n), exchange) : ''), [query.answer, numbers, exchange]);
  const components = useMemo(() => ({
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const n = citeOf(href, exchange);
      if (n !== null) return <Cite n={n} onHover={onHoverFact} onOpen={(m) => onOpenFact(query.id, m)} />;
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
  }), [onHoverFact, onOpenFact, exchange, query.id]);

  const running = query.status === 'running';
  const failed = query.status === 'failed';
  // The answer step ran and failed (the model did not answer), or did not run at all (no model set).
  const answerStep = query.steps.find((s) => s.kind === 'answer');
  const unanswered = !running && !failed && query.answer === null;
  const modelFailed = unanswered && answerStep?.ok === false;
  const noModel = unanswered && query.facts.length > 0 && !answerStep;
  const nothing = !running && !failed && query.facts.length === 0;
  const unreachable = failed && status !== null && !status.silica.reachable;
  const openModels = () => useSessionStore.getState().openSettings('model');

  const body = (
    <>
      {running && <Quiet>Checking the records…</Quiet>}
      {failed && (
        <div role="alert" style={{ fontSize: 12.5, color: 'var(--warn)', lineHeight: 1.6 }}>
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
      {modelFailed && (
        <div role="alert" style={{ fontSize: 12.5, color: 'var(--warn)', lineHeight: 1.6 }}>
          The model did not answer{answerStep?.detail ? ` (${answerStep.detail.replace(/\.$/, '')})` : ''}. These are the checked records that match.
        </div>
      )}
      {noModel && (
        <Quiet>
          No model is set (<button type="button" onClick={openModels} style={linkButton}>Settings → Models</button>). These are the checked records that match.
        </Quiet>
      )}
      {query.answer && (
        <div className={MARKDOWN_PROSE} style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>{markdown}</ReactMarkdown>
        </div>
      )}
    </>
  );

  const actions = (
    <div data-print-hide="" style={{ display: 'flex', alignItems: 'center', gap: sp(10), flexShrink: 0, paddingTop: sp(2) }}>
      {query.answer && <CopyButton text={() => answerCopyText(query, instanceUrlOf(useSessionStore.getState().config))} title="Copy the question, the answer and its sources" />}
      {query.answer && <SpeakButton id={`knowledge:${query.id}`} text={query.answer} />}
      <CopyLinkButton route={{ kind: 'knowledge', queryId: query.id }} title="Copy a link to this question" />
    </div>
  );

  return (
    <ChatExchange id={exchangeDomId(query.id)} roomy question={query.question} answer={query.answer ?? ''} answerBody={body}
      copyAnswer={null} actions={actions} selected={selected}
      onSelect={selectable ? () => onSelect(query.id) : undefined}
      meta={query.answer ? {
        model: query.model ?? undefined, tokens: query.tokens ?? undefined, latencyMs: query.latencyMs ?? undefined,
      } : undefined}
      metaNote={query.reanswerOf && query.answer
        ? <span>· Re-answered with {query.model ?? (query.modelChoice || SETTINGS_MODEL)} from the same facts</span>
        : undefined}>
      {showScope && <div style={{ marginLeft: sp(16), fontSize: 11, color: 'var(--text-faint)' }}>{scopeWords(query.scope, name)}</div>}
      {!running && query.proposedNote !== null && !query.noteState && <RememberCard key={query.proposedNote} query={query} />}
    </ChatExchange>
  );
}

/**
 * After the last exchange: Ask again with a model (the same facts, only the answer step), Ask again
 * across all sessions (a new conversation), and the follow-up box. Not printed.
 */
function ThreadTail({ thread, status, blocked, scope, scopeLine }: {
  thread: KnowledgeQuery[];
  status: KnowledgeStatus | null;
  blocked: string | null;
  scope: KnowledgeScope;
  scopeLine: string;
}) {
  const last = thread[thread.length - 1];
  const running = last.status === 'running';
  // A follow-up follows the latest exchange that answered: one that failed or wrote nothing (a re-answer
  // whose model failed) has no answer to give as context and no cited facts to carry.
  const parent = [...thread].reverse().find((q) => q.answer !== null) ?? last;
  const full = thread.length >= MAX_EXCHANGES ? FULL : null;
  const noModel = status !== null && !status.model.configured ? 'No model is set (Settings → Models).' : null;

  // Ask again: the picker starts at the model that wrote this answer.
  const [againModel, setAgainModel] = useState(last.model ?? last.modelChoice);
  const again = useNewExchange();
  const againBlocked = full ?? noModel;
  // Across all sessions: the same question as a new conversation, with the same range and switches.
  const wider = useAsk();
  // A follow-up: the picker starts at the conversation's last choice (Settings' model when none).
  const [replyModel, setReplyModel] = useState(last.modelChoice);
  const follow = useAsk();
  // One error line, the last action's: another's older refusal must not hide it.
  const [lastAction, setLastAction] = useState<'again' | 'wider' | 'follow' | null>(null);
  const error = lastAction === 'again' ? again.error : lastAction === 'wider' ? wider.error : lastAction === 'follow' ? follow.error : null;

  return (
    <div data-print-hide="" style={{ display: 'flex', flexDirection: 'column', gap: sp(8), marginLeft: sp(26) }}>
      {!running && (
        <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), flexWrap: 'wrap', fontSize: 12, color: 'var(--text-muted)' }}>
          {last.facts.length > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: sp(6) }} title={againBlocked ?? 'Answer this question again from the same checked facts: only the answer step runs'}>
              <span>Ask again with</span>
              <ModelPicker value={againModel} onChange={setAgainModel} defaultLabel={SETTINGS_MODEL} label="Model to answer again with" maxWidth={180} />
              <button type="button" aria-label="Ask again from the same facts" disabled={again.asking || againBlocked !== null}
                onClick={() => { setLastAction('again'); void again.run(() => reanswer(last.id, againModel)); }}
                style={{ ...linkButton, fontSize: 14, opacity: again.asking || againBlocked ? 0.5 : 1, cursor: againBlocked ? 'not-allowed' : 'pointer' }}>
                ↻
              </button>
            </span>
          )}
          {last.scope.sessions !== null && (
            // Every session is past Thorough's limit on any real store, so across all sessions is asked the ordinary way.
            <button type="button" onClick={() => { setLastAction('wider'); void wider.ask(last.question, { ...last.scope, sessions: null, thorough: false }); }} disabled={wider.asking || blocked !== null}
              style={{ ...linkButton, opacity: wider.asking || blocked ? 0.5 : 1, cursor: blocked ? 'not-allowed' : 'pointer' }}
              title={blocked ?? `Ask the same question of every session, as a new conversation, with the same time range and Also search${last.scope.thorough ? ', not Thorough (it reads each session in turn, so it is limited in how many)' : ''}`}>
              Ask again across all sessions{last.scope.thorough ? ', not Thorough' : ''}
            </button>
          )}
        </div>
      )}
      <ReplyBar placeholder="Ask a follow-up…" label="Follow-up question" isLoading={follow.asking}
        disabledReason={running ? 'Wait for this answer first' : full ?? blocked}
        leading={<ModelPicker value={replyModel} onChange={setReplyModel} defaultLabel={SETTINGS_MODEL} label="Model for the follow-up" maxWidth={180} />}
        onSubmit={(text) => { setLastAction('follow'); return follow.ask(text, scope, { parent: parent.id, model: replyModel }); }} />
      <div title={scopeLine} style={{ fontSize: 11, color: 'var(--text-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{scopeLine}</div>
      {error && <div role="alert" style={{ fontSize: 12, color: 'var(--warn)' }}>{error}</div>}
    </div>
  );
}
