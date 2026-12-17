import React, { useMemo } from 'react';
import { useSessionStore } from '../../stores/sessionStore.js';
import { EVENT_KIND_COLOR, kindLabel, eventDetail, eventHeading } from '../../lib/event-styles.js';
import { tokenColor } from '../../lib/tokens.js';
import { formatTime } from '../../lib/format.js';
import { EventDetailBody, EventActions } from '../events/EventCard.js';
import type { TimelineEvent } from '../../lib/types.js';
import { safeLabel } from '../../lib/station.js';
import { rowStation, STATION_STYLE } from '../../lib/station-style.js';
import { useStationSetup } from '../../hooks/useStationSetup.js';
import { StationGlyph } from '../activity/StationGlyph.js';
import type { ClientMessage } from '../../lib/ws-protocol.js';
import { sp, rad } from '../../lib/density.js';
import type { SubagentLane } from '../../lib/subagent-lanes.js';
import { SubagentChip } from '../shared/SubagentChip.js';
import { ExtensionChip } from '../shared/ExtensionChip.js';

interface LogRowProps {
  event: TimelineEvent;
  index: number;
  hasDetail: boolean;
  isExpanded: boolean;
  isSelected?: boolean;
  onSelect: (eventId: string) => void;
  onCaretToggle: (eventId: string) => void;
  onSend: (msg: ClientMessage) => void;
  /** The subagent this row belongs to (`subagentLanes`), if any: shaded, barred and chipped in its colour. */
  lane?: SubagentLane;
  /** Logs is showing only this row's subagent. */
  laneActive?: boolean;
  /** The chip was clicked: show only this subagent's rows, or all again. */
  onLaneClick?: (subagentId: string) => void;
}

export const LogRow = React.memo(function LogRow({ event, index, hasDetail, isExpanded, isSelected, onSelect, onCaretToggle, onSend, lane, laneActive, onLaneClick }: LogRowProps) {
  // The body is tinted, and its left rule coloured, by the real highlight (the
  // prompt–response pair kept in Prompts), the one its Highlight button sets and the minimap marks.
  const highlighted = useSessionStore((s) => s.highlightedEventIds.has(event.id));

  const setup = useStationSetup();
  // The tooltip names the call without its content (the row itself already shows the content).
  const { station, stationTitle } = useMemo(() => {
    const st = rowStation(event, setup);
    if (!st) return { station: undefined, stationTitle: undefined };
    const name = STATION_STYLE[st].label;
    const { toolName, toolInput } = event.data;
    return { station: st, stationTitle: toolName ? `${name} · ${safeLabel(toolName, toolInput as Record<string, unknown> | undefined, setup)}` : name };
  }, [event, setup]);

  const color = tokenColor(EVENT_KIND_COLOR[event.type] ?? 'text-muted');
  const expanded = hasDetail && isExpanded;
  // A subagent's row rests on the agent shade with a bar in its own colour, as in a Dashboard pane.
  const rest = lane ? tokenColor('agent', '8%') : 'transparent';
  const shadows = [
    isSelected && 'inset 0 0 0 1px var(--accent)',
    lane && `inset 3px 0 0 ${tokenColor(lane.token, '80%')}`,
  ].filter(Boolean).join(', ');
  const subagentId = event.data.subagentId;

  return (
    <div data-event-card data-event-id={event.id}>
      <div
        onClick={() => hasDetail && onSelect(event.id)}
        style={{
          display: 'flex', alignItems: 'center', flexWrap: expanded ? 'wrap' : 'nowrap', gap: sp(6), padding: sp('3px 8px'), margin: sp('0 8px'),
          borderRadius: rad(4), cursor: hasDetail ? 'pointer' : 'default',
          background: expanded ? 'var(--bg-selected)' : rest,
          boxShadow: shadows || 'none',
        }}
        onMouseEnter={(e) => { if (!expanded) (e.currentTarget as HTMLElement).style.background = 'var(--bg-card)'; }}
        onMouseLeave={(e) => { if (!expanded) (e.currentTarget as HTMLElement).style.background = rest; }}
      >
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, color: 'var(--text-faint)', width: 34, textAlign: 'right', flexShrink: 0 }}>
          #{index + 1}
        </span>
        <span
          onClick={(e) => { e.stopPropagation(); if (hasDetail) onCaretToggle(event.id); }}
          title={hasDetail ? 'Expand/collapse just this row' : undefined}
          style={{ width: 12, flexShrink: 0, fontSize: 8, color: 'var(--text-faint)', textAlign: 'center', cursor: hasDetail ? 'pointer' : 'default' }}
        >
          {hasDetail ? (expanded ? '▾' : '▸') : ''}
        </span>
        <span data-station={station} style={{ width: 12, flexShrink: 0 }}>
          {station && <StationGlyph station={station} title={stationTitle} />}
        </span>
        <span style={{ fontFamily: 'var(--font-ui)', fontSize: 10, fontWeight: 500, color, flexShrink: 0, minWidth: 68 }}>
          {kindLabel(event.type)}
        </span>
        {lane && subagentId && (
          <SubagentChip lane={lane} active={laneActive} onClick={onLaneClick ? () => onLaneClick(subagentId) : undefined} />
        )}
        {station && <ExtensionChip toolName={event.data.toolName} toolInput={event.data.toolInput} />}
        <span style={{
          fontFamily: 'var(--font-mono)', fontSize: 10, flex: 1, minWidth: expanded ? 120 : 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          color: expanded ? 'var(--text)' : 'var(--text-body)', fontWeight: expanded ? 500 : undefined,
        }}>
          {expanded ? eventHeading(event) : eventDetail(event)}
        </span>
        {expanded && <EventActions event={event} />}
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, color: 'var(--text-faint)', flexShrink: 0 }}>
          {formatTime(event.timestamp)}
        </span>
      </div>

      {expanded && (
        <div
          style={{
            margin: sp('1px 8px 6px 52px'),
            paddingLeft: sp(10),
            borderLeft: `2px solid ${highlighted ? 'var(--warn)' : color}`,
            background: highlighted ? tokenColor('warn', '6%') : 'transparent',
            minWidth: 0,
            animation: 'fadeIn 0.15s ease',
          }}
        >
          <EventDetailBody event={event} onSend={onSend} />
        </div>
      )}
    </div>
  );
});
