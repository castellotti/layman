/**
 * The compact model `<select>`: the configured provider's models (`useModels`), plus the current
 * value when the list lacks it (a model typed in Settings, or one the provider no longer lists).
 * With `defaultLabel`, an empty value is an option of its own: "the default" (Settings → Models).
 */
import React from 'react';
import { useModels } from '../../hooks/useModels.js';
import { rad, sp } from '../../lib/density.js';

export function ModelPicker({ value, onChange, title, label, defaultLabel, maxWidth = 100 }: {
  value: string;
  onChange: (model: string) => void;
  title?: string;
  /** The accessible name, when no visible label names the picker. */
  label?: string;
  /** The words for the empty value; without it there is no empty option. */
  defaultLabel?: string;
  maxWidth?: number;
}) {
  const { models } = useModels();
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      title={title}
      aria-label={label}
      style={{
        maxWidth, padding: sp('2px 4px'), fontSize: 10,
        fontFamily: 'var(--font-mono)', background: 'var(--bg-card)',
        border: 'var(--stroke) solid var(--border-strong)', borderRadius: rad(4),
        color: 'var(--text-body)', outline: 'none', cursor: 'pointer',
      }}
    >
      {defaultLabel !== undefined && <option value="">{defaultLabel}</option>}
      {value && !models.includes(value) && <option value={value}>{value}</option>}
      {models.map((m) => <option key={m} value={m}>{m}</option>)}
    </select>
  );
}
