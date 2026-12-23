/**
 * One question and its answer, as Investigation's Chat shows it: Q and A, Copy on each, the answer
 * as markdown (or plain text), and the meta line (latency, ↑ input / ↓ output tokens, model). What
 * follows the meta line is the caller's (`children`). The Knowledge tab sets it `roomy`, with its own
 * `actions` in place of the question's Copy and a selectable question.
 */
import React from 'react';
import ReactMarkdown from 'react-markdown';
import { asButton, CopyButton } from '../primitives/index.js';
import { isMarkdown, MARKDOWN_PROSE, REMARK_PLUGINS } from '../../lib/markdown.js';
import { tokenColor } from '../../lib/tokens.js';
import { sp } from '../../lib/density.js';

export interface ChatMetaInfo {
  latencyMs?: number;
  tokens?: { input: number; output: number };
  model?: string;
}

export function MarkdownOrText({ text, className }: { text: string; className?: string }) {
  if (isMarkdown(text)) {
    return <div className={className ?? MARKDOWN_PROSE}><ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{text}</ReactMarkdown></div>;
  }
  return <p className={className ?? 'text-xs text-[var(--text)] leading-relaxed whitespace-pre-wrap'}>{text}</p>;
}

/** Latency · ↑input ↓output · model, each part only when known. */
export function ChatMeta({ meta, style, children }: { meta: ChatMetaInfo; style?: React.CSSProperties; children?: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: sp(6), fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-faint)', ...style }}>
      {meta.latencyMs !== undefined && <span>{meta.latencyMs}ms</span>}
      {meta.tokens && (
        <>
          <span>·</span>
          <span style={{ color: tokenColor('ok', '70%') }}>↑{meta.tokens.input.toLocaleString()}</span>
          <span style={{ color: tokenColor('info', '70%') }}>↓{meta.tokens.output.toLocaleString()}</span>
        </>
      )}
      {meta.model && <><span>·</span><span>{meta.model}</span></>}
      {children}
    </div>
  );
}

/** The Q: and A: marks, and the question's text (shared with `PendingExchange`). */
export const Q_MARK: React.CSSProperties = { fontSize: 11, flexShrink: 0, fontFamily: 'var(--font-mono)', color: 'var(--info)' };
export const A_MARK: React.CSSProperties = { ...Q_MARK, color: 'var(--ok)' };
export const QUESTION_TEXT: React.CSSProperties = { fontSize: 11, color: 'var(--text-muted)', flex: 1, minWidth: 0, fontFamily: 'var(--font-ui)' };

/** The question set larger, for a view where the conversation is the page (the Knowledge tab). */
const ROOMY_QUESTION: React.CSSProperties = { fontSize: 14, fontWeight: 600, color: 'var(--text)', lineHeight: 1.4, overflowWrap: 'anywhere' };

export function ChatExchange({ question, answer, meta, answerBody, children, actions, copyAnswer, metaNote, onSelect, selected, roomy, id }: {
  question: string;
  /** The answer's text: what Copy copies, and what is shown unless `answerBody` is given. */
  answer: string;
  meta?: ChatMetaInfo;
  /** The answer as the caller renders it (the Knowledge tab's, with its citations). */
  answerBody?: React.ReactNode;
  /** After the meta line. */
  children?: React.ReactNode;
  /** In place of the question's Copy (the Knowledge tab's Copy, Speak and link). */
  actions?: React.ReactNode;
  /** What the answer's Copy copies, when not `answer`; null: no Copy (nothing answered yet). */
  copyAnswer?: string | (() => string) | null;
  /** Words at the end of the meta line (shown even without tokens or time). */
  metaNote?: React.ReactNode;
  /** Makes the question a button that selects this exchange. */
  onSelect?: () => void;
  selected?: boolean;
  roomy?: boolean;
  id?: string;
}) {
  const copy = copyAnswer === undefined ? answer : copyAnswer;
  const hasMeta = meta && !!(meta.tokens || meta.latencyMs);
  return (
    <div id={id} style={{
      display: 'flex', flexDirection: 'column', gap: sp(4),
      ...(roomy ? { paddingLeft: sp(10), borderLeft: `calc(2 * var(--stroke)) solid ${selected ? 'var(--accent)' : 'transparent'}` } : {}),
    }}>
      <div style={{ display: 'flex', gap: sp(8), alignItems: 'flex-start' }}>
        <span style={roomy ? { ...Q_MARK, fontSize: 13, lineHeight: 1.5 } : Q_MARK}>Q:</span>
        {/* Roomy, the question is a heading (a conversation is navigated by its questions). Selectable, it is a
            role=button span, never a <button>: print hides buttons, and the question is content. */}
        {React.createElement(roomy ? 'h2' : 'span', { style: { ...QUESTION_TEXT, ...(roomy ? ROOMY_QUESTION : {}), margin: 0 } },
          onSelect ? (
            <span {...asButton(question, onSelect)} aria-pressed={selected} title={selected ? 'Its sources are shown' : 'Show the sources of this answer'}
              style={{ cursor: 'pointer' }}>
              {question}
            </span>
          ) : question)}
        {actions ?? <CopyButton text={question} />}
      </div>
      <div style={{ display: 'flex', gap: sp(8), marginLeft: sp(16), alignItems: 'flex-start' }}>
        <span style={roomy ? { ...A_MARK, fontSize: 13, lineHeight: 1.6 } : A_MARK}>A:</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          {answerBody ?? <MarkdownOrText text={answer} />}
        </div>
        {copy !== null && <CopyButton text={copy} />}
      </div>
      {(hasMeta || metaNote) && (
        <ChatMeta meta={hasMeta ? meta! : {}} style={{ marginLeft: sp(16), flexWrap: 'wrap' }}>
          {metaNote}
        </ChatMeta>
      )}
      {children}
    </div>
  );
}
