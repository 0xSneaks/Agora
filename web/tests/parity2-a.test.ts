import { beforeEach, describe, expect, it } from 'vitest';
import { chatStore, initChat, openChat, send, setConversationSettings } from '../src/core/chat';
import { listConversations, saveConversation } from '../src/core/conversations';
import { DB_NAME, resetDbConnection } from '../src/core/db';
import { resolveGenerationSettings, sanitizeConversationSettings } from '../src/core/generate';
import { getSecret, secretName, setSecret } from '../src/core/secrets';
import { DEFAULT_SETTINGS, settingsStore } from '../src/core/settings';
import {
  ASK_USER_TOOL, answerAskUser, askUserStore, dismissAskUser, executeAskUser,
  installToolHost, normalizeAskUserArgs,
} from '../src/core/tools/host';
import type { Conversation } from '../src/core/types';
import { mockFetch, sse, streamOf } from './helpers';

let seq = 0;
const conv = (patch: Partial<Conversation> = {}): Conversation => ({
  id: `c_parity2a_${seq++}`,
  title: 'Parity A',
  createdAt: 1,
  updatedAt: 1,
  selected: {},
  providerId: 'anthropic',
  model: 'claude-test',
  ...patch,
});

const quietSettings = (patch: Partial<typeof DEFAULT_SETTINGS> = {}) => {
  settingsStore.set({
    ...DEFAULT_SETTINGS,
    memoryEnabled: false,
    ragEnabled: false,
    searchProvider: 'off',
    skills: [],
    mcpServers: [],
    imageGenEnabled: false,
    autoCompact: false,
    ...patch,
  });
};

beforeEach(async () => {
  resetDbConnection();
  await new Promise((r) => { const d = indexedDB.deleteDatabase(DB_NAME); d.onsuccess = d.onerror = r; });
  quietSettings();
  expect(askUserStore.get().pending).toEqual([]);
});

describe('per-conversation settings resolution', () => {
  const defaults = { temperature: 0.7, maxTokens: 4096, systemPrompt: 'global', thinking: true, nativeSearch: true };

  it('inherits every field when there are no overrides', () => {
    expect(resolveGenerationSettings(undefined, defaults)).toEqual(defaults);
    expect(resolveGenerationSettings({}, defaults)).toEqual(defaults);
  });

  it('overrides field by field, including false and empty system prompt', () => {
    expect(resolveGenerationSettings(
      { temperature: 0.2, systemPrompt: '', thinking: false, nativeSearch: false },
      defaults,
    )).toEqual({ temperature: 0.2, maxTokens: 4096, systemPrompt: '', thinking: false, nativeSearch: false });
    expect(resolveGenerationSettings({ maxTokens: 1234, systemPrompt: 'be terse' }, defaults))
      .toMatchObject({ maxTokens: 1234, systemPrompt: 'be terse', temperature: 0.7 });
  });

  it('sanitizes invalid values instead of sending them to a provider', () => {
    expect(sanitizeConversationSettings({
      temperature: 99, maxTokens: 12.9, systemPrompt: 'x', thinking: false,
    })).toEqual({ temperature: 2, maxTokens: 12, systemPrompt: 'x', thinking: false });
    expect(sanitizeConversationSettings({
      temperature: Number.NaN, maxTokens: -5,
      // Malformed imported data must not become an override.
      systemPrompt: 42 as unknown as string, thinking: 'yes' as unknown as boolean,
    })).toEqual({});
    expect(sanitizeConversationSettings(undefined)).toEqual({});
  });

  it('persists overrides on the conversation and clears them back to inherit', async () => {
    const c = conv();
    await saveConversation(c);
    await initChat();
    await openChat(c.id);

    await setConversationSettings({ temperature: 0.2, maxTokens: 1234, systemPrompt: '', thinking: false, nativeSearch: true });
    expect(chatStore.get().conversations.find((x) => x.id === c.id)?.settings)
      .toEqual({ temperature: 0.2, maxTokens: 1234, systemPrompt: '', thinking: false, nativeSearch: true });
    expect((await listConversations()).find((x) => x.id === c.id)?.settings?.systemPrompt).toBe('');

    await setConversationSettings({ temperature: undefined, systemPrompt: undefined });
    expect((await listConversations()).find((x) => x.id === c.id)?.settings)
      .toEqual({ maxTokens: 1234, thinking: false, nativeSearch: true });

    await setConversationSettings({ maxTokens: undefined, thinking: undefined, nativeSearch: undefined });
    expect((await listConversations()).find((x) => x.id === c.id)?.settings).toBeUndefined();
  });
});

describe('ask_user tool', () => {
  it('normalizes options, dedupes, caps and forces free text when there are no options', () => {
    expect(normalizeAskUserArgs({
      question: '  Pick one? ',
      options: [' Red ', 'red', { label: 'Blue', description: ' calm ' }, '', 42],
      allow_free_text: false,
    })).toEqual({
      question: 'Pick one?',
      options: [{ label: 'Red' }, { label: 'Blue', description: 'calm' }],
      allowFreeText: false,
    });
    expect(normalizeAskUserArgs({ question: 'Why?', allow_free_text: false }))
      .toEqual({ question: 'Why?', options: [], allowFreeText: true });
    expect(normalizeAskUserArgs({ question: '  ' })).toBeNull();
    expect(normalizeAskUserArgs({})).toBeNull();
  });

  it('publishes the question and returns the chosen answer as the tool result', async () => {
    const pending = executeAskUser(
      { question: 'Which color?', options: ['Red', 'Blue'] },
      new AbortController().signal,
      'c1',
    );
    const [request] = askUserStore.get().pending;
    expect(request).toMatchObject({ convId: 'c1', question: 'Which color?', allowFreeText: true });
    expect(request.options.map((o) => o.label)).toEqual(['Red', 'Blue']);

    expect(answerAskUser(request.id, '  Blue  ')).toBe(true);
    await expect(pending).resolves.toBe('User answered: Blue');
    expect(askUserStore.get().pending).toEqual([]);
    expect(answerAskUser(request.id, 'Red')).toBe(false); // already settled
  });

  it('dismissal and abort both settle and withdraw the prompt', async () => {
    const dismissed = executeAskUser({ question: 'Sure?' }, new AbortController().signal);
    dismissAskUser(askUserStore.get().pending[0].id);
    await expect(dismissed).resolves.toMatch(/dismissed the question/);
    expect(askUserStore.get().pending).toEqual([]);

    const ctrl = new AbortController();
    const aborted = executeAskUser({ question: 'Sure?' }, ctrl.signal);
    const rejection = expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    ctrl.abort();
    await rejection;
    expect(askUserStore.get().pending).toEqual([]);
  });

  it('returns an error result (not a hang) for a missing question', async () => {
    await expect(executeAskUser({}, new AbortController().signal))
      .resolves.toMatch(/requires a non-empty "question"/);
    expect(askUserStore.get().pending).toEqual([]);
  });

  it('exposes a tool definition requiring a question (offered end-to-end below)', () => {
    expect(ASK_USER_TOOL.name).toBe('ask_user');
    expect(ASK_USER_TOOL.parameters).toMatchObject({ required: ['question'] });
  });
});

describe('generation uses per-conversation overrides (end to end, mocked provider)', () => {
  const anthropicText = (text: string) => new Response(streamOf(sse([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  ], false)));

  async function openSeeded(c: Conversation) {
    await saveConversation(c);
    await initChat();
    await openChat(c.id);
    await setSecret(secretName.provider('anthropic'), 'sk-ant-test');
    expect(await getSecret(secretName.provider('anthropic'))).toBe('sk-ant-test');
    installToolHost();
  }

  it('sends override temperature/maxTokens/system/thinking/nativeSearch, not the globals', async () => {
    quietSettings({
      systemPrompt: 'global prompt', temperature: 0.9, maxTokens: 999,
      thinkingEnabled: true, nativeSearch: false,
    });
    const c = conv({
      settings: { temperature: 0.2, maxTokens: 1234, systemPrompt: 'chat prompt', thinking: false, nativeSearch: true },
    });
    await openSeeded(c);
    const calls = mockFetch(() => anthropicText('ok'));

    await send('hello');

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.system).toBe('chat prompt');
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(1234);
    expect(body.thinking).toBeUndefined();
    const toolNames = (body.tools as { name: string }[]).map((t) => t.name);
    expect(toolNames).toContain('ask_user');
    expect(toolNames).toContain('web_search'); // native search turned ON by the override
  });

  it('explicit empty system prompt + nativeSearch off beat global prompt/search', async () => {
    quietSettings({ systemPrompt: 'global prompt', nativeSearch: true, thinkingEnabled: false });
    const c = conv({ settings: { systemPrompt: '', nativeSearch: false } });
    await openSeeded(c);
    const calls = mockFetch(() => anthropicText('ok'));

    await send('hello');

    const body = JSON.parse(String(calls[0].init.body));
    expect(body.system).toBeUndefined();
    const toolNames = (body.tools as { name: string }[]).map((t) => t.name);
    expect(toolNames).toContain('ask_user');
    expect(toolNames).not.toContain('web_search');
  });

  it('model asks, user answers, answer returns as the tool result in the next round', async () => {
    quietSettings({ thinkingEnabled: false });
    const c = conv();
    await openSeeded(c);
    let round = 0;
    const calls = mockFetch(() => {
      round++;
      if (round === 1) {
        return new Response(streamOf(sse([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_ask', name: 'ask_user' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"question":"Which color?","options":["Red","Blue"]}' } },
          { type: 'content_block_stop', index: 0 },
        ], false)));
      }
      return anthropicText('Blue it is.');
    });

    const sending = send('pick a color');
    // Wait for the prompt to be published, then answer it like the dialog does.
    for (let i = 0; i < 200 && askUserStore.get().pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const [request] = askUserStore.get().pending;
    expect(request).toMatchObject({ question: 'Which color?', convId: c.id });
    expect(answerAskUser(request.id, 'Blue')).toBe(true);
    await sending;

    expect(calls).toHaveLength(2);
    const second = JSON.parse(String(calls[1].init.body));
    expect(JSON.stringify(second.messages)).toContain('User answered: Blue');
    expect(JSON.stringify(second.messages)).toContain('tu_ask');
    const assistant = [...chatStore.get().messages.values()].find((m) => m.role === 'assistant');
    expect(assistant?.status).toBe('done');
    expect(assistant?.parts).toContainEqual(expect.objectContaining({
      type: 'tool', status: 'done', result: 'User answered: Blue',
    }));
  });
});
