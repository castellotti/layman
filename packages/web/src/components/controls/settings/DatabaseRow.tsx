import { useState } from 'react';
import { useDbHealth, checkDatabase } from '../../../hooks/useDbHealth.js';
import { dbHealthWords } from '../../../lib/db-health.js';
import { sp, rad } from '../../../lib/density.js';
import { openRecoverDialog } from '../../recovery/RecoverDialog.js';
import { CustomRow, ROW_BUTTON } from './primitives.js';

const FAINT = { fontSize: 10.5, color: 'var(--text-faint)', lineHeight: 1.5 } as const;

/** The database's last check, with what it found, and a check on demand. */
export function DatabaseRow() {
  const health = useDbHealth((s) => s.health);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const words = health && dbHealthWords(health);

  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      await checkDatabase();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <CustomRow>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 12, color: 'var(--text)' }}>Database check</span>
        <button
          onClick={() => void check()}
          disabled={checking}
          style={{ padding: sp('4px 10px'), fontSize: 10.5, fontWeight: 500, borderRadius: rad(5), background: 'var(--bg-card)', border: 'var(--stroke) solid var(--border-strong)', color: 'var(--text)', cursor: 'pointer', opacity: checking ? 0.5 : 1 }}
        >
          {checking ? 'Checking…' : 'Check now'}
        </button>
      </div>
      <span style={FAINT}>
        Runs once a day at startup, and whenever the database reports damage. Damaged indexes are rebuilt after a copy is made; anything else is left for you to decide. Layman pauses for a few seconds while it runs.
      </span>
      {health && words && (
        <span style={{ ...FAINT, overflowWrap: 'anywhere' }}>
          <span style={{ color: `var(--${words.tone})` }}>{words.title}</span>
          {health.checkedAt !== null && <> · checked {new Date(health.checkedAt).toLocaleString()}</>}
          {words.text && <><br />{words.text}</>}
          {health.indexes.length > 0 && <><br />Rebuilt: <code>{health.indexes.join(', ')}</code></>}
          {health.state === 'damaged' && health.problems.length > 0 && <><br />Found: <code>{health.problems.slice(0, 3).join('; ')}</code></>}
          {health.backup && <><br />Copy from before: <code>{health.backup}</code></>}
        </span>
      )}
      {health?.state === 'damaged' && <button onClick={openRecoverDialog} style={{ ...ROW_BUTTON, alignSelf: 'flex-start' }}>Recover…</button>}
      {error && <span role="alert" style={{ ...FAINT, color: 'var(--error)' }}>The check failed: {error}</span>}
    </CustomRow>
  );
}
