import React, { useState, useEffect } from 'react';
import { useSessionStore } from '../../stores/sessionStore.js';
import { useEventStore } from '../../hooks/useEventStore.js';
import { AnalysisCard } from '../analysis/AnalysisCard.js';
import { ChatExchange, ChatMeta, MarkdownOrText } from '../chat/ChatExchange.js';
import { ModelPicker } from '../chat/ModelPicker.js';
import { PendingExchange, usePendingAsk } from '../chat/PendingExchange.js';
import { ReplyBar } from '../chat/ReplyBar.js';
import { useModels } from '../../hooks/useModels.js';
import { RiskBadge } from '../shared/RiskBadge.js';
import { CodeBlock } from '../shared/CodeBlock.js';
import { CopyButton, DepthButton } from '../primitives/index.js';
import { getEffectiveAgentContent } from '../../lib/reasoning.js';
import type { ClientMessage } from '../../lib/ws-protocol.js';
import type { TimelineEvent } from '../../lib/types.js';
import { ThinkingBlock } from '../shared/ThinkingBlock.js';
import { tokenColor } from '../../lib/tokens.js';
import { sp, rad } from '../../lib/density.js';

function AgentResponsePrompt({ event }: { event: TimelineEvent }) {
  const { thinking, response } = getEffectiveAgentContent(event);
  return (
    <>
      {thinking && <div className="mb-2"><ThinkingBlock thinking={thinking} /></div>}
      {response && (
        <div className="bg-[var(--bg)] border border-[var(--border-strong)] rounded-md overflow-hidden">
          <div className="flex items-center justify-end px-3 py-1 border-b border-[var(--border-strong)]">
            <CopyButton text={response} />
          </div>
          <div className="px-3 py-2 border-l-2 border-[var(--accent)]">
            <MarkdownOrText text={response} />
          </div>
        </div>
      )}
    </>
  );
}

interface InvestigationPanelProps {
  onSend: (msg: ClientMessage) => void;
  /** When provided, renders in "embedded" mode for this specific event (e.g. inside BookmarksPanel) */
  eventId?: string;
  /** Called when user closes the embedded panel */
  onClose?: () => void;
  /** 'docked' renders inline as a panel column; 'drawer' renders as a right slide-over
   *  (used when the expanding layout doesn't have room to dock Investigation — §1.5). */
  presentation?: 'docked' | 'drawer';
}

export function InvestigationPanel({ onSend, eventId: embeddedEventId, onClose, presentation = 'docked' }: InvestigationPanelProps) {
  const {
    selectedEventId: storeSelectedEventId,
    investigationOpen,
    setInvestigationOpen,
    investigationState,
    addInvestigationQuestion,
    analyzingEventIds,
    laymansEventIds,
    laymansErrors,
    config,
    markSessionInvestigated,
  } = useSessionStore();

  const selectedEventId = embeddedEventId ?? storeSelectedEventId;

  const { getEvent } = useEventStore();
  const [activeTab, setActiveTab] = useState<'explain' | 'chat'>('explain');
  const [isAskingQuestion, setIsAskingQuestion] = useState(false);
  const [askModel, setAskModel] = useState('');
  const { models: availableModels, error: fetchModelError } = useModels();
  const [laymansDepth, setLaymansDepth] = useState<'quick' | 'detailed' | null>(null);
  const [analysisDepth, setAnalysisDepth] = useState<'quick' | 'detailed' | null>(null);
  const [isAskingFailure, setIsAskingFailure] = useState(false);
  const { pending: pendingAsk, start: startPendingTimer, stop: stopPendingTimer } = usePendingAsk();

  // Sync askModel default from config when config loads
  useEffect(() => {
    if (config?.analysis.model && !askModel) {
      setAskModel(config.analysis.model);
    }
  }, [config?.analysis.model]);

  // Once the model list arrives, an empty choice becomes Settings' model, else the first listed.
  // Functional update so it resolves against the current choice, never one captured earlier.
  useEffect(() => {
    if (availableModels.length) {
      const configModel = config?.analysis.model;
      setAskModel((prev) => prev || configModel || availableModels[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableModels]);

  // Reset depth tracking when navigating to a different event
  useEffect(() => {
    setLaymansDepth(null);
    setAnalysisDepth(null);
  }, [selectedEventId]);

  // ESC closes the drawer (before any other ESC-bound behavior elsewhere in the app)
  useEffect(() => {
    if (presentation !== 'drawer') return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (onClose) onClose(); else setInvestigationOpen(false);
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [presentation, onClose, setInvestigationOpen]);

  const isEmbedded = !!embeddedEventId;
  if (presentation === 'drawer' && !isEmbedded && (!investigationOpen || !selectedEventId)) return null;
  if (!selectedEventId) {
    // Docked with nothing selected yet — hold the reserved layout space with a
    // placeholder rather than collapsing (which would leave a dangling divider).
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', borderLeft: 'var(--stroke) solid var(--border)', background: 'var(--bg)' }}>
        <div style={{ display: 'flex', alignItems: 'center', padding: sp('10px 14px'), borderBottom: 'var(--stroke) solid var(--border)', background: 'var(--bg-raised)', flexShrink: 0 }}>
          <span style={{ fontFamily: 'var(--font-ui)', fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>Investigation</span>
        </div>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: sp(24) }}>
          <span style={{ fontFamily: 'var(--font-ui)', fontSize: 11, color: 'var(--text-faint)', textAlign: 'center' }}>
            Select an event's Investigate button to explain or analyze it here
          </span>
        </div>
      </div>
    );
  }

  const event = getEvent(selectedEventId);
  if (!event) return null;

  const state = investigationState[selectedEventId] ?? { questions: [], isAnalyzing: false };
  const isAnalyzing = analyzingEventIds.has(selectedEventId);
  const isLaymansLoading = laymansEventIds.has(selectedEventId);
  const laymansError = laymansErrors[selectedEventId];

  const handleRequestAnalysis = (depth: 'quick' | 'detailed') => {
    setAnalysisDepth(depth);
    markSessionInvestigated(event.sessionId);
    onSend({ type: 'analysis:request', eventId: selectedEventId, depth, ...(askModel ? { model: askModel } : {}) });
  };

  const handleRequestLaymans = (depth: 'quick' | 'detailed') => {
    setLaymansDepth(depth);
    markSessionInvestigated(event.sessionId);
    onSend({ type: 'laymans:request', eventId: selectedEventId, depth, ...(askModel ? { model: askModel } : {}) });
  };

  const handleAskWhyFailed = async (depth: 'quick' | 'detailed') => {
    const question = depth === 'quick'
      ? 'Why did this tool call fail and what was wrong?'
      : 'Why did this tool call fail? What was wrong with the approach, what error occurred, and what was the eventual solution or workaround? Provide a detailed analysis.';
    markSessionInvestigated(event.sessionId);
    setIsAskingFailure(true);
    startPendingTimer(question);
    try {
      const response = await fetch(`/api/analysis/${selectedEventId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          ...(askModel ? { model: askModel } : {}),
          ...(event.laymans?.explanation ? { laymansTerms: event.laymans.explanation } : {}),
          ...(event.data.error ? { failureReason: String(event.data.error) } : {}),
          ...(state.questions.length > 0 ? {
            previousQuestions: state.questions.map((q) => ({ question: q.question, answer: q.answer })),
          } : {}),
        }),
      });
      if (response.ok) {
        const data = await response.json() as { answer: string; tokens?: { input: number; output: number }; latencyMs?: number; model?: string };
        const answer = data.answer?.trim();
        addInvestigationQuestion(selectedEventId, question,
          answer || '[The model returned a blank response.]',
          { tokens: data.tokens, latencyMs: data.latencyMs, model: data.model });
      } else {
        addInvestigationQuestion(selectedEventId, question, `Request failed (HTTP ${response.status}). Please try again.`);
      }
    } catch (err) {
      addInvestigationQuestion(selectedEventId, question,
        `Network error: ${err instanceof Error ? err.message : 'Could not reach the server.'}`);
    } finally {
      stopPendingTimer();
      setIsAskingFailure(false);
    }
  };

  const handleAsk = async (question: string) => {
    markSessionInvestigated(event.sessionId);
    setIsAskingQuestion(true);
    startPendingTimer(question);
    try {
      const response = await fetch(`/api/analysis/${selectedEventId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          ...(askModel ? { model: askModel } : {}),
          ...(event.laymans?.explanation ? { laymansTerms: event.laymans.explanation } : {}),
          ...(event.data.error ? { failureReason: String(event.data.error) } : {}),
          ...(state.questions.length > 0 ? {
            previousQuestions: state.questions.map((q) => ({ question: q.question, answer: q.answer })),
          } : {}),
        }),
      });
      if (response.ok) {
        const data = await response.json() as { answer: string; tokens?: { input: number; output: number }; latencyMs?: number; model?: string };
        const answer = data.answer?.trim();
        const finalAnswer = answer
          ? answer
          : '[The model returned a blank response. This may indicate a token limit was reached, the model refused to answer, or a provider-side issue occurred.]';
        addInvestigationQuestion(selectedEventId, question, finalAnswer, {
          tokens: data.tokens,
          latencyMs: data.latencyMs,
          model: data.model,
        });
      } else {
        const errData = await response.json().catch(() => ({})) as { error?: string };
        addInvestigationQuestion(selectedEventId, question,
          `Request failed (HTTP ${response.status})${errData.error ? `: ${errData.error}` : '. Please try again.'}`);
      }
    } catch (err) {
      addInvestigationQuestion(selectedEventId, question,
        `Network error: ${err instanceof Error ? err.message : 'Could not reach the server. Please try again.'}`);
    } finally {
      stopPendingTimer();
      setIsAskingQuestion(false);
    }
  };

  const formatInput = (input: Record<string, unknown>): string => {
    if ('command' in input) return String(input.command);
    return JSON.stringify(input, null, 2);
  };

  const closeDrawer = () => { if (onClose) onClose(); else setInvestigationOpen(false); };

  const panelContent = (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', borderLeft: presentation === 'docked' ? 'var(--stroke) solid var(--border)' : 'none', background: 'var(--bg)' }}>
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: sp('10px 14px'), borderBottom: 'var(--stroke) solid var(--border)',
        background: 'var(--bg-raised)', flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: sp(8) }}>
          <span style={{ fontFamily: 'var(--font-ui)', fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
            Investigation
          </span>
          {event.riskLevel && <RiskBadge level={event.riskLevel} compact />}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
          {/* Compact model selector — overrides the model for Explain (laymans/analysis) and Chat */}
          <ModelPicker value={askModel} onChange={setAskModel}
            title="Model — applies to Explain and Chat (default: Settings → Connection → Models)" />
          <button
            onClick={() => { if (onClose) onClose(); else setInvestigationOpen(false); }}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              color: 'var(--text-muted)', fontSize: 18, lineHeight: 1, padding: sp('0 2px'),
            }}
            onMouseEnter={e => (e.currentTarget.style.color = 'var(--text)')}
            onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}
          >
            ×
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', alignItems: 'stretch', gap: sp(2), padding: sp('6px 14px 0'), borderBottom: 'var(--stroke) solid var(--border)', flexShrink: 0 }}>
        {(['explain', 'chat'] as const).map((tab) => {
          const active = activeTab === tab;
          return (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              style={{
                padding: sp('7px 12px'), fontSize: 11.5, fontFamily: 'var(--font-ui)',
                border: 'none', borderRadius: rad('5px 5px 0 0'), cursor: 'pointer',
                background: active ? 'var(--bg-selected)' : 'transparent',
                color: active ? 'var(--text)' : 'var(--text-muted)',
                borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
                fontWeight: active ? 600 : 400,
                textTransform: 'capitalize',
              }}
              onMouseEnter={(e) => { if (!active) e.currentTarget.style.color = 'var(--text)'; }}
              onMouseLeave={(e) => { if (!active) e.currentTarget.style.color = 'var(--text-muted)'; }}
            >
              {tab}
            </button>
          );
        })}
      </div>

      {/* Content */}
      <div style={{ flex: 1, overflowY: 'auto', padding: sp('14px'), display: 'flex', flexDirection: 'column', gap: sp(16) }}>
        {/* CONTEXT indicator */}
        <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-faint)' }}>
          <span style={{ color: 'var(--text-muted)', fontWeight: 600, letterSpacing: '0.06em' }}>CONTEXT</span>
          <span>full session · selected item first</span>
        </div>

        {activeTab === 'explain' && <>
        {/* INPUT section */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: sp(8), marginBottom: sp(8) }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-faint)' }}>Input</span>
          </div>

          {event.data.toolInput && (
            <CodeBlock
              code={formatInput(event.data.toolInput)}
              language={event.data.toolName === 'Bash' ? 'bash' : 'text'}
              maxLines={15}
              showWrapToggle={true}
              defaultWrapped={true}
            />
          )}

          {event.data.prompt && <AgentResponsePrompt event={event} />}
        </div>

        {/* LAYMAN'S TERMS section */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: sp(8) }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text)' }}>
              Layman&apos;s Terms
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
              <DepthButton
                depth="quick"
                onClick={() => handleRequestLaymans('quick')}
                disabled={isLaymansLoading}
                loading={isLaymansLoading && laymansDepth === 'quick'}
                loadingLabel="Explaining…"
              />
              <DepthButton
                depth="detailed"
                onClick={() => handleRequestLaymans('detailed')}
                disabled={isLaymansLoading}
                loading={isLaymansLoading && laymansDepth === 'detailed'}
                loadingLabel="Explaining…"
              />
            </div>
          </div>

          {event.laymans ? (
            <div style={{ background: 'var(--bg-raised)', border: 'var(--stroke) solid var(--border)', borderRadius: rad(8), padding: sp('10px 12px'), display: 'flex', flexDirection: 'column', gap: sp(8) }}>
              <MarkdownOrText text={event.laymans.explanation} />
              <ChatMeta meta={event.laymans} style={{ paddingTop: sp(6), borderTop: 'var(--stroke) solid var(--border)' }} />
            </div>
          ) : isLaymansLoading ? (
            <div style={{ background: 'var(--bg-raised)', border: 'var(--stroke) solid var(--border)', borderRadius: rad(8), padding: sp('16px'), textAlign: 'center' }}>
              <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-ui)' }}>Explaining in plain language…</span>
            </div>
          ) : laymansError ? (
            <div style={{ background: 'var(--bg-raised)', border: `var(--stroke) solid ${tokenColor('error', '40%')}`, borderRadius: rad(8), padding: sp('10px 12px'), display: 'flex', flexDirection: 'column', gap: sp(4) }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--error)', fontFamily: 'var(--font-ui)' }}>Explanation failed</span>
              <p style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all', margin: 0 }}>{laymansError}</p>
            </div>
          ) : (
            <div style={{
              background: 'var(--bg-raised)', border: '1px dashed var(--border-strong)', borderRadius: rad(8),
              padding: sp('16px'), textAlign: 'center',
            }}>
              <span style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-ui)', fontStyle: 'italic' }}>
                Explain this request in plain language
              </span>
            </div>
          )}
        </div>

        {/* ANALYSIS section */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: sp(8) }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-faint)' }}>
              Analysis
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
              <DepthButton
                depth="quick"
                onClick={() => handleRequestAnalysis('quick')}
                disabled={isAnalyzing}
                loading={isAnalyzing && analysisDepth === 'quick'}
                loadingLabel="Analyzing…"
              />
              <DepthButton
                depth="detailed"
                onClick={() => handleRequestAnalysis('detailed')}
                disabled={isAnalyzing}
                loading={isAnalyzing && analysisDepth === 'detailed'}
                loadingLabel="Analyzing…"
              />
            </div>
          </div>

          {event.analysis ? (
            <div style={{ background: 'var(--bg-raised)', border: 'var(--stroke) solid var(--border)', borderRadius: rad(8), padding: sp('10px 12px') }}>
              <AnalysisCard analysis={event.analysis} />
            </div>
          ) : isAnalyzing ? (
            <div style={{ background: 'var(--bg-raised)', border: 'var(--stroke) solid var(--border)', borderRadius: rad(8), padding: sp('16px'), textAlign: 'center' }}>
              <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-ui)' }}>Analyzing with LLM…</span>
            </div>
          ) : state.analysisError ? (
            <div style={{ background: 'var(--bg-raised)', border: `var(--stroke) solid ${tokenColor('error', '40%')}`, borderRadius: rad(8), padding: sp('10px 12px'), display: 'flex', flexDirection: 'column', gap: sp(4) }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--error)', fontFamily: 'var(--font-ui)' }}>Analysis failed</span>
              <p style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all', margin: 0 }}>{state.analysisError}</p>
              <p style={{ fontSize: 10, color: 'var(--text-faint)', fontFamily: 'var(--font-ui)', margin: sp('4px 0 0 0') }}>
                Check Settings → Connection → Models. If using a local model, verify the endpoint is reachable.
              </p>
            </div>
          ) : (
            <div style={{
              background: 'var(--bg-raised)', border: '1px dashed var(--border-strong)', borderRadius: rad(8),
              padding: sp('16px'), textAlign: 'center',
            }}>
              <span style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-ui)' }}>
                Analyze intent, safety, and risk
              </span>
            </div>
          )}
        </div>

        {/* Failure Analysis section — only for tool_call_failed events */}
        {event.type === 'tool_call_failed' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: sp(8) }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--error)' }}>
                Failure Analysis
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
                <DepthButton
                  depth="quick"
                  onClick={() => void handleAskWhyFailed('quick')}
                  disabled={isAskingFailure || isAskingQuestion}
                  loading={isAskingFailure}
                  loadingLabel="Analyzing…"
                />
                <DepthButton
                  depth="detailed"
                  onClick={() => void handleAskWhyFailed('detailed')}
                  disabled={isAskingFailure || isAskingQuestion}
                />
              </div>
            </div>
            <div style={{
              background: 'var(--bg-raised)', border: '1px dashed var(--border-strong)', borderRadius: rad(8),
              padding: sp('12px'), textAlign: 'center',
            }}>
              <span style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-ui)' }}>
                Ask why this tool call failed. Results appear in Chat.
              </span>
            </div>
          </div>
        )}
        </>}

        {activeTab === 'chat' && <>
        {/* Investigation Q&A */}
        {(state.questions.length > 0 || pendingAsk) && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: sp(10) }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-faint)' }}>
              Questions
            </span>
            {pendingAsk && <PendingExchange pending={pendingAsk} />}

            {state.questions.map((qa, i) => (
              <ChatExchange key={i} question={qa.question} answer={qa.answer} meta={qa} />
            ))}
          </div>
        )}

        {/* Per-event Access Log */}
        {(event.data.fileAccess?.length || event.data.urlAccess?.length) ? (
          <div>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-faint)', display: 'block', marginBottom: sp(8) }}>
              Access Log
            </span>
            {event.data.fileAccess && event.data.fileAccess.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: sp(2), marginBottom: sp(6) }}>
                {event.data.fileAccess.map((fa, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: sp(8) }}>
                    <span style={{
                      fontWeight: 600, fontSize: 10, width: 48, flexShrink: 0, fontFamily: 'var(--font-mono)',
                      color: fa.operation === 'read' ? 'var(--agent)' : fa.operation === 'wrote' ? 'var(--ok)' : fa.operation === 'edited' ? 'var(--warn)' : 'var(--error)',
                    }}>
                      {fa.operation}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={fa.path}>{fa.path}</span>
                  </div>
                ))}
              </div>
            )}
            {event.data.urlAccess && event.data.urlAccess.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: sp(2) }}>
                {event.data.urlAccess.map((ua, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: sp(8) }}>
                    <span style={{ fontWeight: 600, fontSize: 10, color: 'var(--info)', width: 48, flexShrink: 0, fontFamily: 'var(--font-mono)' }}>URL</span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }} title={ua.url}>
                      {ua.url.length > 60 ? ua.url.slice(0, 60) + '…' : ua.url}
                    </span>
                    {ua.bytesIn != null && ua.bytesIn > 0 && (
                      <span style={{ fontSize: 10, color: 'var(--text-faint)', flexShrink: 0, fontFamily: 'var(--font-mono)' }}>
                        {ua.bytesIn < 1024 ? `${ua.bytesIn} B` : `${(ua.bytesIn / 1024).toFixed(1)} KB`}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        {/* ASK A QUESTION section */}
        <div>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-faint)', display: 'block', marginBottom: sp(8) }}>
            Ask a question
          </span>
          {fetchModelError && (
            <p style={{ fontSize: 10, color: 'var(--error)', fontFamily: 'var(--font-ui)', marginBottom: sp(8), margin: sp('0 0 8px 0') }}>{fetchModelError}</p>
          )}
          <ReplyBar
            placeholder="Ask a question about this action..."
            onSubmit={(q) => void handleAsk(q)}
            isLoading={isAskingQuestion}
          />
        </div>
        </>}
      </div>
    </div>
  );

  if (presentation === 'drawer') {
    return (
      <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, zIndex: 45, display: 'flex', justifyContent: 'flex-end' }}>
        <div
          onClick={closeDrawer}
          style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)', animation: 'fadeIn 0.2s ease' }}
        />
        <div
          style={{
            position: 'relative',
            width: 480,
            maxWidth: '90vw',
            height: '100%',
            background: 'var(--bg)',
            borderLeft: 'var(--stroke) solid var(--border-strong)',
            boxShadow: '-16px 0 40px rgba(0,0,0,0.5)',
            animation: 'drawerIn 0.22s ease',
          }}
        >
          {panelContent}
        </div>
      </div>
    );
  }

  return panelContent;
}
