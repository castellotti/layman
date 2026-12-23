/**
 * One question and its answer, as Investigation's Chat shows it: Q and A, Copy on each, the answer
 * as markdown (or plain text), and the meta line (latency, ↑ input / ↓ output tokens, model). What
 * follows the meta line is the caller's (`children`): the Knowledge tab puts its actions there.
 */
import React from 'react';
import ReactMarkdown from 'react-markdown';
import { CopyButton } from '../primitives/index.js';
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

export function ChatExchange({ question, answer, meta, answerBody, children }: {
  question: string;
  /** The answer's text: what Copy copies, and what is shown unless `answerBody` is given. */
  answer: string;
  meta?: ChatMetaInfo;
  /** The answer as the caller renders it (the Knowledge tab's, with its citations). */
  answerBody?: React.ReactNode;
  /** After the meta line. */
  children?: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: sp(4) }}>
      <div style={{ display: 'flex', gap: sp(8), alignItems: 'flex-start' }}>
        <span style={Q_MARK}>Q:</span>
        <span style={QUESTION_TEXT}>{question}</span>
        <CopyButton text={question} />
      </div>
      <div style={{ display: 'flex', gap: sp(8), marginLeft: sp(16), alignItems: 'flex-start' }}>
        <span style={A_MARK}>A:</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          {answerBody ?? <MarkdownOrText text={answer} />}
        </div>
        <CopyButton text={answer} />
      </div>
      {meta && !!(meta.tokens || meta.latencyMs) && <ChatMeta meta={meta} style={{ marginLeft: sp(16) }} />}
      {children}
    </div>
  );
}
