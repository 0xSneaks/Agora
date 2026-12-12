// Export / import chats as JSON, plus import of Android `.agora` ZIP exports.
// PWA exports never include API keys or other secrets; settings are whitelisted field by
// field so nothing secret-shaped can ride along. Android archives may contain keys, and
// those are imported only behind an explicit warning acknowledgement (see importAgoraZip).
// Licensed under GPL-3.0.
import { getAll, kv, putMany } from './db';
import { newId } from './providers/http';
import { BUILT_IN_PROVIDERS } from './providers/catalog';
import { secretName, setSecret } from './secrets';
import { DEFAULT_SETTINGS, settingsStore, type Settings } from './settings';
import type { MemoryFile } from './tools/memory';
import type { Conversation, Message, Part } from './types';

export const EXPORT_FORMAT = '0x-sneaky-alpha-chats';
export const EXPORT_VERSION = 1;

export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  conversations: Conversation[];
  messages: Message[];
  memory?: { active: string; files: MemoryFile[] };
  /** Saved settings (whitelisted, secret-free). Omitted when nothing was ever saved,
   *  so importing never resets unspecified settings to defaults. */
  settings?: Partial<Settings>;
}

async function buildExport(
  convIds: Set<string> | null,
  includeMemory: boolean,
  includeSettings: boolean,
): Promise<ExportFile> {
  const conversations = (await getAll<Conversation>('conversations'))
    .filter((c) => convIds === null || convIds.has(c.id));
  const kept = new Set(conversations.map((c) => c.id));
  const messages = (await getAll<Message>('messages')).filter((m) => kept.has(m.convId));
  let settings: Partial<Settings> = {};
  if (includeSettings) {
    const saved = await kv.get<Record<string, unknown>>('settings');
    settings = saved && typeof saved === 'object' ? sanitizeSettings(saved) : {};
  }
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    conversations,
    messages,
    ...(includeMemory
      ? { memory: { active: (await kv.get<string>('memory.active')) ?? '', files: await getAll<MemoryFile>('memory') } }
      : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  };
}

export async function exportAll(): Promise<ExportFile> {
  return buildExport(null, true, true);
}

export interface ExportSelectedOptions {
  /** Include memory files + active memory. Default false (least disclosure). */
  includeMemory?: boolean;
  /** Include whitelisted, secret-free settings. Default false. */
  includeSettings?: boolean;
}

/**
 * Selective export: only the named conversations (unknown ids are ignored) and
 * only their messages. Memory/settings ride along only when explicitly asked.
 * Like exportAll, this never reads the secrets store, so no API key can be in it.
 */
export async function exportSelected(
  convIds: Iterable<string>,
  opts: ExportSelectedOptions = {},
): Promise<ExportFile> {
  return buildExport(new Set(convIds), opts.includeMemory === true, opts.includeSettings === true);
}

// ---------------------------------------------------------------------------
// Auto-backup: rotating on-device snapshots of exportAll() in IndexedDB kv.
// Honest limit: snapshots live in the same app storage as the chats, so they
// protect against accidental deletion/corruption in-app, NOT against losing
// the device or the browser evicting site data — export a file for that.
// Snapshots never contain secrets (they are exportAll payloads).
// ---------------------------------------------------------------------------

export const AUTO_BACKUP_KEEP = 5;
const AUTO_BACKUPS_KEY = 'autoBackups';
const AUTO_BACKUP_LAST_KEY = 'autoBackup.lastAt';

export interface AutoBackupSnapshot {
  id: string;
  createdAt: number;
  reason: string;
  bytes: number;
  data: ExportFile;
}

/** Snapshot metadata for listing, without handing the payload to the UI. */
export interface AutoBackupInfo {
  id: string;
  createdAt: number;
  reason: string;
  bytes: number;
  conversations: number;
  messages: number;
}

const infoOf = (s: AutoBackupSnapshot): AutoBackupInfo => ({
  id: s.id,
  createdAt: s.createdAt,
  reason: s.reason,
  bytes: s.bytes,
  conversations: s.data.conversations.length,
  messages: s.data.messages.length,
});

async function readAutoBackups(): Promise<AutoBackupSnapshot[]> {
  const raw = await kv.get<unknown>(AUTO_BACKUPS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((s: any): s is AutoBackupSnapshot =>
    isObj(s) && isStr(s.id) && isNum(s.createdAt) && isObj(s.data) &&
    s.data.format === EXPORT_FORMAT && Array.isArray(s.data.conversations) && Array.isArray(s.data.messages))
    .map((s) => ({
      ...s,
      reason: isStr(s.reason) ? s.reason : 'auto',
      bytes: isNum(s.bytes) ? s.bytes : JSON.stringify(s.data).length,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Newest first. */
export async function listAutoBackups(): Promise<AutoBackupInfo[]> {
  return (await readAutoBackups()).map(infoOf);
}

/** Takes a snapshot now (regardless of the auto-backup setting) and rotates to the newest 5. */
export async function createAutoBackup(opts: { now?: number; reason?: string } = {}): Promise<AutoBackupInfo> {
  const now = opts.now ?? Date.now();
  const data = await exportAll();
  data.exportedAt = new Date(now).toISOString();
  const snapshot: AutoBackupSnapshot = {
    id: newId('bk_'),
    createdAt: now,
    reason: opts.reason ?? 'manual',
    bytes: new TextEncoder().encode(JSON.stringify(data)).length,
    data,
  };
  const kept = [snapshot, ...(await readAutoBackups())]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, AUTO_BACKUP_KEEP);
  await kv.set(AUTO_BACKUPS_KEY, kept);
  await kv.set(AUTO_BACKUP_LAST_KEY, now);
  return infoOf(snapshot);
}

/**
 * Restores a snapshot by importing it: chats come back as new copies (nothing
 * is overwritten or deleted), memory merges, whitelisted settings apply.
 */
export async function restoreAutoBackup(id: string): Promise<ImportResult> {
  const snapshot = (await readAutoBackups()).find((s) => s.id === id);
  if (!snapshot) throw new Error('That auto-backup no longer exists.');
  return importAll(JSON.stringify(snapshot.data));
}

export async function deleteAutoBackup(id: string): Promise<boolean> {
  const all = await readAutoBackups();
  const kept = all.filter((s) => s.id !== id);
  if (kept.length === all.length) return false;
  await kv.set(AUTO_BACKUPS_KEY, kept);
  return true;
}

/** Pure due check: enabled, and no backup yet or the interval has elapsed. */
export function isAutoBackupDue(
  settings: Pick<Partial<Settings>, 'autoBackupEnabled' | 'autoBackupIntervalHours'>,
  lastAt: number | null | undefined,
  now: number,
): boolean {
  if (settings.autoBackupEnabled !== true) return false;
  if (lastAt === null || lastAt === undefined || !Number.isFinite(lastAt)) return true;
  const hours = isNum(settings.autoBackupIntervalHours) && settings.autoBackupIntervalHours > 0
    ? settings.autoBackupIntervalHours
    : DEFAULT_SETTINGS.autoBackupIntervalHours;
  return now - lastAt >= hours * 3_600_000;
}

let autoBackupInFlight: Promise<AutoBackupInfo | null> | null = null;

/**
 * The app-load / on-message hook: snapshots only when auto-backup is enabled
 * and due. Concurrent triggers share one run. Settings default to the saved
 * settings in IndexedDB (so the hook works before settingsStore is loaded);
 * pass `settings` to override. Wire-up (parent-owned files): call
 * autoBackupOnAppLoad() after loadSettings() in app.tsx and
 * autoBackupOnMessage() after a message is sent in chat.ts.
 */
export function maybeRunAutoBackup(
  opts: { now?: number; reason?: string; settings?: Partial<Settings> } = {},
): Promise<AutoBackupInfo | null> {
  if (autoBackupInFlight) return autoBackupInFlight;
  const run = (async (): Promise<AutoBackupInfo | null> => {
    const now = opts.now ?? Date.now();
    const saved = await kv.get<Record<string, unknown>>('settings');
    const settings: Partial<Settings> = {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? sanitizeSettings(saved) : {}),
      ...(opts.settings ?? {}),
    };
    const lastAt = (await kv.get<number>(AUTO_BACKUP_LAST_KEY)) ??
      (await readAutoBackups())[0]?.createdAt;
    if (!isAutoBackupDue(settings, lastAt, now)) return null;
    return createAutoBackup({ now, reason: opts.reason ?? 'auto' });
  })();
  autoBackupInFlight = run;
  const clear = () => { if (autoBackupInFlight === run) autoBackupInFlight = null; };
  run.then(clear, clear);
  return run;
}

/** Fire-and-forget trigger that can never break app load or sending a message. */
export async function triggerAutoBackup(reason: 'load' | 'message' | string): Promise<AutoBackupInfo | null> {
  try {
    return await maybeRunAutoBackup({ reason });
  } catch {
    return null;
  }
}

export const autoBackupOnAppLoad = (): Promise<AutoBackupInfo | null> => triggerAutoBackup('load');
export const autoBackupOnMessage = (): Promise<AutoBackupInfo | null> => triggerAutoBackup('message');

const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strRecord = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (isStr(val)) out[k] = val;
  return out;
};

/**
 * Whitelists known settings fields (PWA names plus Android snake_case aliases) and
 * validates types. Anything else — apiKey/token/password-shaped fields included — is
 * dropped, which is what makes settings safe to put in an export.
 */
export function sanitizeSettings(raw: unknown): Partial<Settings> {
  if (!isObj(raw)) return {};
  const out: Partial<Settings> = {};
  const pick = <K extends keyof Settings>(key: K, aliases: string[], valid: (v: unknown) => v is Settings[K]) => {
    for (const name of [key, ...aliases]) {
      if (name in raw && valid(raw[name])) { out[key] = raw[name] as Settings[K]; return; }
    }
  };
  pick('systemPrompt', ['system_prompt'], isStr);
  pick('defaultProviderId', ['default_provider_id', 'defaultProvider', 'providerId', 'provider_id'], isStr);
  pick('defaultModel', ['default_model', 'modelId', 'model_id'], isStr);
  pick('temperature', [], isNum);
  pick('maxTokens', ['max_tokens'], isNum);
  pick('memoryEnabled', ['memory_enabled'], (v): v is boolean => typeof v === 'boolean');
  pick('nativeSearch', ['native_search'], (v): v is boolean => typeof v === 'boolean');
  pick('searxngUrl', ['searxng_url'], isStr);
  pick('autoCompact', ['auto_compact'], (v): v is boolean => typeof v === 'boolean');
  pick('thinkingEnabled', ['thinking_enabled', 'thinking'], (v): v is boolean => typeof v === 'boolean');
  pick('contextLimitTokens', ['context_limit_tokens', 'contextLimit'], isNum);
  pick('searchProvider', ['search_provider'], (v): v is Settings['searchProvider'] =>
    v === 'off' || v === 'tavily' || v === 'brave' || v === 'serper' || v === 'searxng');
  const themeRaw = raw.theme ?? raw.themeMode ?? raw.theme_mode;
  const theme = isStr(themeRaw) ? { light: 'light', dark: 'dark', system: 'system', follow_device: 'system', followdevice: 'system' }[themeRaw.toLowerCase()] : undefined;
  if (theme) out.theme = theme as Settings['theme'];
  const urls = strRecord(raw.providerUrls ?? raw.provider_urls ?? raw.baseUrls ?? raw.base_urls);
  if (urls && Object.keys(urls).length) out.providerUrls = urls;
  if (isObj(raw.models)) {
    const models: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw.models)) {
      if (Array.isArray(v)) models[k] = v.filter(isStr);
      else if (isStr(v)) models[k] = [v];
    }
    if (Object.keys(models).length) out.models = models;
  }
  if (Array.isArray(raw.customProviders)) {
    out.customProviders = raw.customProviders.filter((c: any) =>
      isObj(c) && isStr(c.id) && isStr(c.label) && isStr(c.baseUrl) &&
      (c.protocol === 'openai' || c.protocol === 'anthropic' || c.protocol === 'gemini'))
      .map((c: any) => ({ id: c.id, label: c.label, protocol: c.protocol, baseUrl: c.baseUrl }));
  }
  if (Array.isArray(raw.mcpServers)) {
    // Headers/auth for MCP servers live in the secrets store, never in settings/export.
    out.mcpServers = raw.mcpServers.filter((s: any) => isObj(s) && isStr(s.id) && isStr(s.name) && isStr(s.url))
      .map((s: any) => ({ id: s.id, name: s.name, url: s.url, transport: s.transport === 'sse' ? 'sse' as const : 'http' as const, enabled: s.enabled !== false }));
  }
  pick('corsProxyEnabled', ['cors_proxy_enabled'], (v): v is boolean => typeof v === 'boolean');
  pick('ragEnabled', ['rag_enabled'], (v): v is boolean => typeof v === 'boolean');
  pick('imageGenEnabled', ['image_gen_enabled'], (v): v is boolean => typeof v === 'boolean');
  pick('imageGenProviderId', [], isStr);
  pick('imageGenModel', [], isStr);
  pick('activePromptId', [], isStr);
  pick('language', ['locale'], isStr);
  pick('autoBackupEnabled', ['auto_backup_enabled'], (v): v is boolean => typeof v === 'boolean');
  pick('autoBackupIntervalHours', ['auto_backup_interval_hours'], isNum);
  pick('autoLockTimeoutMinutes', ['auto_lock_timeout_minutes'], isNum);
  if (Array.isArray(raw.prompts)) {
    out.prompts = raw.prompts.filter((x: any) => isObj(x) && isStr(x.id) && isStr(x.name) && isStr(x.body))
      .map((x: any) => ({ id: x.id, name: x.name.slice(0, 80), body: x.body.slice(0, 20000) }));
  }
  if (Array.isArray(raw.skills)) {
    out.skills = raw.skills.filter((x: any) => isObj(x) && isStr(x.id) && isStr(x.name) && isStr(x.body))
      .map((x: any) => ({ id: x.id, name: x.name.slice(0, 80), description: isStr(x.description) ? x.description.slice(0, 240) : '', body: x.body.slice(0, 50000), enabled: x.enabled !== false }));
  }
  return out;
}

/** Merges a settings patch over the saved settings. Returns false when the patch is empty. */
async function applySettingsPatch(patch: Partial<Settings>): Promise<boolean> {
  if (!Object.keys(patch).length) return false;
  const saved = (await kv.get<Record<string, unknown>>('settings')) ?? {};
  const merged = { ...saved, ...patch };
  await kv.set('settings', merged);
  settingsStore.set({ ...DEFAULT_SETTINGS, ...(merged as Partial<Settings>) } as Settings);
  return true;
}

function validMessage(m: any): m is Message {
  return m && isStr(m.id) && isStr(m.convId) && (m.parentId === null || isStr(m.parentId)) && (m.role === 'user' || m.role === 'assistant')
    && isStr(m.text) && Array.isArray(m.parts) && isNum(m.createdAt);
}

function validConversation(c: any): c is Conversation {
  return c && isStr(c.id) && isStr(c.title) && isNum(c.createdAt) && isNum(c.updatedAt) && c.selected && typeof c.selected === 'object';
}

export interface ImportResult {
  conversations: number;
  messages: number;
  memoryFiles?: number;
  settingsApplied?: boolean;
  keysImported?: number;
  keysSkipped?: number;
  warnings?: string[];
}

interface ImportPayload {
  conversations: Conversation[];
  messages: Message[];
  memoryFiles: MemoryFile[];
  activeMemory?: string;
  settingsPatch: Partial<Settings>;
}

/** Stores imported chats as new copies (fresh ids), so importing twice never overwrites. */
async function storeImported(payload: ImportPayload): Promise<{ conversations: number; messages: number; memoryFiles: number; settingsApplied: boolean }> {
  const ids = new Map<string, string>();
  for (const c of payload.conversations) ids.set(c.id, newId('c_'));
  const msgs = payload.messages.filter((m) => ids.has(m.convId));
  for (const m of msgs) ids.set(m.id, newId('m_'));

  const items: Parameters<typeof putMany>[0] = [];
  for (const c of payload.conversations) {
    const selected: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.selected ?? {})) {
      const nk = k === 'root' ? 'root' : ids.get(k);
      const nv = isStr(v) ? ids.get(v) : undefined;
      if (nk && nv) selected[nk] = nv;
    }
    items.push({ store: 'conversations', value: { ...c, id: ids.get(c.id)!, selected } });
  }
  let storedMessages = 0;
  for (const m of msgs) {
    const parentId = m.parentId === null ? null : ids.get(m.parentId) ?? null;
    if (m.parentId !== null && parentId === null) continue; // orphan
    const compact = m.kind === 'compact' && m.compact
      ? { ...m.compact, coversThroughId: ids.get(m.compact.coversThroughId) ?? m.compact.coversThroughId }
      : m.compact;
    items.push({
      store: 'messages',
      value: {
        ...m, id: ids.get(m.id)!, convId: ids.get(m.convId)!, parentId,
        status: m.status === 'streaming' ? 'stopped' : m.status,
        ...(compact ? { compact } : {}),
      },
    });
    storedMessages++;
  }
  for (const f of payload.memoryFiles) items.push({ store: 'memory', value: f });
  await putMany(items);
  if (payload.activeMemory?.trim() && !((await kv.get<string>('memory.active')) ?? '').trim()) {
    await kv.set('memory.active', payload.activeMemory);
  }
  const settingsApplied = await applySettingsPatch(payload.settingsPatch);
  return { conversations: payload.conversations.length, messages: storedMessages, memoryFiles: payload.memoryFiles.length, settingsApplied };
}

/** Imports a PWA JSON export (see exportAll). */
export async function importAll(raw: string): Promise<ImportResult> {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Not a JSON file.');
  }
  if (data?.format !== EXPORT_FORMAT || !Array.isArray(data.conversations) || !Array.isArray(data.messages)) {
    const foreign = await importForeign(data);
    if (foreign) return foreign;
    throw new Error('This is not a 0x Sneaky Alpha, ChatGPT or Claude chat export.');
  }
  if (data.version > EXPORT_VERSION) throw new Error('This export is from a newer version of the app.');
  const memoryFiles: MemoryFile[] = [];
  if (data.memory && Array.isArray(data.memory.files)) {
    for (const f of data.memory.files) {
      if (f && isStr(f.name) && isStr(f.content)) {
        memoryFiles.push({ name: f.name, description: isStr(f.description) ? f.description : '', content: f.content, updatedAt: isNum(f.updatedAt) ? f.updatedAt : Date.now() });
      }
    }
  }
  const r = await storeImported({
    conversations: (data.conversations as unknown[]).filter(validConversation),
    messages: (data.messages as unknown[]).filter(validMessage),
    memoryFiles,
    activeMemory: isStr(data.memory?.active) ? data.memory.active : undefined,
    settingsPatch: sanitizeSettings(data.settings),
  });
  return {
    conversations: r.conversations,
    messages: r.messages,
    ...(r.memoryFiles ? { memoryFiles: r.memoryFiles } : {}),
    ...(r.settingsApplied ? { settingsApplied: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (store + deflate, no dependencies). Deflate goes through
// DecompressionStream('deflate-raw'); CRC-32 is verified per entry. Central
// directory sizes are authoritative, so data-descriptor entries work. ZIP64
// extra fields are read for sizes/offsets. Encrypted and other-method entries
// are rejected, and entry/total size caps guard against zip bombs.
// ---------------------------------------------------------------------------

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

const MAX_ZIP_ENTRIES = 10_000;
const MAX_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflateRaw(data: Uint8Array, expectedSize: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot decompress ZIP files (no DecompressionStream). Update iOS/Safari and try again.');
  }
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  if (out.length !== expectedSize) throw new Error('Corrupt ZIP entry: decompressed size does not match the archive directory.');
  return out;
}

export async function readZipEntries(input: ArrayBuffer | Uint8Array): Promise<ZipEntry[]> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o: number) => view.getUint16(o, true);
  const u32 = (o: number) => view.getUint32(o, true);

  // End of central directory: scan the tail (comment can be up to 64KiB).
  let eocd = -1;
  const scanStart = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= scanStart; i--) {
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === bytes.length) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP file (no end-of-central-directory record).');
  const count = u16(eocd + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error(`ZIP has too many entries (${count}).`);
  let offset = u32(eocd + 16);

  const entries: ZipEntry[] = [];
  let total = 0;
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || u32(offset) !== 0x02014b50) throw new Error('Corrupt ZIP central directory.');
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const crc = u32(offset + 16);
    let compressedSize = u32(offset + 20);
    let size = u32(offset + 24);
    const nameLen = u16(offset + 28);
    const extraLen = u16(offset + 30);
    const commentLen = u16(offset + 32);
    let localOffset = u32(offset + 42);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    // ZIP64 extra field (0x0001): 8-byte values for any 0xffffffff fields, in order.
    let extra = offset + 46 + nameLen;
    const extraEnd = extra + extraLen;
    while (extra + 4 <= extraEnd) {
      const tag = u16(extra);
      const len = u16(extra + 2);
      if (tag === 0x0001) {
        let p = extra + 4;
        const u64 = () => { const v = Number(view.getBigUint64(p, true)); p += 8; return v; };
        if (size === 0xffffffff) size = u64();
        if (compressedSize === 0xffffffff) compressedSize = u64();
        if (localOffset === 0xffffffff) localOffset = u64();
      }
      extra += 4 + len;
    }
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // directory
    if (flags & 0x1) throw new Error(`ZIP entry "${name}" is encrypted; encrypted .agora files cannot be imported.`);
    if (size > MAX_ENTRY_BYTES) throw new Error(`ZIP entry "${name}" is too large to import.`);
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new Error('ZIP contents are too large to import.');

    if (localOffset + 30 > bytes.length || u32(localOffset) !== 0x04034b50) throw new Error(`Corrupt ZIP local header for "${name}".`);
    const dataStart = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) throw new Error(`Truncated ZIP entry "${name}".`);
    let data: Uint8Array;
    if (method === 0) data = compressed.slice();
    else if (method === 8) data = await inflateRaw(compressed, size);
    else throw new Error(`Unsupported ZIP compression method ${method} for "${name}" (only store/deflate).`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`Corrupt ZIP entry "${name}" (CRC mismatch).`);
    entries.push({ name, bytes: data });
  }
  return entries;
}

export const isZipData = (input: ArrayBuffer | Uint8Array): boolean => {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
};

// ---------------------------------------------------------------------------
// Android `.agora` ZIP import. The Android exporter writes selective categories
// (conversations / messages / memory / settings / providers) as JSON entries
// plus Markdown memory files; exact entry names and field spellings vary by
// version, so entries are classified by name AND content shape, and fields are
// read through alias lists. Unknown entries are ignored with a warning.
// ---------------------------------------------------------------------------

export const AGORA_KEY_WARNING =
  'This .agora file contains API keys stored unencrypted. Only import keys from a file ' +
  'you exported yourself and trust; anyone who had the file could read the keys.';

export interface AgoraImportOptions {
  /** Import API keys found in the archive. Requires keysWarningAcknowledged. */
  importKeys?: boolean;
  /** Explicit acknowledgement of AGORA_KEY_WARNING. Keys are skipped without it. */
  keysWarningAcknowledged?: boolean;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const PROVIDER_ALIASES: Record<string, string> = {
  gemini: 'google', 'google-gemini': 'google', 'open-router': 'openrouter',
  opencode: 'opencode-go', 'open-code': 'opencode-go', 'open-code-go': 'opencode-go',
};

/** Maps an Android provider id/name onto a PWA provider id (slug when unknown/custom). */
export function resolveProviderId(ref: unknown): string | undefined {
  if (!isStr(ref) || !ref.trim()) return undefined;
  const s = slug(ref);
  if (PROVIDER_ALIASES[s]) return PROVIDER_ALIASES[s];
  const builtIn = BUILT_IN_PROVIDERS.find((p) => p.id === s || slug(p.label) === s);
  return builtIn?.id ?? s;
}

function parseTime(v: unknown, fallback: number): number {
  if (isNum(v)) return v > 0 && v < 1e11 ? Math.round(v * 1000) : Math.round(v); // seconds vs ms
  if (isStr(v)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return parseTime(n, fallback);
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

const firstStr = (o: any, names: string[]): string | undefined => {
  for (const n of names) if (isStr(o?.[n]) && o[n].trim()) return o[n];
  return undefined;
};
const firstVal = (o: any, names: string[]): unknown => {
  for (const n of names) if (o?.[n] !== undefined && o[n] !== null) return o[n];
  return undefined;
};

interface Collected {
  convRaw: any[];
  msgRaw: any[];
  memoryFiles: MemoryFile[];
  activeMemory?: string;
  settingsRaw: any[];
  providersRaw: any[];
  keys: { providerId: string; key: string }[];
  warnings: string[];
}

function collectKeysFrom(value: unknown, c: Collected): void {
  if (isObj(value)) {
    for (const [ref, key] of Object.entries(value)) {
      if (isStr(key) && key.trim()) {
        const providerId = resolveProviderId(ref);
        if (providerId) c.keys.push({ providerId, key: key.trim() });
      } else if (isObj(key)) collectKeysFrom({ [ref]: firstStr(key, ['apiKey', 'api_key', 'key', 'value', 'secret']) }, c);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (!isObj(item)) continue;
      const ref = firstStr(item, ['providerId', 'provider_id', 'provider', 'id', 'name']);
      const key = firstStr(item, ['apiKey', 'api_key', 'key', 'value', 'secret']);
      const providerId = resolveProviderId(ref);
      if (providerId && key) c.keys.push({ providerId, key: key.trim() });
    }
  }
}

function collectMemory(value: unknown, c: Collected): void {
  if (Array.isArray(value)) {
    for (const f of value) {
      if (isObj(f) && isStr(f.name) && isStr(f.content)) {
        c.memoryFiles.push({
          name: f.name.split('/').pop()!, description: isStr(f.description) ? f.description : '',
          content: f.content, updatedAt: parseTime(firstVal(f, ['updatedAt', 'updated_at', 'modifiedAt']), Date.now()),
        });
      }
    }
  } else if (isObj(value)) {
    if (isStr(value.active)) c.activeMemory = value.active;
    if (isStr(value.activeMemory)) c.activeMemory = value.activeMemory;
    if (Array.isArray(value.files)) collectMemory(value.files, c);
    for (const [name, v] of Object.entries(value)) {
      if (name === 'active' || name === 'activeMemory' || name === 'files') continue;
      if (isStr(v)) c.memoryFiles.push({ name: name.split('/').pop()!, description: '', content: v, updatedAt: Date.now() });
      else if (isObj(v) && isStr(v.content)) {
        c.memoryFiles.push({ name: name.split('/').pop()!, description: isStr(v.description) ? v.description : '', content: v.content, updatedAt: Date.now() });
      }
    }
  } else if (isStr(value)) {
    c.activeMemory = value;
  }
}

function harvestObject(obj: Record<string, unknown>, c: Collected, depth: number): void {
  if (depth > 2) return;
  for (const [k, v] of Object.entries(obj)) {
    const key = k.toLowerCase();
    if ((key === 'conversations' || key === 'chats') && Array.isArray(v)) c.convRaw.push(...v);
    else if (key === 'messages' && Array.isArray(v)) c.msgRaw.push(...v);
    else if (key === 'memory' || key === 'memories' || key === 'memoryfiles') collectMemory(v, c);
    else if (key === 'activememory' || key === 'active_memory') { if (isStr(v)) c.activeMemory = v; }
    else if ((key === 'settings' || key === 'preferences' || key === 'config') && isObj(v)) { c.settingsRaw.push(v); harvestObject(v, c, depth + 1); }
    else if (key === 'providers') {
      if (Array.isArray(v)) c.providersRaw.push(...v);
      else if (isObj(v)) for (const [id, cfg] of Object.entries(v)) if (isObj(cfg)) c.providersRaw.push({ id, ...cfg });
    } else if (key === 'apikeys' || key === 'api_keys' || key === 'keys' || key === 'secrets') collectKeysFrom(v, c);
    else if (isObj(v) && depth === 0 && (key === 'data' || key === 'export' || key === 'backup' || key === 'manifest')) harvestObject(v, c, depth + 1);
  }
}

function classifyJson(name: string, data: unknown, c: Collected): void {
  const base = name.split('/').pop()!.toLowerCase().replace(/\.json$/, '');
  if (Array.isArray(data)) {
    if (['conversations', 'chats', 'chat'].includes(base)) c.convRaw.push(...data);
    else if (base === 'messages') c.msgRaw.push(...data);
    else if (base === 'providers') c.providersRaw.push(...data);
    else if (['memory', 'memories', 'memory-files', 'memory_files'].includes(base)) collectMemory(data, c);
    else if (['keys', 'api-keys', 'api_keys', 'secrets'].includes(base)) collectKeysFrom(data, c);
    else {
      // Sniff by element shape.
      const first = data.find(isObj) as any;
      if (first && (first.role !== undefined || first.sender !== undefined) && (first.content !== undefined || first.text !== undefined)) c.msgRaw.push(...data);
      else if (first && (Array.isArray(first.messages) || first.title !== undefined)) c.convRaw.push(...data);
      else if (first && (first.baseUrl !== undefined || first.base_url !== undefined || first.apiKey !== undefined)) c.providersRaw.push(...data);
      else if (first && isStr(first.name) && isStr(first.content)) collectMemory(data, c);
      else c.warnings.push(`Ignored unrecognized entry "${name}".`);
    }
    return;
  }
  if (isObj(data)) {
    if (['settings', 'preferences', 'config', 'app-settings'].includes(base)) c.settingsRaw.push(data);
    if (['keys', 'api-keys', 'api_keys', 'secrets'].includes(base)) collectKeysFrom(data, c);
    if (['memory', 'memories'].includes(base)) collectMemory(data, c);
    if (base === 'providers') harvestObject({ providers: data }, c, 0);
    if (Array.isArray((data as any).messages) && ((data as any).title !== undefined || (data as any).id !== undefined)) {
      c.convRaw.push(data); // a single conversation object; its messages are embedded
      const { messages: _embedded, ...rest } = data as any;
      harvestObject(rest, c, 0);
    } else {
      harvestObject(data, c, 0);
    }
  }
}

function normalizeParts(raw: any, role: 'user' | 'assistant'): { text: string; parts: Part[] } {
  const parts: Part[] = [];
  const rawParts = Array.isArray(raw.parts) ? raw.parts : Array.isArray(raw.segments) ? raw.segments : Array.isArray(raw.content) ? raw.content : null;
  if (rawParts) {
    for (const p of rawParts) {
      if (isStr(p)) { parts.push({ type: 'text', text: p }); continue; }
      if (!isObj(p)) continue;
      const type = String(p.type ?? p.kind ?? 'text').toLowerCase();
      const text = firstStr(p, ['text', 'content', 'value']) ?? '';
      if (type === 'thought' || type === 'thinking' || type === 'reasoning') parts.push({ type: 'thought', text });
      else if (type === 'tool' || type === 'tool_call' || type === 'toolcall' || type === 'function_call') {
        const call: any = isObj(p.call) ? p.call : p;
        const args = call.arguments ?? call.args ?? call.input ?? '';
        parts.push({
          type: 'tool',
          call: { id: firstStr(call, ['id', 'callId']) ?? newId('t_'), name: firstStr(call, ['name', 'tool']) ?? 'tool', arguments: isStr(args) ? args : JSON.stringify(args) },
          status: p.status === 'error' ? 'error' : 'done',
          result: firstStr(p, ['result', 'output']),
        });
      } else if (text) parts.push({ type: 'text', text });
    }
  }
  const text = firstStr(raw, ['text', 'body']) ?? (isStr(raw.content) ? raw.content : undefined) ??
    parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
  if (role === 'assistant' && !parts.length && text) parts.push({ type: 'text', text });
  return { text: role === 'user' ? text : '', parts: role === 'user' ? [] : parts };
}

function normalizeAgora(c: Collected): ImportPayload {
  const now = Date.now();
  const conversations: Conversation[] = [];
  const convIds = new Set<string>();
  const embedded: any[] = [];
  c.convRaw.forEach((raw, i) => {
    if (!isObj(raw)) return;
    const id = firstStr(raw, ['id', 'conversationId', 'conversation_id', 'chatId', 'uuid']) ?? `src_c_${i}`;
    if (convIds.has(id)) return;
    convIds.add(id);
    const createdAt = parseTime(firstVal(raw, ['createdAt', 'created_at', 'timestamp', 'created']), now);
    conversations.push({
      id,
      title: (firstStr(raw, ['title', 'name']) ?? 'Imported chat').slice(0, 80),
      createdAt,
      updatedAt: parseTime(firstVal(raw, ['updatedAt', 'updated_at', 'modifiedAt', 'lastMessageAt']), createdAt),
      selected: isObj(raw.selected) ? (raw.selected as Record<string, string>) : isObj(raw.selectedChildren) ? (raw.selectedChildren as Record<string, string>) : {},
      providerId: resolveProviderId(firstStr(raw, ['providerId', 'provider_id', 'provider'])),
      model: firstStr(raw, ['model', 'modelId', 'model_id']),
    });
    if (Array.isArray(raw.messages)) for (const m of raw.messages) embedded.push({ ...(m as object), convId: id });
  });

  // Archives may carry messages both embedded and top-level; dedupe by source id.
  const seenMsg = new Set<string>();
  const rawMsgs = [...embedded, ...c.msgRaw].filter(isObj).filter((raw) => {
    const id = firstStr(raw, ['id', 'messageId', 'message_id', 'uuid']);
    if (!id) return true;
    const key = `${firstStr(raw, ['convId', 'conversationId', 'conversation_id', 'chatId']) ?? ''}:${id}`;
    if (seenMsg.has(key)) return false;
    seenMsg.add(key);
    return true;
  });
  const byConv = new Map<string, { raw: any; index: number }[]>();
  rawMsgs.forEach((raw, index) => {
    let convId = firstStr(raw, ['convId', 'conversationId', 'conversation_id', 'chatId', 'chat_id']);
    if (!convId) convId = conversations.length === 1 ? conversations[0].id : 'src_c_imported';
    if (!convIds.has(convId)) {
      convIds.add(convId);
      conversations.push({ id: convId, title: 'Imported chat', createdAt: now, updatedAt: now, selected: {} });
    }
    if (!byConv.has(convId)) byConv.set(convId, []);
    byConv.get(convId)!.push({ raw, index });
  });

  const messages: Message[] = [];
  for (const conv of conversations) {
    const list = (byConv.get(conv.id) ?? []).sort((a, b) =>
      parseTime(firstVal(a.raw, ['createdAt', 'created_at', 'timestamp']), a.index) -
      parseTime(firstVal(b.raw, ['createdAt', 'created_at', 'timestamp']), b.index) || a.index - b.index);
    const idsInConv = new Set(list.map(({ raw }, i) => firstStr(raw, ['id', 'messageId', 'message_id', 'uuid']) ?? `src_m_${conv.id}_${i}`));
    const position = new Map([...idsInConv].map((id, i) => [id, i]));
    let prevId: string | null = null;
    let prevTime = 0;
    list.forEach(({ raw, index }, i) => {
      const id = firstStr(raw, ['id', 'messageId', 'message_id', 'uuid']) ?? `src_m_${conv.id}_${i}`;
      const roleRaw = String(raw.role ?? raw.sender ?? raw.author ?? 'user').toLowerCase();
      const role: 'user' | 'assistant' = ['assistant', 'model', 'ai', 'bot'].includes(roleRaw) ? 'assistant' : 'user';
      const kindRaw = String(raw.kind ?? raw.type ?? '').toLowerCase();
      const isCompact = kindRaw === 'compact' || kindRaw === 'compaction';
      let parentId = firstStr(raw, ['parentId', 'parent_id', 'parentMessageId', 'parent']) ?? null;
      // Missing/unknown/self/later parents (or no parent field at all) chain to the
      // previous message, preserving order instead of dropping the message.
      if (parentId === null || !idsInConv.has(parentId) || parentId === id || (position.get(parentId) ?? 0) >= i) {
        parentId = prevId;
      }
      const createdAt = Math.max(parseTime(firstVal(raw, ['createdAt', 'created_at', 'timestamp']), conv.createdAt + index), prevTime + (prevId ? 1 : 0));
      prevTime = createdAt;
      const { text, parts } = normalizeParts(raw, role);
      const usageRaw = isObj(raw.usage) ? raw.usage : undefined;
      const usage = usageRaw ? {
        ...(isNum(firstVal(usageRaw, ['input', 'inputTokens', 'promptTokens', 'prompt_tokens'])) ? { input: firstVal(usageRaw, ['input', 'inputTokens', 'promptTokens', 'prompt_tokens']) as number } : {}),
        ...(isNum(firstVal(usageRaw, ['output', 'outputTokens', 'completionTokens', 'completion_tokens'])) ? { output: firstVal(usageRaw, ['output', 'outputTokens', 'completionTokens', 'completion_tokens']) as number } : {}),
      } : undefined;
      const attachments = Array.isArray(raw.attachments) ? raw.attachments.filter((a: any) =>
        isObj(a) && ['image', 'pdf', 'text'].includes(String(a.kind ?? a.type)) && (isStr(a.data) || isStr(a.text)))
        .map((a: any) => ({
          id: firstStr(a, ['id']) ?? newId('a_'), kind: String(a.kind ?? a.type) as 'image' | 'pdf' | 'text',
          name: firstStr(a, ['name', 'fileName']) ?? 'attachment', mime: firstStr(a, ['mime', 'mimeType']) ?? 'application/octet-stream',
          size: isNum(a.size) ? a.size : 0, ...(isStr(a.data) ? { data: a.data } : {}), ...(isStr(a.text) ? { text: a.text } : {}),
        })) : undefined;
      messages.push({
        id, convId: conv.id, parentId, role,
        text: isCompact && !text ? parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('') : text,
        parts, createdAt,
        status: String(raw.status ?? raw.state ?? '').toLowerCase() === 'error' ? 'error' : 'done',
        providerId: resolveProviderId(firstStr(raw, ['providerId', 'provider_id', 'provider'])),
        model: firstStr(raw, ['model', 'modelId', 'model_id']),
        ...(attachments?.length ? { attachments } : {}),
        ...(usage && Object.keys(usage).length ? { usage } : {}),
        ...(isCompact ? {
          kind: 'compact' as const,
          compact: {
            coversThroughId: firstStr(isObj(raw.compact) ? raw.compact : raw, ['coversThroughId', 'covers_through_id', 'throughMessageId']) ?? parentId ?? id,
            coversCount: isNum(raw.compact?.coversCount) ? raw.compact.coversCount : 0,
            createdBy: raw.compact?.createdBy === 'auto' ? 'auto' as const : 'manual' as const,
          },
        } : {}),
      });
      prevId = id;
    });
    if (list.length) {
      const times = messages.filter((m) => m.convId === conv.id).map((m) => m.createdAt);
      if (conv.createdAt === now) conv.createdAt = Math.min(...times);
      conv.updatedAt = Math.max(conv.updatedAt === conv.createdAt ? 0 : conv.updatedAt, Math.max(...times));
    }
    // Keep only selections that point at real messages in this conversation.
    conv.selected = Object.fromEntries(Object.entries(conv.selected).filter(([k, v]) =>
      (k === 'root' || idsInConv.has(k)) && isStr(v) && idsInConv.has(v)));
  }

  // Settings: explicit settings objects first, then provider-derived values.
  const settingsPatch: Partial<Settings> = {};
  for (const raw of c.settingsRaw) {
    collectKeysFrom(firstVal(raw, ['apiKeys', 'api_keys', 'keys', 'secrets']), c);
    Object.assign(settingsPatch, sanitizeSettings(raw));
    if (settingsPatch.defaultProviderId) settingsPatch.defaultProviderId = resolveProviderId(settingsPatch.defaultProviderId);
  }
  const providerUrls: Record<string, string> = { ...(settingsPatch.providerUrls ?? {}) };
  const models: Record<string, string[]> = { ...(settingsPatch.models ?? {}) };
  const customProviders = [...(settingsPatch.customProviders ?? [])];
  for (const raw of c.providersRaw) {
    if (!isObj(raw)) continue;
    const providerId = resolveProviderId(firstStr(raw, ['id', 'providerId', 'provider_id', 'name', 'label']));
    if (!providerId) continue;
    const key = firstStr(raw, ['apiKey', 'api_key', 'key', 'secret']);
    if (key) c.keys.push({ providerId, key: key.trim() });
    const baseUrl = firstStr(raw, ['baseUrl', 'base_url', 'url', 'endpoint']);
    const isBuiltIn = BUILT_IN_PROVIDERS.some((p) => p.id === providerId);
    if (baseUrl && isBuiltIn) providerUrls[providerId] = baseUrl;
    else if (baseUrl && !customProviders.some((p) => p.id === providerId)) {
      const protoRaw = String(raw.protocol ?? raw.type ?? 'openai').toLowerCase();
      const protocol = protoRaw.includes('anthropic') || protoRaw.includes('claude') ? 'anthropic'
        : protoRaw.includes('gemini') || protoRaw.includes('google') ? 'gemini' : 'openai';
      customProviders.push({ id: providerId, label: firstStr(raw, ['label', 'name']) ?? providerId, protocol, baseUrl });
    }
    const modelList = Array.isArray(raw.models) ? raw.models.filter(isStr) : isStr(raw.model) ? [raw.model] : isStr(raw.modelId) ? [raw.modelId] : [];
    if (modelList.length) models[providerId] = [...new Set([...(models[providerId] ?? []), ...modelList])];
    if (raw.isDefault === true || raw.default === true) {
      settingsPatch.defaultProviderId = providerId;
      if (modelList[0]) settingsPatch.defaultModel = modelList[0];
    }
  }
  if (Object.keys(providerUrls).length) settingsPatch.providerUrls = providerUrls;
  if (Object.keys(models).length) settingsPatch.models = models;
  if (customProviders.length) settingsPatch.customProviders = customProviders;

  // Dedupe memory files by name (last wins) and keys by provider (last wins).
  const memoryByName = new Map(c.memoryFiles.map((f) => [f.name, f]));
  return {
    conversations, messages,
    memoryFiles: [...memoryByName.values()],
    activeMemory: c.activeMemory,
    settingsPatch,
  };
}

/**
 * Imports an Android `.agora` export (ZIP). Conversations/messages/memory/settings are
 * mapped onto PWA shapes and stored as new copies. API keys in the archive are skipped
 * unless BOTH importKeys and keysWarningAcknowledged are set; asking for keys without
 * the acknowledgement is an error, never a silent import.
 */
export async function importAgoraZip(input: ArrayBuffer | Uint8Array, opts: AgoraImportOptions = {}): Promise<ImportResult> {
  if (opts.importKeys && !opts.keysWarningAcknowledged) {
    throw new Error(`Refusing to import API keys without explicit acknowledgement. ${AGORA_KEY_WARNING}`);
  }
  const entries = await readZipEntries(input);
  const c: Collected = { convRaw: [], msgRaw: [], memoryFiles: [], settingsRaw: [], providersRaw: [], keys: [], warnings: [] };
  const decoder = new TextDecoder();
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/');
    const lower = name.toLowerCase();
    const base = lower.split('/').pop()!;
    if (lower.endsWith('.json')) {
      try {
        classifyJson(name, JSON.parse(decoder.decode(entry.bytes)), c);
      } catch {
        c.warnings.push(`Ignored entry "${name}": not valid JSON.`);
      }
    } else if (/\.(md|markdown|txt)$/.test(lower)) {
      const text = decoder.decode(entry.bytes);
      if (/active[-_ ]?memory/.test(base)) c.activeMemory = text;
      else if (lower.includes('memory/') || lower.startsWith('memory')) {
        c.memoryFiles.push({ name: name.split('/').pop()!, description: '', content: text, updatedAt: Date.now() });
      } else c.warnings.push(`Ignored unrecognized entry "${name}".`);
    } else {
      c.warnings.push(`Ignored unrecognized entry "${name}".`);
    }
  }

  const payload = normalizeAgora(c);
  const keysByProvider = new Map(c.keys.map((k) => [k.providerId, k.key]));
  const hasData = payload.conversations.length || payload.messages.length || payload.memoryFiles.length ||
    payload.activeMemory?.trim() || Object.keys(payload.settingsPatch).length || keysByProvider.size;
  if (!hasData) throw new Error('This .agora file contains no conversations, messages, memory, settings or keys that can be imported.');

  const r = await storeImported(payload);
  const warnings = [...c.warnings];
  let keysImported = 0;
  let keysSkipped = 0;
  if (keysByProvider.size && opts.importKeys && opts.keysWarningAcknowledged) {
    for (const [providerId, key] of keysByProvider) {
      try {
        await setSecret(secretName.provider(providerId), key);
        keysImported++;
      } catch (e) {
        warnings.push(`Could not store the imported key for ${providerId}: ${(e as Error)?.message ?? String(e)}`);
      }
    }
  } else if (keysByProvider.size) {
    keysSkipped = keysByProvider.size;
    warnings.push(`${keysSkipped} API key(s) in this file were NOT imported. ${AGORA_KEY_WARNING}`);
  }
  return {
    conversations: r.conversations, messages: r.messages, memoryFiles: r.memoryFiles,
    settingsApplied: r.settingsApplied, keysImported, keysSkipped, warnings,
  };
}

// --- ChatGPT / Claude export import (Android GptChatImporter/ClaudeChatImporter parity)
function linearConv(title: string, turns: { role: 'user' | 'assistant'; text: string; at: number }[], createdAt: number)
  : { conv: Conversation; msgs: Message[] } | null {
  const clean = turns.filter((t) => t.text.trim());
  if (!clean.length) return null;
  const convId = newId('src_c_');
  const msgs: Message[] = [];
  let parent: string | null = null;
  const selected: Record<string, string> = {};
  clean.forEach((t, i) => {
    const id = newId('src_m_');
    msgs.push({
      id, convId, parentId: parent, role: t.role, text: t.role === 'user' ? t.text : '',
      parts: t.role === 'assistant' ? [{ type: 'text', text: t.text }] : [],
      createdAt: t.at || createdAt + i, status: 'done',
    });
    selected[parent ?? 'root'] = id;
    parent = id;
  });
  return { conv: { id: convId, title: (title || 'Imported chat').slice(0, 80), createdAt, updatedAt: clean[clean.length - 1].at || createdAt, selected }, msgs };
}

export function parseChatGptExport(data: unknown): { conversations: Conversation[]; messages: Message[] } {
  const list = Array.isArray(data) ? data : [];
  const conversations: Conversation[] = [], messages: Message[] = [];
  for (const c of list as any[]) {
    if (!isObj(c) || !isObj(c.mapping)) continue;
    // Walk current_node ancestry when present, else all nodes by create_time.
    let nodes: any[] = [];
    if (isStr(c.current_node) && isObj(c.mapping[c.current_node])) {
      let cur: any = c.mapping[c.current_node];
      const chain: any[] = [];
      while (cur) { chain.unshift(cur); cur = isStr(cur.parent) ? c.mapping[cur.parent] : null; }
      nodes = chain;
    } else nodes = Object.values(c.mapping);
    const turns = nodes.map((n: any) => {
      const m = n?.message;
      const role = m?.author?.role;
      const parts = Array.isArray(m?.content?.parts) ? m.content.parts.filter(isStr).join('\n') : '';
      return { role: role === 'user' ? 'user' as const : 'assistant' as const, text: role === 'system' ? '' : parts,
        at: isNum(m?.create_time) ? m.create_time * 1000 : 0 };
    }).filter((t) => t.text.trim());
    const built = linearConv(isStr(c.title) ? c.title : 'ChatGPT chat', turns,
      isNum(c.create_time) ? c.create_time * 1000 : Date.now());
    if (built) { conversations.push(built.conv); messages.push(...built.msgs); }
  }
  return { conversations, messages };
}

export function parseClaudeExport(data: unknown): { conversations: Conversation[]; messages: Message[] } {
  const list = Array.isArray(data) ? data : isObj(data) && Array.isArray((data as any).conversations) ? (data as any).conversations : [];
  const conversations: Conversation[] = [], messages: Message[] = [];
  for (const c of list as any[]) {
    if (!isObj(c) || !Array.isArray(c.chat_messages)) continue;
    const turns = c.chat_messages.map((m: any) => {
      const text = isStr(m?.text) && m.text.trim() ? m.text
        : Array.isArray(m?.content) ? m.content.filter((x: any) => x?.type === 'text' && isStr(x.text)).map((x: any) => x.text).join('\n') : '';
      return { role: m?.sender === 'human' ? 'user' as const : 'assistant' as const, text,
        at: isStr(m?.created_at) ? Date.parse(m.created_at) || 0 : 0 };
    });
    const built = linearConv(isStr(c.name) ? c.name : 'Claude chat', turns,
      isStr(c.created_at) ? Date.parse(c.created_at) || Date.now() : Date.now());
    if (built) { conversations.push(built.conv); messages.push(...built.msgs); }
  }
  return { conversations, messages };
}

async function importForeign(data: unknown): Promise<ImportResult | null> {
  for (const parse of [parseChatGptExport, parseClaudeExport]) {
    const { conversations, messages } = parse(data);
    if (conversations.length) {
      const r = await storeImported({ conversations, messages, memoryFiles: [], settingsPatch: {} });
      return { conversations: r.conversations, messages: r.messages };
    }
  }
  return null;
}

/** Imports either a PWA JSON export or an Android `.agora` ZIP, by content. */
export async function importAny(data: string | ArrayBuffer | Uint8Array, opts: AgoraImportOptions = {}): Promise<ImportResult> {
  if (typeof data !== 'string' && isZipData(data)) return importAgoraZip(data, opts);
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data instanceof Uint8Array ? data : new Uint8Array(data));
  return importAll(text);
}
