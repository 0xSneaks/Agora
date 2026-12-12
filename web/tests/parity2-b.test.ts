// Lane B parity: auto-backup, selective export, passkey/auto-lock secret storage.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { DB_NAME, getAll, kv, put, resetDbConnection } from '../src/core/db';
import {
  AUTO_BACKUP_KEEP, createAutoBackup, deleteAutoBackup, exportSelected, isAutoBackupDue,
  listAutoBackups, maybeRunAutoBackup, restoreAutoBackup, sanitizeSettings,
} from '../src/core/backup';
import * as secrets from '../src/core/secrets';
import { DEFAULT_SETTINGS, settingsStore } from '../src/core/settings';
import { DataSection } from '../src/ui/DataSection';
import type { Conversation, Message } from '../src/core/types';

const SECRET = 'sk-parity2-must-not-export-123456';
const PASS = 'correct horse battery';

beforeEach(async () => {
  secrets.lockNow();
  settingsStore.set({ ...DEFAULT_SETTINGS });
  resetDbConnection();
  await new Promise((r) => { const d = indexedDB.deleteDatabase(DB_NAME); d.onsuccess = d.onerror = r; });
});

afterEach(() => {
  secrets.lockNow();
  vi.unstubAllGlobals();
});

const conv = (id: string, title: string, t: number): Conversation =>
  ({ id, title, createdAt: t, updatedAt: t, selected: {} });
const msg = (id: string, convId: string, t: number): Message =>
  ({ id, convId, parentId: null, role: 'user', text: id, parts: [], createdAt: t, status: 'done' });

async function seedTwoChats() {
  await put('conversations', conv('c1', 'One', 1));
  await put('conversations', conv('c2', 'Two', 2));
  await put('messages', msg('m1', 'c1', 1));
  await put('messages', msg('m2', 'c2', 2));
  await kv.set('memory.active', 'likes neon');
  await put('memory', { name: 'notes.md', description: '', content: 'neon', updatedAt: 1 });
  await kv.set('settings', {
    systemPrompt: 'be kind', apiKey: SECRET,
    autoBackupEnabled: true, autoBackupIntervalHours: 24, autoLockTimeoutMinutes: 15,
  });
  await secrets.setSecret('key:openai', SECRET);
}

describe('selective export', () => {
  it('exports only the chosen chats by default, with no memory/settings/secrets', async () => {
    await seedTwoChats();
    const data = await exportSelected(['c1', 'missing-id']);
    expect(data.conversations.map((c) => c.id)).toEqual(['c1']);
    expect(data.messages.map((m) => m.id)).toEqual(['m1']);
    expect(data.memory).toBeUndefined();
    expect(data.settings).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain(SECRET);
  });

  it('includes memory and whitelisted settings only when asked, still secret-free', async () => {
    await seedTwoChats();
    const data = await exportSelected(['c2'], { includeMemory: true, includeSettings: true });
    expect(data.conversations.map((c) => c.id)).toEqual(['c2']);
    expect(data.memory?.active).toBe('likes neon');
    expect(data.memory?.files).toHaveLength(1);
    expect(data.settings).toMatchObject({
      systemPrompt: 'be kind', autoBackupEnabled: true,
      autoBackupIntervalHours: 24, autoLockTimeoutMinutes: 15,
    });
    expect(JSON.stringify(data)).not.toContain(SECRET);
    expect((await exportSelected([])).conversations).toEqual([]);
  });

  it('sanitizeSettings keeps the new fields and drops secret-shaped ones', () => {
    const out = sanitizeSettings({
      autoBackupEnabled: true, auto_backup_interval_hours: 6, autoLockTimeoutMinutes: 5,
      apiKey: SECRET, token: SECRET,
    });
    expect(out).toEqual({ autoBackupEnabled: true, autoBackupIntervalHours: 6, autoLockTimeoutMinutes: 5 });
    expect(DEFAULT_SETTINGS).toMatchObject({
      autoBackupEnabled: false, autoBackupIntervalHours: 24, autoLockTimeoutMinutes: 0,
    });
  });
});

describe('auto-backup', () => {
  it('rotates to the newest 5 snapshots and stores no secrets', async () => {
    await seedTwoChats();
    const infos = [];
    for (let i = 0; i < AUTO_BACKUP_KEEP + 2; i++) {
      infos.push(await createAutoBackup({ now: 1_000_000 + i * 1000, reason: 'test' }));
    }
    const list = await listAutoBackups();
    expect(list).toHaveLength(AUTO_BACKUP_KEEP);
    expect(list[0].id).toBe(infos[infos.length - 1].id);
    expect(list.map((b) => b.id)).not.toContain(infos[0].id);
    expect(list[0]).toMatchObject({ conversations: 2, messages: 2, reason: 'test' });
    expect(list[0].bytes).toBeGreaterThan(0);
    expect(JSON.stringify(await kv.get('autoBackups'))).not.toContain(SECRET);
  });

  it('restores as copies, deletes, and rejects unknown ids', async () => {
    await seedTwoChats();
    const snap = await createAutoBackup({ now: 2_000_000 });
    const r = await restoreAutoBackup(snap.id);
    expect(r.conversations).toBe(2);
    expect(await getAll('conversations')).toHaveLength(4); // originals + copies
    await expect(restoreAutoBackup('bk_nope')).rejects.toThrow(/no longer exists/);
    expect(await deleteAutoBackup(snap.id)).toBe(true);
    expect(await deleteAutoBackup(snap.id)).toBe(false);
    expect(await listAutoBackups()).toEqual([]);
  });

  it('runs only when enabled and due, reading saved settings', async () => {
    await seedTwoChats();
    await kv.set('settings', { autoBackupEnabled: false, autoBackupIntervalHours: 24 });
    expect(await maybeRunAutoBackup({ now: 10_000_000, reason: 'load' })).toBeNull();

    await kv.set('settings', { autoBackupEnabled: true, autoBackupIntervalHours: 24 });
    const first = await maybeRunAutoBackup({ now: 10_000_000, reason: 'load' });
    expect(first).toMatchObject({ reason: 'load', conversations: 2 });
    // Within the interval: message trigger is a no-op.
    expect(await maybeRunAutoBackup({ now: 10_000_000 + 3_600_000, reason: 'message' })).toBeNull();
    // Past the interval: due again.
    const second = await maybeRunAutoBackup({ now: 10_000_000 + 24 * 3_600_000, reason: 'message' });
    expect(second).toMatchObject({ reason: 'message' });
    expect(await listAutoBackups()).toHaveLength(2);
  });

  it('shares one run across concurrent load/message triggers', async () => {
    await seedTwoChats();
    const [a, b] = await Promise.all([
      maybeRunAutoBackup({ now: 20_000_000, reason: 'load' }),
      maybeRunAutoBackup({ now: 20_000_000, reason: 'message' }),
    ]);
    expect(a?.id).toBe(b?.id);
    expect(await listAutoBackups()).toHaveLength(1);
  });

  it('isAutoBackupDue handles disabled, first run, bad interval and clock skew', () => {
    expect(isAutoBackupDue({ autoBackupEnabled: false }, null, 100)).toBe(false);
    expect(isAutoBackupDue({ autoBackupEnabled: true }, null, 100)).toBe(true);
    expect(isAutoBackupDue({ autoBackupEnabled: true, autoBackupIntervalHours: 0 }, 0, 23 * 3_600_000)).toBe(false);
    expect(isAutoBackupDue({ autoBackupEnabled: true, autoBackupIntervalHours: 0 }, 0, 24 * 3_600_000)).toBe(true);
    expect(isAutoBackupDue({ autoBackupEnabled: true, autoBackupIntervalHours: 1 }, 10_000, 5_000)).toBe(false);
  });
});

describe('auto-lock', () => {
  it('sanitizes the timeout setting', () => {
    expect(secrets.sanitizeAutoLockMinutes(0)).toBe(0);
    expect(secrets.sanitizeAutoLockMinutes(-5)).toBe(0);
    expect(secrets.sanitizeAutoLockMinutes('15')).toBe(0);
    expect(secrets.sanitizeAutoLockMinutes(15)).toBe(15);
    expect(secrets.sanitizeAutoLockMinutes(99999)).toBe(1440);
  });

  it('re-locks after the inactivity timeout and honors turning it off', async () => {
    await kv.set('settings', { autoLockTimeoutMinutes: 0.002 }); // 120ms
    await secrets.setSecret('key:openai', SECRET);
    await secrets.enableLock(PASS);
    expect(await secrets.getSecret('key:openai')).toBe(SECRET);
    await vi.waitFor(async () => expect(await secrets.isUnlocked()).toBe(false), { timeout: 3000 });
    await expect(secrets.getSecret('key:openai')).rejects.toThrow(/locked/);

    // Turning the setting off while unlocked disarms the timer.
    expect(await secrets.unlock(PASS)).toBe(true);
    await kv.set('settings', { autoLockTimeoutMinutes: 0 });
    await secrets.refreshAutoLockTimer();
    await new Promise((r) => setTimeout(r, 250));
    expect(await secrets.isUnlocked()).toBe(true);
    expect(await secrets.getSecret('key:openai')).toBe(SECRET);
  });
});

describe('passkey unlock (WebAuthn PRF)', () => {
  const prfSecret = new Uint8Array(32).fill(7);

  function mockWebAuthn(opts: { prfEnabled?: boolean; prfOutput?: boolean } = {}) {
    const create = vi.fn(async (options: any) => {
      expect(options.publicKey.extensions.prf.eval.first).toBeInstanceOf(Uint8Array);
      expect(options.publicKey.authenticatorSelection.userVerification).toBe('required');
      return {
        rawId: new Uint8Array([1, 2, 3, 4]).buffer,
        getClientExtensionResults: () => ({ prf: { enabled: opts.prfEnabled !== false } }),
      };
    });
    const get = vi.fn(async (options: any) => {
      expect(options.publicKey.extensions.prf.eval.first).toBeInstanceOf(Uint8Array);
      expect(options.publicKey.userVerification).toBe('required');
      return {
        getClientExtensionResults: () => ({
          prf: opts.prfOutput === false ? { enabled: true } : { results: { first: prfSecret.buffer } },
        }),
      };
    });
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', class {
      static async isUserVerifyingPlatformAuthenticatorAvailable() { return true; }
    });
    vi.stubGlobal('navigator', { credentials: { create, get } });
    return { create, get };
  }

  it('enrolls, seals only the passphrase, and unlocks with the passkey', async () => {
    await secrets.setSecret('key:openai', SECRET);
    await secrets.enableLock(PASS);
    const { create, get } = mockWebAuthn();
    expect(await secrets.passkeyStatus()).toEqual({ supported: true, enrolled: false });

    await secrets.enrollPasskeyUnlock(PASS);
    expect(create).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1); // PRF assertion after create
    expect(await secrets.passkeyEnrolled()).toBe(true);
    const stored = JSON.stringify(await kv.get('lock.passkey'));
    expect(stored).not.toContain(PASS);
    expect(stored).not.toContain(SECRET);

    secrets.lockNow();
    expect(await secrets.isUnlocked()).toBe(false);
    expect(await secrets.unlockWithPasskey()).toBe(true);
    expect(await secrets.getSecret('key:openai')).toBe(SECRET);

    await secrets.removePasskeyUnlock();
    expect(await secrets.passkeyEnrolled()).toBe(false);
    secrets.lockNow();
    await expect(secrets.unlockWithPasskey()).rejects.toThrow(/No passkey is enrolled.*passphrase/);
    // Passphrase recovery still works.
    expect(await secrets.unlock(PASS)).toBe(true);
  });

  it('fails honestly when PRF is unsupported and stores nothing', async () => {
    await secrets.setSecret('key:openai', SECRET);
    await secrets.enableLock(PASS);
    mockWebAuthn({ prfEnabled: false });
    await expect(secrets.enrollPasskeyUnlock(PASS)).rejects.toThrow(/PRF.*passphrase/i);
    expect(await secrets.passkeyEnrolled()).toBe(false);

    mockWebAuthn({ prfOutput: false });
    await expect(secrets.enrollPasskeyUnlock(PASS)).rejects.toThrow(/PRF secret.*passphrase/i);
    expect(await secrets.passkeyEnrolled()).toBe(false);
  });

  it('requires a passphrase first and reports unsupported browsers', async () => {
    mockWebAuthn();
    await expect(secrets.enrollPasskeyUnlock(PASS)).rejects.toThrow(/Set a passphrase first/);

    vi.stubGlobal('PublicKeyCredential', undefined);
    const status = await secrets.passkeyStatus();
    expect(status.supported).toBe(false);
    expect(status.reason).toMatch(/passphrase/);
  });
});

describe('DataSection UI', () => {
  it('renders selective-export checkboxes, auto-backup and key-lock controls', async () => {
    await seedTwoChats();
    await createAutoBackup({ now: 3_000_000, reason: 'manual' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    render(h(DataSection, {}), host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="export-conv-c1"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="export-conv-c2"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="export-include-memory"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="export-include-settings"]')).not.toBeNull();
    expect((host.querySelector('[data-testid="selective-export"]') as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelector('[data-testid="auto-backup-toggle"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="auto-backup-interval"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="auto-backup-now"]')).not.toBeNull();
    expect(host.querySelector('[data-testid^="auto-backup-restore-"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="auto-lock-select"]')).not.toBeNull();
    expect(host.textContent).toMatch(/never API keys/);
    render(null, host);
    host.remove();
  });
});
