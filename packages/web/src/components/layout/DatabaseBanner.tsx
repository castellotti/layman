import { useDbHealth, dismissDbHealth } from '../../hooks/useDbHealth.js';
import { dbHealthWords, showDbBanner } from '../../lib/db-health.js';
import { tokenColor } from '../../lib/tokens.js';
import { sp, rad } from '../../lib/density.js';
import { openRecoverDialog } from '../recovery/RecoverDialog.js';

/** Says that the database was repaired, or that it needs the user, until closed. */
export function DatabaseBanner() {
  const health = useDbHealth((s) => s.health);
  if (!showDbBanner(health)) return null;
  const { tone, title, text } = dbHealthWords(health);

  return (
    <div
      data-print-hide
      role={health.state === 'damaged' ? 'alert' : 'status'}
      style={{
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: sp(12),
        padding: sp('8px 16px'),
        background: tokenColor(tone, '8%'),
        borderBottom: `var(--stroke) solid ${tokenColor(tone, '20%')}`,
        fontSize: 12, lineHeight: 1.5, fontFamily: 'var(--font-ui)', color: 'var(--text)',
        flexShrink: 0,
      }}
    >
      <div style={{ minWidth: 0 }}>
        <strong style={{ fontWeight: 600, color: `var(--${tone})` }}>{title}.</strong> {text}
        {health.backup && <> A copy from before is at <code style={{ overflowWrap: 'anywhere' }}>{health.backup}</code>.</>}
      </div>
      {health.state === 'damaged' && (
        <button
          onClick={openRecoverDialog}
          style={{ flexShrink: 0, marginLeft: 'auto', padding: sp('3px 10px'), fontSize: 11, fontWeight: 500, borderRadius: rad(5), cursor: 'pointer', background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', color: 'var(--text)' }}
        >
          Recover…
        </button>
      )}
      <button
        onClick={() => void dismissDbHealth(health).catch(() => {})}
        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: sp(4), fontSize: 14, lineHeight: 1 }}
        title="Dismiss"
        aria-label="Dismiss"
      >
        ✕
      </button>
    </div>
  );
}
