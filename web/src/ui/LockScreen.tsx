// Passphrase prompt shown at launch when keys are encrypted. Licensed under GPL-3.0.
import { useEffect, useState } from 'preact/hooks';
import { eraseSecrets, passkeyEnrolled, unlock, unlockWithPasskey } from '../core/secrets';

export function LockScreen({ onUnlocked }: { onUnlocked: () => void }) {
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [hasPasskey, setHasPasskey] = useState(false);
  useEffect(() => { passkeyEnrolled().then(setHasPasskey).catch(() => {}); }, []);
  return (
    <form class="lock" data-testid="lock-screen" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      setErr('');
      if (await unlock(pass)) onUnlocked(); else setErr('Wrong passphrase');
      setBusy(false);
    }}>
      <h2>🔒 0x Sneaky Alpha is locked</h2>
      <p class="subtle">Enter your passphrase to unlock your API keys.</p>
      <input class="input" type="password" autocomplete="current-password" data-testid="unlock-pass" value={pass} onInput={(e) => setPass((e.target as HTMLInputElement).value)} />
      {err && <p class="err" style={{ color: 'var(--danger)' }}>{err}</p>}
      <div class="btn-row" style={{ justifyContent: 'center', marginTop: 10 }}>
        <button class="btn primary" type="submit" data-testid="unlock" disabled={busy || !pass}>{busy ? 'Unlocking…' : 'Unlock'}</button>
        {hasPasskey && <button type="button" class="btn" data-testid="unlock-passkey" disabled={busy} onClick={async () => {
          setBusy(true); setErr('');
          try { if (await unlockWithPasskey()) onUnlocked(); else setErr('Passkey unlock failed — use passphrase'); }
          catch (e) { setErr(e instanceof Error ? e.message : 'Passkey unlock failed — use passphrase'); }
          setBusy(false);
        }}>Unlock with passkey</button>}
      </div>
      <p style={{ marginTop: 30 }}>
        <button type="button" class="btn danger" onClick={async () => {
          if (confirm('Erase all saved API keys? Your chats are kept.')) { await eraseSecrets(); onUnlocked(); }
        }}>Forgot passphrase? Erase keys</button>
      </p>
    </form>
  );
}
