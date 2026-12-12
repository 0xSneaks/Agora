import { beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, getAll, kv, put, resetDbConnection } from '../src/core/db';
import { exportAll, importAll, importAgoraZip, importAny } from '../src/core/backup';
import { getSecret, setSecret } from '../src/core/secrets';
import type { MemoryFile } from '../src/core/tools/memory';
import { activePath } from '../src/core/tree';
import type { Conversation, Message } from '../src/core/types';

beforeEach(async () => {
  resetDbConnection();
  await new Promise((r) => { const d = indexedDB.deleteDatabase(DB_NAME); d.onsuccess = d.onerror = r; });
});

const msg = (id: string, parentId: string | null, t: number, role: 'user' | 'assistant'): Message =>
  ({ id, convId: 'c1', parentId, role, text: role === 'user' ? id : '', parts: role === 'assistant' ? [{ type: 'text', text: id }] : [], createdAt: t, status: 'done' });

describe('export / import', () => {
  it('round-trips chats and branches with fresh ids and never includes keys', async () => {
    const conv: Conversation = { id: 'c1', title: 'Chat', createdAt: 1, updatedAt: 2, selected: { root: 'u1', u1: 'a1' } };
    await put('conversations', conv);
    for (const m of [msg('u1', null, 1, 'user'), msg('a1', 'u1', 2, 'assistant'), msg('a2', 'u1', 3, 'assistant')]) await put('messages', m);
    await kv.set('memory.active', 'likes neon');
    await setSecret('key:openai', 'sk-should-not-export-123456');

    const json = JSON.stringify(await exportAll());
    expect(json).not.toContain('sk-should-not-export');

    const r = await importAll(json);
    expect(r).toEqual({ conversations: 1, messages: 3 });
    const convs = await getAll<Conversation>('conversations');
    expect(convs).toHaveLength(2);
    const copy = convs.find((c) => c.id !== 'c1')!;
    const msgs = (await getAll<Message>('messages')).filter((m) => m.convId === copy.id);
    expect(msgs).toHaveLength(3);
    // The selected branch (a1, not the newer a2) is preserved through id remapping.
    expect(activePath(copy, msgs).map((m) => m.role === 'user' ? m.text : (m.parts[0] as { text: string }).text)).toEqual(['u1', 'a1']);
  });

  it('rejects other files', async () => {
    await expect(importAll('{"hello":1}')).rejects.toThrow(/not a 0x Sneaky Alpha/);
    await expect(importAll('nope')).rejects.toThrow(/JSON/);
  });
});

// --- Synthetic ZIP fixture builder (store + deflate), independent CRC-32. ---
function crc32Test(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function buildZip(entries: { name: string; text: string; deflate?: boolean }[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const raw = enc.encode(e.text);
    const data = e.deflate ? await deflateRaw(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const crc = crc32Test(raw);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(8, method, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(10, method, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, raw.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

async function agoraFixture(): Promise<Uint8Array> {
  return buildZip([
    {
      name: 'conversations.json', deflate: true,
      text: JSON.stringify([{
        id: 'ac1', title: 'Android chat', created_at: 1_700_000_000, updated_at: 1_700_000_100,
        provider: 'Open Router', model: 'some/model', selected: { u1: 'a1' },
      }]),
    },
    {
      name: 'messages.json', deflate: true,
      text: JSON.stringify([
        { id: 'u1', conversationId: 'ac1', parent_id: null, sender: 'USER', content: 'hello', timestamp: 1_700_000_001 },
        { id: 'a1', conversationId: 'ac1', parent_id: 'u1', sender: 'MODEL', content: 'hi there', timestamp: 1_700_000_002, usage: { prompt_tokens: 12, completion_tokens: 3 } },
        { id: 'a2', conversationId: 'ac1', parent_id: 'u1', sender: 'MODEL', content: 'alternate', timestamp: 1_700_000_003 },
        { id: 'u2', conversationId: 'ac1', parent_id: 'a1', sender: 'USER', content: 'again', timestamp: 1_700_000_004 },
      ]),
    },
    { name: 'memory/notes.md', deflate: true, text: '# Notes\nlikes neon' },
    { name: 'active_memory.md', text: 'active stuff' },
    {
      name: 'settings.json',
      text: JSON.stringify({ system_prompt: 'be terse', temperature: 0.5, apiKeys: { openai: 'sk-android-openai' } }),
    },
    {
      name: 'providers.json',
      text: JSON.stringify([
        { id: 'Open Router', base_url: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-android', models: ['some/model'] },
        { name: 'My Server', base_url: 'https://example.test/v1', type: 'openai' },
      ]),
    },
    { name: 'random.bin', text: 'junk' },
  ]);
}

describe('settings in PWA export', () => {
  it('exports whitelisted settings only and import merges them back', async () => {
    await kv.set('settings', { systemPrompt: 'be kind', temperature: 0.7, apiKey: 'sk-should-not-export', theme: 'dark' });
    const data = await exportAll();
    expect(data.settings).toMatchObject({ systemPrompt: 'be kind', temperature: 0.7, theme: 'dark' });
    expect(JSON.stringify(data)).not.toContain('sk-should-not-export');

    await kv.set('settings', { systemPrompt: 'old', maxTokens: 123 });
    const r = await importAll(JSON.stringify(data));
    expect(r.settingsApplied).toBe(true);
    const saved = await kv.get<Record<string, unknown>>('settings');
    expect(saved).toMatchObject({ systemPrompt: 'be kind', temperature: 0.7, maxTokens: 123 });
  });
});

describe('Android .agora ZIP import', () => {
  it('maps conversations/messages/memory/settings and skips keys by default', async () => {
    const r = await importAgoraZip(await agoraFixture());
    expect(r).toMatchObject({ conversations: 1, messages: 4, memoryFiles: 1, settingsApplied: true, keysImported: 0, keysSkipped: 2 });
    expect(r.warnings?.join(' ')).toMatch(/NOT imported/);
    expect(r.warnings?.join(' ')).toMatch(/unencrypted/);
    expect(await getSecret('key:openai')).toBeUndefined();
    expect(await getSecret('key:openrouter')).toBeUndefined();

    const convs = await getAll<Conversation>('conversations');
    expect(convs).toHaveLength(1);
    expect(convs[0]).toMatchObject({ title: 'Android chat', providerId: 'openrouter', model: 'some/model' });
    const msgs = (await getAll<Message>('messages')).filter((m) => m.convId === convs[0].id);
    // Selected branch a1 (not the newer a2) survives id remapping.
    expect(activePath(convs[0], msgs).map((m) => m.role === 'user' ? m.text : (m.parts[0] as { text: string }).text))
      .toEqual(['hello', 'hi there', 'again']);
    expect(msgs.find((m) => m.usage)?.usage).toEqual({ input: 12, output: 3 });

    const memory = await getAll<MemoryFile>('memory');
    expect(memory).toEqual([expect.objectContaining({ name: 'notes.md', content: '# Notes\nlikes neon' })]);
    expect(await kv.get('memory.active')).toBe('active stuff');

    const saved = await kv.get<any>('settings');
    expect(saved.systemPrompt).toBe('be terse');
    expect(saved.temperature).toBe(0.5);
    expect(saved.providerUrls.openrouter).toBe('https://openrouter.ai/api/v1');
    expect(saved.customProviders).toEqual([expect.objectContaining({ id: 'my-server', baseUrl: 'https://example.test/v1' })]);
    expect(saved.models.openrouter).toEqual(['some/model']);
    expect(JSON.stringify(saved)).not.toContain('sk-');
  });

  it('imports keys only behind the explicit warning acknowledgement', async () => {
    const zip = await agoraFixture();
    await expect(importAgoraZip(zip, { importKeys: true })).rejects.toThrow(/acknowledgement/);
    const r = await importAny(zip, { importKeys: true, keysWarningAcknowledged: true });
    expect(r.keysImported).toBe(2);
    expect(r.keysSkipped).toBe(0);
    expect(await getSecret('key:openai')).toBe('sk-android-openai');
    expect(await getSecret('key:openrouter')).toBe('sk-or-android');
  });

  it('rejects non-ZIP, empty, and CRC-corrupt archives', async () => {
    await expect(importAgoraZip(new TextEncoder().encode('not a zip at all........'))).rejects.toThrow(/Not a ZIP/);
    await expect(importAgoraZip(await buildZip([{ name: 'x.txt', text: 'hi' }]))).rejects.toThrow(/no conversations/);
    const zip = await buildZip([{ name: 'settings.json', text: '{"temperature":1}' }]);
    const corrupt = zip.slice();
    corrupt[45] ^= 0xff; // inside the stored entry data (30-byte header + 13-byte name)
    await expect(importAgoraZip(corrupt)).rejects.toThrow(/CRC|Corrupt/);
  });
});
