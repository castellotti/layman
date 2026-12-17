import React from 'react';
import { extensionOf, type ExtensionCall } from '../../lib/extension.js';
import { useSessionStore } from '../../stores/sessionStore.js';
import { tokenColor } from '../../lib/tokens.js';
import { sp, rad } from '../../lib/density.js';

const NAMES: Record<ExtensionCall['extension'], string> = { silica: 'Silica' };
const VIA: Record<ExtensionCall['via'], string> = { mcp: 'an MCP tool', tool: 'a tool', shell: 'a shell command (read from the command line)' };

/**
 * The extension a call belongs to (`extensionOf`, read from its name and input, never stored), shown
 * only while that extension is on: today Silica (`silica.enabled`). Its tip names the action and how
 * it was called, never the call's content (the row already shows that).
 */
export function ExtensionChip({ toolName, toolInput }: { toolName?: string; toolInput?: unknown }) {
  const silica = useSessionStore((s) => s.config?.silica?.enabled === true);
  if (!silica || !toolName) return null;
  const call = extensionOf(toolName, toolInput);
  if (!call) return null;
  const name = NAMES[call.extension];
  return (
    <span data-extension-chip={call.extension} title={`${name} ${call.action}, through ${VIA[call.via]}`} style={{
      fontFamily: 'var(--font-mono)', fontSize: 9, lineHeight: 1.4, flexShrink: 0, whiteSpace: 'nowrap',
      padding: sp('0 5px'), borderRadius: rad(3), color: 'var(--info)',
      background: tokenColor('info', '14%'), border: `var(--stroke) solid ${tokenColor('info', '35%')}`,
    }}>
      {name}
    </span>
  );
}
