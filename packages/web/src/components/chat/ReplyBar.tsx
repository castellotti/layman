/**
 * A one-line question box with its button: Investigation's "Ask a question" and the Knowledge tab's
 * follow-up. The text is cleared once it is sent (once it is accepted, for an `onSubmit` that says). A `disabledReason` disables both and says why
 * (as the field's tooltip); `leading` goes before the field (a `ModelPicker`). Not printed.
 */
import React, { useState } from 'react';

export function ReplyBar({ onSubmit, isLoading = false, placeholder, buttonLabel = 'Ask', disabledReason = null, leading, label }: {
  /** A promise of false (the request was refused) keeps the text, so it can be sent again. */
  onSubmit: (text: string) => void | Promise<boolean>;
  isLoading?: boolean;
  placeholder: string;
  buttonLabel?: string;
  disabledReason?: string | null;
  leading?: React.ReactNode;
  /** The field's accessible name, when the placeholder is not enough. */
  label?: string;
}) {
  const [text, setText] = useState('');
  const disabled = isLoading || disabledReason !== null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    const sent = onSubmit(trimmed);
    if (sent instanceof Promise) void sent.then((ok) => { if (ok) setText((t) => (t === text ? '' : t)); });
    else setText('');
  };

  return (
    <form onSubmit={submit} className="flex gap-2" data-print-hide="">
      {leading && <div className="flex items-center shrink-0">{leading}</div>}
      <input
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        disabled={disabled}
        title={disabledReason ?? undefined}
        className="flex-1 min-w-0 px-3 py-2 text-xs bg-bg border border-border-strong rounded-md text-text placeholder-text-faint focus:outline-none focus:border-accent disabled:opacity-50"
      />
      <button
        type="submit"
        disabled={!text.trim() || disabled}
        title={disabledReason ?? undefined}
        className="px-3 py-2 text-xs font-medium bg-bg-pill border border-border-strong rounded-md text-text hover:bg-border-strong disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        {isLoading ? '...' : buttonLabel}
      </button>
    </form>
  );
}
