/**
 * The Sessions chooser's **In folder** field: suggests every folder the recorded sessions ran in and
 * each ancestor (`folderTree`, in the store's `~/…` form), with its count, sorted by path. Typing
 * filters the suggestions; only a folder chosen from them filters the rows (`underFolder`, on whole
 * segments). The ✕ clears it. The suggestions float over the rows, so opening and closing them never
 * moves a button under the pointer, and open on a click, typing or ↓, never on focus alone (choosing
 * one gives focus back to the field). A folder is a way to choose sessions, not a scope of its own: Use these
 * still applies session ids.
 */
import React, { useMemo, useRef, useState } from 'react';
import { folderForEnter, folderMatches, type FolderCount } from '../../lib/knowledge-chooser.js';
import { buttonStyle, moveFocusIn } from './kui.js';
import { rad, sp } from '../../lib/density.js';

/** Suggestions drawn at once; typing narrows the rest. */
const MAX_SUGGESTIONS = 100;

/** A line under the suggestions (none match, or more than are drawn). */
const NOTE: React.CSSProperties = { fontSize: 11, color: 'var(--text-faint)', padding: sp('5px 8px') };

export function FolderField({ folders, folder, onChange }: {
  folders: FolderCount[];
  /** The folder chosen, or null. */
  folder: string | null;
  onChange: (folder: string | null) => void;
}) {
  const [text, setText] = useState(folder ?? '');
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  // The chosen folder's own text shows every suggestion: reopening is for choosing another.
  const matches = useMemo(() => folderMatches(folders, text === folder ? '' : text), [folders, text, folder]);

  const choose = (f: string | null) => {
    setText(f ?? '');
    setOpen(false);
    onChange(f);
    input.current?.focus();
  };

  return (
    <div style={{ marginBottom: sp(6), position: 'relative' }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false); }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: sp(6) }}>
        <label htmlFor="knowledge-folder" style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>In folder</label>
        <input id="knowledge-folder" ref={input} type="text" value={text} placeholder="Any folder" autoComplete="off" spellCheck={false}
          role="combobox" aria-expanded={open} aria-controls="knowledge-folder-list" aria-autocomplete="list"
          onClick={() => setOpen(true)}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
            // Typing is choosing anew: the rows stop following the old folder until one is chosen.
            if (folder !== null) onChange(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { if (open) moveFocusIn(list.current, 'button', e); else { e.preventDefault(); setOpen(true); } return; }
            if (e.key === 'Enter') {
              // Only what was typed since the last choice: Enter on the chosen folder or an empty field changes nothing.
              e.preventDefault();
              const f = text === folder ? null : folderForEnter(folders, text);
              if (f !== null) choose(f);
              return;
            }
            // Escape closes the suggestions first, then (on a second press) the chooser.
            if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); }
          }}
          style={{
            flex: 1, minWidth: 0, padding: sp('5px 10px'), fontSize: 11, fontFamily: 'var(--font-mono)', background: 'var(--bg-card)',
            border: `var(--stroke) solid ${folder !== null ? 'var(--accent)' : 'var(--border-strong)'}`, borderRadius: rad(6),
            color: 'var(--text)', outline: 'none', boxSizing: 'border-box',
          }} />
        {(folder !== null || text !== '') && (
          <button type="button" aria-label="Any folder" title="Any folder" onClick={() => choose(null)}
            style={{ ...buttonStyle('ghost'), height: 24, padding: sp('0 6px') }}>✕</button>
        )}
      </div>
      {open && (
        // A press here keeps focus where it is: Safari and Firefox on macOS do not focus a clicked button, so
        // focus would go to the page, the field's blur would close the list, and the click would never land.
        <div onMouseDown={(e) => e.preventDefault()} style={{
          position: 'absolute', left: 0, right: 0, top: '100%', zIndex: 1, maxHeight: 220, overflowY: 'auto', marginTop: sp(4),
          border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(6), background: 'var(--bg-card)',
          boxShadow: '0 6px 18px rgba(0, 0, 0, 0.35)',
        }}>
          <div ref={list} id="knowledge-folder-list" role="listbox" aria-label="Folders" data-own-arrows=""
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); input.current?.focus(); return; }
              // Up from the first suggestion goes back to the field.
              if (e.key === 'ArrowUp' && document.activeElement === list.current?.querySelector('button')) {
                e.preventDefault(); input.current?.focus(); return;
              }
              moveFocusIn(list.current, 'button', e);
            }}>
            {matches.slice(0, MAX_SUGGESTIONS).map((f) => (
              <button key={f.folder} type="button" role="option" aria-selected={f.folder === folder} onClick={() => choose(f.folder)} style={{
                display: 'flex', width: '100%', gap: sp(8), alignItems: 'baseline', textAlign: 'left', padding: sp('3px 8px'), cursor: 'pointer',
                background: f.folder === folder ? 'var(--bg-selected)' : 'transparent', border: 'none', color: 'var(--text)',
              }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5, fontFamily: 'var(--font-mono)' }}>{f.folder}</span>
                <span style={{ flexShrink: 0, fontSize: 10.5, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>
                  {f.sessions.toLocaleString('en-US')}
                </span>
              </button>
            ))}
          </div>
          {/* Outside the listbox, which holds options only. */}
          {matches.length === 0 && (
            <div style={NOTE}>{folders.length ? 'No folder matches.' : 'No folder is recorded.'}</div>
          )}
          {matches.length > MAX_SUGGESTIONS && (
            <div style={NOTE}>
              {(matches.length - MAX_SUGGESTIONS).toLocaleString('en-US')} more: type to narrow them.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
