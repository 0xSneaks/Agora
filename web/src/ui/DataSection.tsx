// Export / import / erase, selective export, auto-backup, key lock. Licensed under GPL-3.0.
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  AGORA_KEY_WARNING, AUTO_BACKUP_KEEP, createAutoBackup, deleteAutoBackup, exportAll, exportSelected,
  importAny, listAutoBackups, restoreAutoBackup, type AutoBackupInfo, type ImportResult,
} from '../core/backup';
import { reloadAll } from '../core/chat';
import { clear, getAll } from '../core/db';
import {
  enrollPasskeyUnlock, lockEnabled, passkeyStatus, refreshAutoLockTimer, removePasskeyUnlock,
  unlockWithPasskey, type PasskeyStatus,
} from '../core/secrets';
import { settingsStore, updateSettings } from '../core/settings';
import { useStore } from '../core/store';
import { applyTheme } from '../core/theme';
import type { Conversation } from '../core/types';
import { toast } from './toast';

async function shareOrDownload(name: string, text: string) {
  const file = new File([text], name, { type: 'application/json' });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: name });
      return;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** ZIP local-file / empty-archive / spanned signatures (.agora is a ZIP). */
function isZipBytes(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b &&
    ((b[2] === 0x03 && b[3] === 0x04) || (b[2] === 0x05 && b[3] === 0x06) || (b[2] === 0x07 && b[3] === 0x08));
}

const fmtWhen = (t: number) => new Date(t).toLocaleString();
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function DataSection() {
  const input = useRef<HTMLInputElement>(null);
  const settings = useStore(settingsStore);
  const [busy, setBusy] = useState(false);
  // A picked .agora/.zip waiting on the key-warning choice. Nothing is imported
  // (and no import flags are set) until the user picks one of the dialog buttons.
  const [pendingZip, setPendingZip] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [includeMemory, setIncludeMemory] = useState(false);
  const [includeSettings, setIncludeSettings] = useState(false);
  const [backups, setBackups] = useState<AutoBackupInfo[]>([]);
  const [passkey, setPasskey] = useState<PasskeyStatus | null>(null);
  const [lockOn, setLockOn] = useState<boolean | null>(null);
  const [passInput, setPassInput] = useState('');
  const [passBusy, setPassBusy] = useState(false);

  const refresh = async () => {
    const [all, snaps, status, locked] = await Promise.all([
      getAll<Conversation>('conversations'), listAutoBackups(), passkeyStatus(), lockEnabled(),
    ]);
    setConvs(all.sort((a, b) => b.updatedAt - a.updatedAt));
    setBackups(snaps);
    setPasskey(status);
    setLockOn(locked);
  };
  useEffect(() => { void refresh().catch(() => undefined); }, []);

  const finish = async (r: ImportResult) => {
    await reloadAll();
    // Imported settings may carry a different theme; re-apply it right away.
    applyTheme(settingsStore.get().theme);
    const parts = [`Imported ${r.conversations} chat${r.conversations === 1 ? '' : 's'}`];
    if (r.keysImported) parts.push(`${r.keysImported} API key${r.keysImported === 1 ? '' : 's'} imported`);
    if (r.keysSkipped) parts.push(`${r.keysSkipped} API key${r.keysSkipped === 1 ? '' : 's'} skipped`);
    if (r.warnings?.length) parts.push(r.warnings[0]);
    toast(parts.join(' · '), r.warnings?.length ? 6000 : 3500);
    await refresh().catch(() => undefined);
  };

  const runImport = async (bytes: Uint8Array, includeKeys: boolean) => {
    setBusy(true);
    try {
      // Both flags are set only here, after the explicit "including keys" confirm.
      const r = await importAny(bytes, includeKeys
        ? { importKeys: true, keysWarningAcknowledged: true }
        : {});
      await finish(r);
    } catch (err) {
      toast((err as Error).message, 5000);
    } finally {
      setBusy(false);
      setPendingZip(null);
    }
  };

  const selectedIds = convs.filter((c) => selected[c.id]).map((c) => c.id);

  return (
    <div>
      <div class="btn-row">
        <button class="btn" data-testid="export" onClick={async () => {
          const data = await exportAll();
          await shareOrDownload(`0x-sneaky-alpha-chats-${data.exportedAt.slice(0, 10)}.json`, JSON.stringify(data, null, 2));
        }}>Export chats</button>
        <button class="btn" data-testid="import" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? 'Importing…' : 'Import chats'}
        </button>
        <input ref={input} type="file" accept="application/json,.json,.agora,.zip,application/zip" style={{ display: 'none' }} data-testid="import-file" onChange={async (e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          (e.target as HTMLInputElement).value = '';
          if (!f) return;
          try {
            const bytes = new Uint8Array(await f.arrayBuffer());
            if (isZipBytes(bytes)) setPendingZip({ name: f.name, bytes });
            else await runImport(bytes, false);
          } catch (err) {
            toast((err as Error).message, 5000);
          }
        }} />
      </div>
      <p class="subtle">Exports include chats, branches and memory. API keys are never exported. Import accepts this app's JSON export, Android .agora / .zip backups, and ChatGPT / Claude exports (conversations.json).</p>

      <h3>Selective export</h3>
      {convs.length === 0
        ? <p class="subtle">No chats on this device yet.</p>
        : (
          <>
            <div style={{ maxHeight: 240, overflowY: 'auto' }} data-testid="selective-export-list">
              {convs.map((c) => (
                <label class="check" key={c.id}>
                  <input type="checkbox" data-testid={`export-conv-${c.id}`} checked={!!selected[c.id]}
                    onChange={(e) => setSelected((s) => ({ ...s, [c.id]: (e.target as HTMLInputElement).checked }))} />
                  <span>{c.title || 'Untitled chat'} <span class="subtle">· {fmtWhen(c.updatedAt)}</span></span>
                </label>
              ))}
            </div>
            <label class="check">
              <input type="checkbox" data-testid="export-include-memory" checked={includeMemory}
                onChange={(e) => setIncludeMemory((e.target as HTMLInputElement).checked)} />
              Include memory
            </label>
            <label class="check">
              <input type="checkbox" data-testid="export-include-settings" checked={includeSettings}
                onChange={(e) => setIncludeSettings((e.target as HTMLInputElement).checked)} />
              Include settings (never API keys)
            </label>
            <div class="btn-row">
              <button class="btn" data-testid="selective-select-all"
                onClick={() => setSelected(Object.fromEntries(convs.map((c) => [c.id, true])))}>Select all</button>
              <button class="btn" data-testid="selective-select-none" onClick={() => setSelected({})}>Select none</button>
              <button class="btn primary" data-testid="selective-export" disabled={selectedIds.length === 0}
                onClick={async () => {
                  const data = await exportSelected(selectedIds, { includeMemory, includeSettings });
                  await shareOrDownload(`0x-sneaky-alpha-selected-${data.exportedAt.slice(0, 10)}.json`, JSON.stringify(data, null, 2));
                }}>Export {selectedIds.length} selected</button>
            </div>
          </>
        )}

      <h3>Auto-backup</h3>
      <label class="check">
        <input type="checkbox" data-testid="auto-backup-toggle" checked={settings.autoBackupEnabled}
          onChange={(e) => updateSettings({ autoBackupEnabled: (e.target as HTMLInputElement).checked })} />
        Automatically snapshot chats, memory and settings (never API keys)
      </label>
      <label class="field">
        <span>Backup interval</span>
        <select class="select" data-testid="auto-backup-interval" disabled={!settings.autoBackupEnabled}
          value={String(settings.autoBackupIntervalHours)}
          onChange={(e) => updateSettings({ autoBackupIntervalHours: Number((e.target as HTMLSelectElement).value) })}>
          <option value="1">Every hour</option>
          <option value="6">Every 6 hours</option>
          <option value="12">Every 12 hours</option>
          <option value="24">Every day</option>
          <option value="72">Every 3 days</option>
          <option value="168">Every week</option>
          <option value="720">Every 30 days</option>
          {![1, 6, 12, 24, 72, 168, 720].includes(settings.autoBackupIntervalHours) && (
            <option value={String(settings.autoBackupIntervalHours)}>Every {settings.autoBackupIntervalHours} hours</option>
          )}
        </select>
      </label>
      <p class="subtle">
        Snapshots are kept on this device in the app's own storage (newest {AUTO_BACKUP_KEEP}), taken when
        the app opens or a message is sent and the interval has elapsed. That guards against accidental
        deletion in the app — not against losing the phone or the browser clearing site data. Export a
        file above for an off-device copy.
      </p>
      <div class="btn-row">
        <button class="btn" data-testid="auto-backup-now" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            await createAutoBackup({ reason: 'manual' });
            await refresh();
            toast('Backup snapshot saved');
          } catch (err) {
            toast((err as Error).message, 5000);
          } finally {
            setBusy(false);
          }
        }}>Back up now</button>
      </div>
      {backups.length === 0
        ? <p class="subtle">No auto-backup snapshots yet.</p>
        : backups.map((b) => (
          <div class="row" key={b.id} data-testid={`auto-backup-${b.id}`}>
            <span class="grow">
              {fmtWhen(b.createdAt)}
              <span class="subtle"> · {b.conversations} chat{b.conversations === 1 ? '' : 's'} · {b.messages} messages · {fmtBytes(b.bytes)} · {b.reason}</span>
            </span>
            <button class="btn" data-testid={`auto-backup-restore-${b.id}`} disabled={busy} onClick={async () => {
              if (!confirm(`Restore the ${fmtWhen(b.createdAt)} snapshot? Its chats are added as copies; nothing current is deleted.`)) return;
              setBusy(true);
              try {
                await finish(await restoreAutoBackup(b.id));
              } catch (err) {
                toast((err as Error).message, 5000);
              } finally {
                setBusy(false);
              }
            }}>Restore</button>
            <button class="btn danger" data-testid={`auto-backup-delete-${b.id}`} disabled={busy} onClick={async () => {
              if (!confirm(`Delete the ${fmtWhen(b.createdAt)} snapshot?`)) return;
              await deleteAutoBackup(b.id);
              await refresh().catch(() => undefined);
              toast('Snapshot deleted');
            }}>Delete</button>
          </div>
        ))}

      <h3>Key lock</h3>
      <label class="field">
        <span>Auto-lock keys after inactivity (passphrase lock only)</span>
        <select class="select" data-testid="auto-lock-select" value={String(settings.autoLockTimeoutMinutes)}
          onChange={async (e) => {
            await updateSettings({ autoLockTimeoutMinutes: Number((e.target as HTMLSelectElement).value) });
            await refreshAutoLockTimer();
          }}>
          <option value="0">Never</option>
          <option value="1">1 minute</option>
          <option value="5">5 minutes</option>
          <option value="15">15 minutes</option>
          <option value="30">30 minutes</option>
          <option value="60">1 hour</option>
          {![0, 1, 5, 15, 30, 60].includes(settings.autoLockTimeoutMinutes) && (
            <option value={String(settings.autoLockTimeoutMinutes)}>{settings.autoLockTimeoutMinutes} minutes</option>
          )}
        </select>
      </label>
      {passkey && !passkey.supported && <p class="subtle">{passkey.reason}</p>}
      {passkey?.supported && lockOn === false && (
        <p class="subtle">Passkey unlock (Face ID / Touch ID) needs a passphrase first — set one under Security below. The passphrase stays your recovery unlock if the passkey is ever lost.</p>
      )}
      {passkey?.supported && lockOn && (
        <>
          <p class="subtle">
            {passkey.enrolled
              ? 'Passkey unlock is enrolled on this device. Your passphrase still works as the recovery unlock.'
              : 'Enroll a passkey to unlock keys with Face ID / Touch ID instead of typing your passphrase. You may be prompted twice. If this browser or passkey does not support the PRF extension, enrollment fails honestly and the passphrase keeps working.'}
          </p>
          <input class="input" type="password" autocomplete="current-password" data-testid="passkey-pass"
            placeholder="Passphrase (to enroll)" value={passInput}
            onInput={(e) => setPassInput((e.target as HTMLInputElement).value)} />
          <div class="btn-row" style={{ marginTop: 8 }}>
            <button class="btn" data-testid="passkey-enroll" disabled={passBusy || !passInput} onClick={async () => {
              setPassBusy(true);
              try {
                await enrollPasskeyUnlock(passInput);
                toast('Passkey unlock enrolled');
              } catch (err) {
                toast((err as Error).message, 6000);
              } finally {
                setPassInput('');
                setPassBusy(false);
                await refresh().catch(() => undefined);
              }
            }}>{passkey.enrolled ? 'Re-enroll passkey' : 'Enroll passkey'}</button>
            {passkey.enrolled && (
              <>
                <button class="btn" data-testid="passkey-unlock" disabled={passBusy} onClick={async () => {
                  setPassBusy(true);
                  try {
                    toast(await unlockWithPasskey() ? 'Keys unlocked with passkey' : 'Passphrase changed since enrollment — re-enroll the passkey', 5000);
                  } catch (err) {
                    toast((err as Error).message, 6000);
                  } finally {
                    setPassBusy(false);
                  }
                }}>Unlock with passkey</button>
                <button class="btn danger" data-testid="passkey-remove" disabled={passBusy} onClick={async () => {
                  await removePasskeyUnlock();
                  await refresh().catch(() => undefined);
                  toast('Passkey unlock removed (delete the passkey itself in system settings)');
                }}>Remove passkey</button>
              </>
            )}
          </div>
        </>
      )}

      <button class="btn danger" onClick={async () => {
        if (!confirm('Delete all chats and memory on this device? Keys and settings are kept.')) return;
        await clear('conversations'); await clear('messages'); await clear('memory');
        await reloadAll();
        await refresh().catch(() => undefined);
        toast('All chats deleted');
      }}>Delete all chats</button>

      {pendingZip && (
        <>
          <div class="scrim dialog-scrim" onClick={() => !busy && setPendingZip(null)} />
          <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="import-keys-title" data-testid="import-keys-dialog">
            <h2 id="import-keys-title">Import “{pendingZip.name}”?</h2>
            <p class="subtle">{AGORA_KEY_WARNING}</p>
            <p class="subtle">Chats, memory and settings import either way. API keys are imported only if you choose “Import including keys”.</p>
            <div class="dialog-actions import-actions">
              <button type="button" class="btn" data-testid="import-cancel" disabled={busy}
                onClick={() => setPendingZip(null)}>Cancel</button>
              <button type="button" class="btn" data-testid="import-without-keys" disabled={busy}
                onClick={() => runImport(pendingZip.bytes, false)}>Import without keys</button>
              <button type="button" class="btn primary" data-testid="import-with-keys" disabled={busy}
                onClick={() => runImport(pendingZip.bytes, true)}>Import including keys</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
