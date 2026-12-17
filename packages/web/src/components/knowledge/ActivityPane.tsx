/**
 * The Knowledge tab's Activity: every Silica action Layman knows of in the scope, newest first, with
 * who made it. Layman's own questions (opened here) and the Silica calls the sessions' agents made
 * (opened in Logs). The wording is `lib/knowledge-activity.ts`; this only draws it.
 */
import React, { useMemo } from 'react';
import type { ActivityRow } from '../../lib/knowledge-types.js';
import { activityLine } from '../../lib/knowledge-activity.js';
import { buildPath } from '../../lib/layman-url.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { buttonStyle, followHere } from './kui.js';
import { rad, sp } from '../../lib/density.js';

const cell: React.CSSProperties = { padding: sp('5px 8px'), verticalAlign: 'top', borderBottom: 'var(--stroke) solid var(--border-subtle)' };
const head: React.CSSProperties = { ...cell, textAlign: 'left', fontSize: 10.5, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-muted)' };
const TONE = { ok: 'var(--ok)', warn: 'var(--warn)', muted: 'var(--text-faint)' } as const;

export function ActivityPane({ rows, error, name, onRefresh }: {
  rows: ActivityRow[] | null;
  error: string | null;
  name: (sessionId: string) => string;
  onRefresh: () => void;
}) {
  const lines = useMemo(() => (rows ?? []).map((r) => ({ row: r, line: activityLine(r, name) })), [rows, name]);
  return (
    <div data-print-stream="" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: sp('16px 20px'), fontFamily: 'var(--font-ui)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: sp(10), marginBottom: sp(6) }}>
        <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>Silica activity</h2>
        <button type="button" onClick={onRefresh} style={buttonStyle('plain')}>Refresh</button>
      </div>
      <p style={{ margin: sp('0 0 2px'), fontSize: 12, color: 'var(--text-muted)', maxWidth: 820 }}>
        <span style={{ color: 'var(--accent)', fontWeight: 600 }}>Layman</span> is a question asked in this tab;
        a <strong style={{ color: 'var(--text)' }}>session’s name</strong> is that session’s agent calling Silica itself (its plugin, its extension or the silica command).
      </p>
      <p style={{ margin: sp('0 0 12px'), fontSize: 12, color: 'var(--text-muted)', maxWidth: 820 }}>
        Lookups the Silica plugin makes by itself before a prompt are not recorded by Layman.
      </p>
      {error && <div role="alert" style={{ fontSize: 12, color: 'var(--warn)', marginBottom: sp(8) }}>The activity could not be read: {error}</div>}
      {rows === null && !error && <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>Reading…</div>}
      {rows !== null && rows.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>No Silica actions in this scope.</div>}
      {lines.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, color: 'var(--text-body)' }}>
          <thead>
            <tr>
              <th style={{ ...head, width: 92 }}>When</th>
              <th style={{ ...head, width: '22%' }}>Actor</th>
              <th style={{ ...head, width: 92 }}>Action</th>
              <th style={head}>What</th>
              <th style={{ ...head, width: '24%' }}>Result</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(({ row, line }) => {
              const path = row.kind === 'question' ? buildPath({ kind: 'knowledge', queryId: row.id }) : buildPath({ kind: 'event', sessionId: row.sessionId, eventId: row.id });
              return (
                <tr key={line.key}>
                  <td style={{ ...cell, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{line.when}</td>
                  <td style={cell}>
                    {line.layman
                      ? <span style={{ color: 'var(--accent)', fontWeight: 600 }}>Layman</span>
                      : <span><strong style={{ color: 'var(--text)', fontWeight: 600 }}>{line.actor}</strong> <span style={{ color: 'var(--text-muted)' }}>({line.harness})</span></span>}
                  </td>
                  <td style={{ ...cell, fontFamily: 'var(--font-mono)', fontSize: 11 }} title={`Through ${line.via}`}>{line.action}</td>
                  <td style={{ ...cell, overflowWrap: 'anywhere' }}>
                    <a href={path}
                      title={row.kind === 'question' ? 'Open this question' : 'Open this call in Logs'}
                      onClick={(e) => {
                        if (row.kind !== 'question') return followHere(e, path);
                        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                        e.preventDefault();
                        useSessionStore.getState().showKnowledgeQuery(row.id);
                      }}
                      style={{ color: line.what ? 'var(--text)' : 'var(--accent)', textDecoration: 'none', borderRadius: rad(3) }}>
                      {line.what || (row.kind === 'question' ? 'Open' : 'Open in Logs')}
                    </a>
                  </td>
                  <td style={{ ...cell, color: TONE[line.tone] }}>{line.result}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
