import React, { useEffect, useMemo, useState } from 'react';
import { useSessionStore } from '../../stores/sessionStore.js';
import type { ClientMessage } from '../../lib/ws-protocol.js';
import type { LaymanConfig } from '../../lib/types.js';
import { HarnessSection } from './settings/HarnessSection.js';
import { WebUISection } from './settings/WebUISection.js';
import { GloveSection } from './settings/GloveSection.js';
import { StyxSection } from './settings/StyxSection.js';
import { SilicaSection } from './settings/SilicaSection.js';
import { SyncSection } from './settings/SyncSection.js';
import { AnalysisModelSection } from './settings/AnalysisModelSection.js';
import { AutoExplainSection } from './settings/AutoExplainSection.js';
import { AutoAnalysisSection } from './settings/AutoAnalysisSection.js';
import { AutoApproveSection } from './settings/AutoApproveSection.js';
import { DriftMonitoringSection } from './settings/DriftMonitoringSection.js';
import { RecordingSection } from './settings/RecordingSection.js';
import { StreamSection } from './settings/StreamSection.js';
import { TTSSection } from './settings/TTSSection.js';
import { AppearanceSection } from './settings/AppearanceSection.js';
import { ActivitySection } from './settings/ActivitySection.js';
import { sp, rad } from '../../lib/density.js';

export { HarnessSetupSection } from './settings/HarnessSection.js';
export { PROVIDER_CONFIG } from './settings/AnalysisModelSection.js';

type Group = 'Display' | 'Connection' | 'Automation' | 'Data' | 'Stream' | 'Extensions';

interface SectionDef {
  key: string;
  group: Group;
  label: string;
  searchTerms: string[];
  render: (config: LaymanConfig, onSend: (msg: ClientMessage) => void) => React.ReactNode;
}

/** The sections, in rail order: within a group, the order here is the order shown. */
export const SECTIONS: SectionDef[] = [
  {
    key: 'harness', group: 'Connection', label: 'Harnesses',
    searchTerms: ['Harness', 'Claude Code', 'Codex', 'OpenCode', 'Vibe', 'Cline', 'Auto-activate sessions', 'hooks', 'setup wizard'],
    render: (_config, onSend) => <HarnessSection onSend={onSend} />,
  },
  {
    key: 'sync', group: 'Connection', label: 'Multi-host sync',
    searchTerms: ['sync', 'central', 'remote', 'host', 'mirror', 'token', 'multi-host', 'replicate'],
    render: (config, onSend) => <SyncSection config={config} onSend={onSend} />,
  },
  {
    key: 'model', group: 'Connection', label: 'Models',
    searchTerms: ['Analysis model', 'Provider', 'Endpoint URL', 'API Key', 'Fetch models', 'Anthropic', 'OpenAI'],
    render: (config, onSend) => <AnalysisModelSection config={config} onSend={onSend} />,
  },
  {
    key: 'explain', group: 'Automation', label: 'Auto-explain',
    searchTerms: ['Explain', 'Depth', "Layman's Terms prompt"],
    render: (config, onSend) => <AutoExplainSection config={config} onSend={onSend} />,
  },
  {
    key: 'analysis', group: 'Automation', label: 'Auto-analysis',
    searchTerms: ['Analyze', 'Depth'],
    render: (config, onSend) => <AutoAnalysisSection config={config} onSend={onSend} />,
  },
  {
    key: 'approve', group: 'Automation', label: 'Auto-approve',
    searchTerms: ['Auto-approve', 'Auto-allow read-only tools', 'Trusted command patterns', 'Approval timeout'],
    render: (config, onSend) => <AutoApproveSection config={config} onSend={onSend} />,
  },
  {
    key: 'drift', group: 'Automation', label: 'Drift monitoring',
    searchTerms: ['drift', 'thresholds', 'Block at red', 'Remind at amber', 'Check interval'],
    render: (config, onSend) => <DriftMonitoringSection config={config} onSend={onSend} />,
  },
  {
    key: 'recording', group: 'Data', label: 'Recording & import',
    searchTerms: ['recording', 'recovery', 'import', 'PII', 'purge', 'database', 'repair', 'damage'],
    render: (config, onSend) => <RecordingSection config={config} onSend={onSend} />,
  },
  {
    key: 'tts', group: 'Data', label: 'Text to speech',
    searchTerms: ['speech', 'TTS', 'speaches', 'voice', 'speak', 'audio', 'Kokoro', 'auto-speak', 'pitch', 'playback rate'],
    render: (config, onSend) => <TTSSection config={config} onSend={onSend} />,
  },
  {
    key: 'appearance', group: 'Display', label: 'Appearance',
    searchTerms: ['appearance', 'theme', 'dark', 'light', 'colour', 'color', 'Follow the OS', 'system', 'font', 'type', 'mono', 'motion', 'animation', 'Classic', 'Ember', 'Tide', 'Phosphor', 'Paper', 'Daylight', 'Contrast'],
    render: (config, onSend) => <AppearanceSection config={config} onSend={onSend} />,
  },
  {
    key: 'stream', group: 'Stream', label: 'Stream behavior',
    searchTerms: ['full command', 'newest session', 'quiet sessions', 'Dashboard', 'pane', 'collapse history', 'auto-scroll', 'idle threshold'],
    render: (config, onSend) => <StreamSection config={config} onSend={onSend} />,
  },
  {
    key: 'stations', group: 'Stream', label: 'Activity map',
    searchTerms: ['stations', 'activity map', 'station filter', 'activity', 'memory', 'memory paths', 'memory servers', 'MCP', 'kind of work'],
    render: (config, onSend) => <ActivitySection config={config} onSend={onSend} />,
  },
  {
    key: 'glove', group: 'Extensions', label: 'Glove',
    searchTerms: ['glove', 'sandbox', 'sandboxed', 'container', 'Docker', 'Podman', 'Vibe', 'monitor', 'sessions directory', 'extension', 'plugin', 'Network views', 'Network', 'Map', 'Topology', 'Trace', 'tabs', 'hide tabs', 'show tabs'],
    render: (config, onSend) => <GloveSection config={config} onSend={onSend} />,
  },
  {
    key: 'styx', group: 'Extensions', label: 'Styx',
    searchTerms: ['styx', 'matrix', 'falling text', 'domains', 'destinations', 'hosts', 'styx-godot', 'extension', 'Gibson', 'city', 'towers', 'tabs', 'hide tabs', 'show tabs', 'Matrix 2D', 'Matrix 3D', 'Godot'],
    render: (config, onSend) => <StyxSection config={config} onSend={onSend} />,
  },
  {
    key: 'silica', group: 'Extensions', label: 'Silica',
    searchTerms: ['silica', 'knowledge', 'knowledge store', 'OKF', 'Open Knowledge Format', 'verify', 'generate', 'extension'],
    render: (config, onSend) => <SilicaSection config={config} onSend={onSend} />,
  },
  {
    key: 'webui', group: 'Extensions', label: 'Open WebUI',
    searchTerms: ['Open WebUI', 'filter', 'extension'],
    render: (_config, onSend) => <WebUISection onSend={onSend} />,
  },
];

export const GROUP_ORDER: Group[] = ['Connection', 'Automation', 'Data', 'Display', 'Stream', 'Extensions'];

interface SettingsDrawerProps {
  onSend: (msg: ClientMessage) => void;
}

export function SettingsDrawer({ onSend }: SettingsDrawerProps) {
  const { settingsOpen, setSettingsOpen, config, settingsSection: activeKey, setSettingsSection: setActiveKey, settingsJump } = useSessionStore();
  const [query, setQuery] = useState('');
  // Opening Settings at a section clears the search, which could otherwise hide it.
  useEffect(() => { if (settingsJump > 0) setQuery(''); }, [settingsJump]);

  const q = query.trim().toLowerCase();
  const visibleSections = useMemo(() => {
    if (!q) return SECTIONS;
    return SECTIONS.filter((s) =>
      s.label.toLowerCase().includes(q) || s.searchTerms.some((t) => t.toLowerCase().includes(q))
    );
  }, [q]);

  const activeSection = visibleSections.find((s) => s.key === activeKey) ?? visibleSections[0];

  if (!settingsOpen || !config) return null;

  const groups = GROUP_ORDER
    .map((name) => ({ name, items: visibleSections.filter((s) => s.group === name) }))
    .filter((g) => g.items.length > 0);

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', justifyContent: 'flex-end', fontFamily: 'var(--font-ui)' }}>
      <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.6)' }} onClick={() => setSettingsOpen(false)} />
      <div style={{ position: 'relative', width: 740, maxWidth: '92vw', height: '100%', background: 'var(--bg-raised)', borderLeft: 'var(--stroke) solid var(--border)', display: 'flex', flexDirection: 'column', boxShadow: '-24px 0 60px rgba(0,0,0,0.5)' }}>

        <div style={{ display: 'flex', alignItems: 'center', gap: sp(12), padding: sp('12px 16px'), borderBottom: 'var(--stroke) solid var(--border)', flexShrink: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>Settings</span>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search settings…"
            style={{ width: 240, padding: sp('5px 10px'), fontSize: 11, fontFamily: 'var(--font-mono)', background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(5), color: 'var(--text)', outline: 'none', boxSizing: 'border-box' }}
          />
          <div style={{ flex: 1 }} />
          <button onClick={() => setSettingsOpen(false)} style={{ background: 'none', border: 'none', color: 'var(--text-faint)', fontSize: 16, cursor: 'pointer', lineHeight: 1, padding: sp('2px 4px') }}>×</button>
        </div>

        <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
          {/* Section rail */}
          <div style={{ width: 180, flexShrink: 0, borderRight: 'var(--stroke) solid var(--border)', overflowY: 'auto', padding: sp('8px 0') }}>
            {groups.map((g) => (
              <div key={g.name} style={{ display: 'flex', flexDirection: 'column', marginBottom: sp(4) }}>
                <div style={{ fontSize: 9, fontWeight: 600, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--text-faint)', padding: sp('8px 14px 3px') }}>
                  {g.name}
                </div>
                {g.items.map((s) => {
                  const active = s.key === activeSection?.key;
                  return (
                    <button
                      key={s.key}
                      onClick={() => setActiveKey(s.key)}
                      style={{
                        display: 'flex', alignItems: 'center', textAlign: 'left',
                        padding: sp('6px 14px 6px 12px'), fontSize: 11.5, fontFamily: 'inherit',
                        color: active ? 'var(--text)' : 'var(--text-muted)',
                        background: active ? 'var(--bg-selected)' : 'transparent',
                        border: 'none', borderLeft: `2px solid ${active ? 'var(--accent)' : 'transparent'}`,
                        cursor: 'pointer', fontWeight: active ? 600 : 400,
                      }}
                    >
                      {s.label}
                    </button>
                  );
                })}
              </div>
            ))}
            {visibleSections.length === 0 && (
              <div style={{ padding: sp(14), fontSize: 10.5, color: 'var(--text-faint)' }}>No settings match.</div>
            )}
          </div>

          {/* Section content */}
          <div style={{ flex: 1, overflowY: 'auto', padding: sp('16px 22px 22px'), display: 'flex', flexDirection: 'column' }}>
            {activeSection && activeSection.render(config, onSend)}
          </div>
        </div>
      </div>
    </div>
  );
}
