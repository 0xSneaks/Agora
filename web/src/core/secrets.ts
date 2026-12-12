// On-device secret storage (API keys, search keys, MCP headers). Licensed under GPL-3.0.
//
// Without a passphrase, secrets are stored as plain values in IndexedDB (the app's own origin
// storage on this device). With a passphrase, every secret is AES-GCM encrypted with a key derived
// by PBKDF2-SHA-256; the derived key is non-extractable and kept only in memory until the app is
// closed, locked, or the auto-lock inactivity timeout (Settings.autoLockTimeoutMinutes) fires.
// Optional passkey unlock (WebAuthn PRF, where the browser/authenticator supports it) seals the
// passphrase under a key derived from the authenticator's PRF secret, so Face ID / Touch ID can
// unlock without typing. The passphrase remains the recovery unlock: a PWA has no keychain /
// Secure Enclave API for arbitrary secrets, and where PRF is unavailable the passphrase is the
// only route — the UI says so rather than pretending. Secrets are never logged or exported.
import { del, get, getAllKeys, kv, openDb, put } from './db';

export const PBKDF2_ITERATIONS = 600_000;
const LOCK_KEY = 'lock';
const CHECK_TEXT = '0x-sneaky-alpha-lock-check';

interface LockMeta { v: 1; salt: string; iterations: number; check: Sealed }
interface Sealed { iv: string; ct: string }
type Stored = { p: string } | Sealed;

export class LockedError extends Error {
  constructor() {
    super('Keys are locked. Unlock with your passphrase.');
    this.name = 'LockedError';
  }
}

let sessionKey: CryptoKey | null = null;
const listeners = new Set<() => void>();
export function onLockChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const notify = () => listeners.forEach((fn) => fn());

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (b: ArrayBuffer | Uint8Array) => b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));

// --- Auto-lock: re-lock after Settings.autoLockTimeoutMinutes of secret inactivity. ---
let autoLockTimer: ReturnType<typeof setTimeout> | null = null;
let autoLockGen = 0;

/** 0 (or anything invalid) means never auto-lock; capped at 24h. */
export function sanitizeAutoLockMinutes(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 1440) : 0;
}

function clearAutoLock(): void {
  autoLockGen++;
  if (autoLockTimer) clearTimeout(autoLockTimer);
  autoLockTimer = null;
}

/**
 * (Re)arms the auto-lock timer from the saved setting. Call after the setting
 * changes while unlocked; unlock/enableLock and secret use call it themselves.
 */
export async function refreshAutoLockTimer(): Promise<void> {
  const gen = ++autoLockGen;
  if (!sessionKey) {
    if (autoLockTimer) clearTimeout(autoLockTimer);
    autoLockTimer = null;
    return;
  }
  const saved = await kv.get<{ autoLockTimeoutMinutes?: unknown }>('settings').catch(() => undefined);
  if (gen !== autoLockGen || !sessionKey) return;
  if (autoLockTimer) clearTimeout(autoLockTimer);
  const minutes = sanitizeAutoLockMinutes(saved?.autoLockTimeoutMinutes);
  autoLockTimer = minutes > 0 ? setTimeout(() => lockNow(), minutes * 60_000) : null;
  (autoLockTimer as { unref?: () => void } | null)?.unref?.();
}

/** Secret activity resets the inactivity clock (old deadline dropped synchronously). */
export function noteSecretActivity(): void {
  if (!sessionKey) return;
  if (autoLockTimer) clearTimeout(autoLockTimer);
  autoLockTimer = null;
  void refreshAutoLockTimer();
}

async function deriveKey(pass: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function seal(key: CryptoKey, text: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return { iv: b64(iv), ct: b64(ct) };
}

async function open(key: CryptoKey, s: Sealed): Promise<string> {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) as BufferSource }, key, unb64(s.ct) as BufferSource);
  return new TextDecoder().decode(pt);
}

export async function lockEnabled(): Promise<boolean> {
  return !!(await kv.get<LockMeta>(LOCK_KEY));
}

/** True when secrets can be read right now (no lock, or unlocked this session). */
export async function isUnlocked(): Promise<boolean> {
  return sessionKey !== null || !(await lockEnabled());
}

export async function getSecret(name: string): Promise<string | undefined> {
  const v = await get<Stored>('secrets', name);
  if (!v) return undefined;
  if ('p' in v) return v.p;
  if (!sessionKey) throw new LockedError();
  noteSecretActivity();
  return open(sessionKey, v);
}

export async function setSecret(name: string, value: string): Promise<void> {
  const trimmed = value.trim();
  if (!trimmed) return del('secrets', name);
  if (await lockEnabled()) {
    if (!sessionKey) throw new LockedError();
    noteSecretActivity();
    await put('secrets', await seal(sessionKey, trimmed), name);
  } else {
    await put('secrets', { p: trimmed } satisfies Stored, name);
  }
}

export async function deleteSecret(name: string): Promise<void> {
  await del('secrets', name);
}

export async function hasSecret(name: string): Promise<boolean> {
  return (await get<Stored>('secrets', name)) !== undefined;
}

async function rewriteAll(transform: (v: Stored) => Promise<Stored>): Promise<void> {
  const names = await getAllKeys('secrets');
  const next: [IDBValidKey, Stored][] = [];
  for (const n of names) next.push([n, await transform((await get<Stored>('secrets', n))!)]);
  const db = await openDb();
  const tx = db.transaction(['secrets'], 'readwrite');
  for (const [n, v] of next) tx.objectStore('secrets').put(v, n);
  await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

export async function enableLock(pass: string): Promise<void> {
  if (pass.length < 8) throw new Error('Use at least 8 characters.');
  if (await lockEnabled()) throw new Error('A passphrase is already set.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(pass, salt, PBKDF2_ITERATIONS);
  await rewriteAll(async (v) => ('p' in v ? seal(key, v.p) : v));
  await kv.set(LOCK_KEY, { v: 1, salt: b64(salt), iterations: PBKDF2_ITERATIONS, check: await seal(key, CHECK_TEXT) } satisfies LockMeta);
  await kv.del(PASSKEY_KEY); // any old passkey wrap seals a previous passphrase
  sessionKey = key;
  await refreshAutoLockTimer();
  notify();
}

export async function unlock(pass: string): Promise<boolean> {
  const meta = await kv.get<LockMeta>(LOCK_KEY);
  if (!meta) return true;
  const key = await deriveKey(pass, unb64(meta.salt), meta.iterations);
  try {
    if ((await open(key, meta.check)) !== CHECK_TEXT) return false;
  } catch {
    return false;
  }
  sessionKey = key;
  await refreshAutoLockTimer();
  notify();
  return true;
}

export async function disableLock(): Promise<void> {
  if (!(await lockEnabled())) return;
  const key = sessionKey;
  if (!key) throw new LockedError();
  await rewriteAll(async (v) => ('p' in v ? v : { p: await open(key, v) }));
  await kv.del(LOCK_KEY);
  await kv.del(PASSKEY_KEY);
  sessionKey = null;
  clearAutoLock();
  notify();
}

export function lockNow(): void {
  sessionKey = null;
  clearAutoLock();
  notify();
}

/** Forgotten passphrase: delete every stored secret and the lock. Chats are kept. */
export async function eraseSecrets(): Promise<void> {
  for (const n of await getAllKeys('secrets')) await del('secrets', n);
  await kv.del(LOCK_KEY);
  await kv.del(PASSKEY_KEY);
  sessionKey = null;
  clearAutoLock();
  notify();
}

// --- Passkey unlock via the WebAuthn PRF extension (best available in a PWA). ---
// Enrolling seals the passphrase under an HKDF key derived from the authenticator's
// PRF output; unlocking re-derives it after user verification (Face ID / Touch ID)
// and unseals the passphrase in memory only. The PRF secret itself is never stored.
// Requires an existing passphrase, which stays the recovery unlock if the passkey
// is lost or PRF turns out to be unsupported on this browser/authenticator.
const PASSKEY_KEY = 'lock.passkey';

interface PasskeyMeta { v: 1; credentialId: string; salt: string; sealedPassphrase: Sealed; createdAt: number }

export interface PasskeyStatus {
  /** WebAuthn with a platform authenticator appears usable here. PRF itself is
   *  only proven at enroll/unlock time, when the authenticator answers. */
  supported: boolean;
  enrolled: boolean;
  reason?: string;
}

const PASSKEY_FALLBACK = 'Unlock with your passphrase instead.';

export async function passkeyEnrolled(): Promise<boolean> {
  return !!(await kv.get<PasskeyMeta>(PASSKEY_KEY));
}

export async function passkeyStatus(): Promise<PasskeyStatus> {
  const enrolled = await passkeyEnrolled();
  const g = globalThis as any;
  if (g.isSecureContext === false) {
    return { supported: false, enrolled, reason: `Passkeys need a secure (HTTPS) context. ${PASSKEY_FALLBACK}` };
  }
  if (!g.PublicKeyCredential || !g.navigator?.credentials?.create || !g.navigator?.credentials?.get) {
    return { supported: false, enrolled, reason: `WebAuthn passkeys are not available in this browser. ${PASSKEY_FALLBACK}` };
  }
  try {
    if (typeof g.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function' &&
      !(await g.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) {
      return { supported: false, enrolled, reason: `No platform authenticator (Face ID / Touch ID) is available here. ${PASSKEY_FALLBACK}` };
    }
  } catch { /* availability probe failed; enroll/unlock will surface the real error */ }
  return { supported: true, enrolled };
}

function prfOutputFrom(cred: any): ArrayBuffer | undefined {
  const first = cred?.getClientExtensionResults?.()?.prf?.results?.first;
  return first instanceof ArrayBuffer ? first : undefined;
}

async function passkeyWrapKey(prfOutput: ArrayBuffer, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: new TextEncoder().encode('0x-sneaky-alpha-passkey-wrap') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function prfOutputFor(credentialId: Uint8Array, salt: Uint8Array): Promise<ArrayBuffer | undefined> {
  const cred: any = await (globalThis as any).navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: credentialId }],
      userVerification: 'required',
      timeout: 60_000,
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  return cred ? prfOutputFrom(cred) : undefined;
}

/**
 * Enrolls (or replaces) passkey unlock. Verifies the passphrase first; may prompt
 * twice (create, then a PRF assertion) on authenticators that don't return PRF
 * output at creation. Throws with an honest reason when PRF is unsupported —
 * nothing is stored in that case and the passphrase keeps working.
 */
export async function enrollPasskeyUnlock(passphrase: string): Promise<void> {
  if (!(await lockEnabled())) {
    throw new Error('Set a passphrase first — it stays your recovery unlock if the passkey is lost.');
  }
  if (!(await unlock(passphrase))) throw new Error('Wrong passphrase.');
  const status = await passkeyStatus();
  if (!status.supported) throw new Error(status.reason ?? `Passkeys are not available here. ${PASSKEY_FALLBACK}`);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  let cred: any;
  try {
    cred = await (globalThis as any).navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: '0x Sneaky Alpha' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'keys', displayName: 'API keys' },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 }, // ES256
          { type: 'public-key', alg: -257 }, // RS256
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        attestation: 'none',
        timeout: 60_000,
        extensions: { prf: { eval: { first: salt } } },
      },
    });
  } catch {
    throw new Error(`Passkey creation was cancelled or failed. ${PASSKEY_FALLBACK}`);
  }
  if (!cred?.rawId) throw new Error(`Passkey creation did not return a credential. ${PASSKEY_FALLBACK}`);
  if (cred.getClientExtensionResults?.()?.prf?.enabled === false && !prfOutputFrom(cred)) {
    throw new Error(`This passkey does not support the PRF extension needed to unlock keys. ${PASSKEY_FALLBACK}`);
  }
  let output = prfOutputFrom(cred);
  if (!output) {
    try {
      output = await prfOutputFor(new Uint8Array(cred.rawId), salt);
    } catch {
      throw new Error(`Passkey confirmation was cancelled or failed. ${PASSKEY_FALLBACK}`);
    }
  }
  if (!output) {
    throw new Error(`This browser/passkey did not return a PRF secret, so it cannot unlock keys. ${PASSKEY_FALLBACK}`);
  }
  const sealedPassphrase = await seal(await passkeyWrapKey(output, salt), passphrase);
  await kv.set(PASSKEY_KEY, {
    v: 1, credentialId: b64url(cred.rawId), salt: b64(salt), sealedPassphrase, createdAt: Date.now(),
  } satisfies PasskeyMeta);
}

/**
 * Unlocks with the enrolled passkey. Returns false only when the unsealed
 * passphrase no longer matches the lock (passphrase changed since enrollment);
 * every other failure throws an honest, passphrase-fallback message.
 */
export async function unlockWithPasskey(): Promise<boolean> {
  const meta = await kv.get<PasskeyMeta>(PASSKEY_KEY);
  if (!meta) throw new Error(`No passkey is enrolled for key unlock. ${PASSKEY_FALLBACK}`);
  if (!(await lockEnabled())) {
    await kv.del(PASSKEY_KEY);
    throw new Error(`No passphrase lock is set, so there is nothing to unlock. ${PASSKEY_FALLBACK}`);
  }
  const status = await passkeyStatus();
  if (!status.supported) throw new Error(status.reason ?? `Passkeys are not available here. ${PASSKEY_FALLBACK}`);
  let output: ArrayBuffer | undefined;
  try {
    output = await prfOutputFor(unb64url(meta.credentialId), unb64(meta.salt));
  } catch {
    throw new Error(`Passkey unlock was cancelled or failed. ${PASSKEY_FALLBACK}`);
  }
  if (!output) {
    throw new Error(`This browser/passkey did not return a PRF secret, so it cannot unlock keys. ${PASSKEY_FALLBACK}`);
  }
  let passphrase: string;
  try {
    passphrase = await open(await passkeyWrapKey(output, unb64(meta.salt)), meta.sealedPassphrase);
  } catch {
    throw new Error(`The enrolled passkey could not unseal the passphrase (re-enroll it). ${PASSKEY_FALLBACK}`);
  }
  return unlock(passphrase);
}

/** Removes the local passkey wrap. The passkey itself stays on the device until
 *  deleted in system settings; without the wrap it cannot unlock anything here. */
export async function removePasskeyUnlock(): Promise<void> {
  await kv.del(PASSKEY_KEY);
}

export const secretName = {
  provider: (id: string) => `key:${id}`,
  search: (provider: string) => `search:${provider}`,
  mcpHeaders: (id: string) => `mcp:${id}`,
};
