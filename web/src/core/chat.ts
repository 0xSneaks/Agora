// Chat engine: conversations, branching operations, generation and stop. Licensed under GPL-3.0.
import { deleteConversation, deleteMessages, listConversations, loadMessages, saveConversation, saveMessage, saveTurn } from './conversations';
import { runTurn, historyToWire, resolveGenerationSettings, sanitizeConversationSettings } from './generate';
import { newId } from './providers/http';
import { adapterFor } from './providers/catalog';
import { redact } from './redact';
import { getSecret, secretName } from './secrets';
import { baseUrlFor, providerById, settingsStore } from './settings';
import { createStore } from './store';
import { activePath, keyOf, selectSibling } from './tree';
import { renderPrompt, resolveSystemPrompt } from './library';
import { autoBackupOnMessage } from './backup';
import type { Attachment, ChatRequest, Conversation, ConversationSettings, Message, TokenUsage, ToolCall, ToolDef } from './types';
import { readsPdf } from './attachments';
import {
  COMPACT_SYSTEM_PROMPT, compactionRequestMessages, contextBudget, estimateTokens, makeCompactNode, planCompaction,
  type ContextBudget, type PlanOptions,
} from './compaction';

export type { ContextBudget };

export interface ToolHost {
  /** Tools offered for this request and the system-prompt additions they need. */
  prepare(conv: Conversation): Promise<{ tools: ToolDef[]; system: string[]; nativeSearch: boolean }>;
  execute(call: ToolCall, signal: AbortSignal): Promise<string>;
}

let toolHost: ToolHost = {
  prepare: async () => ({ tools: [], system: [], nativeSearch: false }),
  execute: async (call) => `Unknown tool: ${call.name}`,
};
export function setToolHost(host: ToolHost) {
  toolHost = host;
}

export interface ChatState {
  conversations: Conversation[];
  currentId: string | null;
  /** Messages of the current conversation by id. */
  messages: Map<string, Message>;
  /** Conversation ids with a running generation. */
  running: Set<string>;
  version: number;
}

export const chatStore = createStore<ChatState>({ conversations: [], currentId: null, messages: new Map(), running: new Set(), version: 0 });

const cache = new Map<string, Map<string, Message>>();
const controllers = new Map<string, AbortController>();

function bump(patch: Partial<ChatState> = {}) {
  chatStore.update((s) => ({ ...s, ...patch, version: s.version + 1 }));
}

function current(): Conversation | undefined {
  const s = chatStore.get();
  return s.conversations.find((c) => c.id === s.currentId);
}

function upsertConv(conv: Conversation) {
  const list = chatStore.get().conversations.filter((c) => c.id !== conv.id);
  list.unshift(conv);
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  bump({ conversations: list });
}

export async function initChat(): Promise<void> {
  const conversations = await listConversations();
  bump({ conversations });
}

async function messagesFor(convId: string): Promise<Map<string, Message>> {
  let map = cache.get(convId);
  if (!map) {
    map = new Map((await loadMessages(convId)).map((m) => [m.id, m]));
    // A turn left streaming by a closed app is shown as stopped, never as still running.
    for (const m of map.values()) {
      if (m.status === 'streaming' && !controllers.has(convId)) {
        m.status = 'stopped';
        saveMessage(m);
      }
    }
    cache.set(convId, map);
  }
  return map;
}

export async function openChat(id: string | null): Promise<void> {
  if (id === null) {
    bump({ currentId: null, messages: new Map() });
    return;
  }
  const messages = await messagesFor(id);
  bump({ currentId: id, messages });
}

export function newChat(): void {
  bump({ currentId: null, messages: new Map() });
}

export function visiblePath(): Message[] {
  const s = chatStore.get();
  const conv = current();
  return conv ? activePath(conv, s.messages.values()) : [];
}

function defaultModel(): { providerId?: string; model?: string } {
  const s = settingsStore.get();
  return { providerId: s.defaultProviderId, model: s.defaultModel };
}

export function currentModel(): { providerId?: string; model?: string } {
  const conv = current();
  return conv?.providerId && conv.model ? { providerId: conv.providerId, model: conv.model } : defaultModel();
}

export async function setConversationModel(providerId: string, model: string): Promise<void> {
  const conv = current();
  if (!conv) return;
  const next = { ...conv, providerId, model };
  upsertConv(next);
  await saveConversation(next);
}

export async function setConversationPrompt(promptId: string | undefined): Promise<void> {
  const conv = current();
  if (!conv) return;
  const next = { ...conv, promptId };
  upsertConv(next);
  await saveConversation(next);
}

/**
 * Merges generation overrides into the open conversation. A field set to
 * `undefined` (or an invalid value) clears that override back to inheriting
 * the app-wide setting; `false` / `''` are stored as explicit overrides.
 */
export async function setConversationSettings(patch: Partial<ConversationSettings>): Promise<void> {
  const conv = current();
  if (!conv) return;
  const merged = sanitizeConversationSettings({ ...conv.settings, ...patch });
  const next: Conversation = { ...conv, settings: Object.keys(merged).length ? merged : undefined };
  upsertConv(next);
  await saveConversation(next);
}

/** Fork: copy the visible path up to `msgId` (or whole path) into a new chat. */
export async function forkConversation(msgId?: string): Promise<string | null> {
  const conv = current();
  if (!conv || controllers.has(conv.id)) return null;
  const path = visiblePath();
  const cut = msgId ? path.findIndex((m) => m.id === msgId) : path.length - 1;
  if (cut < 0) return null;
  const slice = path.slice(0, cut + 1);
  const now = Date.now();
  const fork: Conversation = {
    id: newId('c_'), title: `${conv.title} (fork)`.slice(0, 80), createdAt: now, updatedAt: now,
    selected: {}, providerId: conv.providerId, model: conv.model, promptId: conv.promptId,
    ...(conv.settings ? { settings: { ...conv.settings } } : {}),
  };
  const ids = new Map<string, string>();
  const copies: Message[] = slice.map((m) => {
    const id = newId('m_'); ids.set(m.id, id);
    return { ...JSON.parse(JSON.stringify(m)), id, convId: fork.id };
  });
  copies.forEach((m, i) => {
    m.parentId = i === 0 ? null : copies[i - 1].id;
    fork.selected[keyOf(m.parentId)] = m.id;
    if (m.compact) m.compact = { ...m.compact, coversThroughId: ids.get(m.compact.coversThroughId) ?? m.compact.coversThroughId };
  });
  cache.set(fork.id, new Map(copies.map((m) => [m.id, m])));
  upsertConv(fork);
  await saveTurn(fork, copies);
  bump({ currentId: fork.id, messages: cache.get(fork.id)! });
  return fork.id;
}

/** Plain-text share payload for selected messages (Android share-selection). */
export function shareText(messages: Message[], title?: string): string {
  const body = messages.map((m) => {
    const text = m.role === 'user' ? m.text
      : m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
    return `${m.role === 'user' ? 'You' : 'Assistant'}:\n${text.trim()}`;
  }).join('\n\n');
  return title ? `${title}\n\n${body}` : body;
}

/** Delete one message and its descendants; selected pointers are repaired. */
export async function deleteMessage(msgId: string): Promise<boolean> {
  const conv = current();
  if (!conv || controllers.has(conv.id)) return false;
  const map = await messagesFor(conv.id);
  if (!map.has(msgId)) return false;
  const doomed = new Set<string>([msgId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of map.values()) if (m.parentId && doomed.has(m.parentId) && !doomed.has(m.id)) { doomed.add(m.id); grew = true; }
  }
  for (const id of doomed) map.delete(id);
  const selected: Record<string, string> = {};
  for (const [k, v] of Object.entries(conv.selected)) if (!doomed.has(k) && !doomed.has(v) && map.has(v)) selected[k] = v;
  const next = { ...conv, selected, updatedAt: Date.now() };
  upsertConv(next);
  await deleteMessages([...doomed]);
  await saveConversation(next);
  if (chatStore.get().currentId === conv.id) bump({ messages: map });
  return true;
}

function makeAssistant(convId: string, parentId: string): Message {
  const { providerId, model } = currentModel();
  return { id: newId('m_'), convId, parentId, role: 'assistant', text: '', parts: [], createdAt: Date.now(), status: 'streaming', providerId, model };
}

function titleFrom(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 48 ? line.slice(0, 47) + '…' : line || 'New chat';
}

export async function send(text: string, attachments: Attachment[] = []): Promise<void> {
  autoBackupOnMessage();
  const body = text.trim();
  if (!body && !attachments.length) return;
  let conv = current();
  const now = Date.now();
  if (!conv) {
    const d = defaultModel();
    conv = { id: newId('c_'), title: titleFrom(body || attachments[0]?.name || ''), createdAt: now, updatedAt: now, selected: {}, providerId: d.providerId, model: d.model };
    cache.set(conv.id, new Map());
    bump({ currentId: conv.id, messages: cache.get(conv.id)! });
  }
  if (controllers.has(conv.id)) return;
  // Auto-compaction: when the budget says the prompt is getting too big, summarize the
  // older messages into a compact node first. A failed summary never blocks the send;
  // the turn proceeds uncompacted and the provider's own limit is the backstop.
  const settings = settingsStore.get();
  if (settings.autoCompact !== false && visiblePath().length) {
    const budget = getContextBudget();
    if (budget?.shouldCompact) {
      try {
        await compactConversation(conv, 'auto', { targetTokens: Math.floor(budget.usableTokens * 0.6) });
        conv = current() ?? conv;
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return; // user pressed stop
        /* otherwise proceed uncompacted */
      }
    }
  }
  if (controllers.has(conv.id)) return;
  const path = visiblePath();
  const parentId = path.length ? path[path.length - 1].id : null;
  await startTurn(conv, parentId, body, attachments);
}

export interface CompactionResult {
  compacted: boolean;
  /** Why nothing happened, when compacted is false. */
  reason?: 'no-conversation' | 'running' | 'too-short';
  node?: Message;
  coveredCount?: number;
  keptCount?: number;
}

/** Context budget for the open conversation (system prompt included, tool defs excluded). */
export function getContextBudget(): ContextBudget | null {
  const conv = current();
  if (!conv) return null;
  const settings = settingsStore.get();
  const effective = resolveGenerationSettings(conv.settings, settings);
  return contextBudget({
    path: visiblePath(),
    system: effective.systemPrompt ?? '',
    limitTokens: settings.contextLimitTokens,
    reserveOutputTokens: effective.maxTokens,
  });
}

/** Manual compaction of the open conversation, even when under budget. */
export async function compactCurrentConversation(opts: PlanOptions = {}): Promise<CompactionResult> {
  const conv = current();
  if (!conv) return { compacted: false, reason: 'no-conversation' };
  if (controllers.has(conv.id)) return { compacted: false, reason: 'running' };
  return compactConversation(conv, 'manual', opts);
}

async function compactConversation(conv: Conversation, createdBy: 'auto' | 'manual', opts: PlanOptions): Promise<CompactionResult> {
  const map = await messagesFor(conv.id);
  const path = activePath(conv, map.values());
  const settings = settingsStore.get();
  const effective = resolveGenerationSettings(conv.settings, settings);
  const plan = planCompaction(path, { systemTokens: estimateTokens(effective.systemPrompt ?? ''), ...opts });
  if (!plan || !path.length) return { compacted: false, reason: 'too-short' };

  const { providerId, model } = currentModel();
  const { provider, request, apiKey } = await buildRequest(providerId, model, COMPACT_SYSTEM_PROMPT, [], false, false, { maxTokens: conv.settings?.maxTokens }, conv.id);
  const ctrl = new AbortController();
  controllers.set(conv.id, ctrl);
  const running = new Set(chatStore.get().running);
  running.add(conv.id);
  bump({ running });
  try {
    let summary = '';
    let usage: TokenUsage | undefined;
    for await (const ev of adapterFor(provider.protocol).stream(
      { ...request, messages: compactionRequestMessages(plan), maxTokens: Math.min(effective.maxTokens ?? 2_048, 4_096) },
      ctrl.signal,
    )) {
      if (ev.type === 'text') summary += ev.text;
      else if (ev.type === 'usage') {
        usage = {
          ...(ev.input !== undefined ? { input: ev.input } : usage?.input !== undefined ? { input: usage.input } : {}),
          ...(ev.output !== undefined ? { output: ev.output } : usage?.output !== undefined ? { output: usage.output } : {}),
        };
      }
    }
    if (!summary.trim()) throw new Error('The model returned an empty summary; nothing was compacted.');
    const tail = path[path.length - 1];
    const node = makeCompactNode({
      id: newId('m_'), convId: conv.id, parentId: tail.id, summary, plan, createdBy,
      createdAt: Math.max(Date.now(), tail.createdAt + 1), providerId: provider.id, model, usage,
    });
    map.set(node.id, node);
    const next: Conversation = { ...conv, updatedAt: Date.now(), selected: { ...conv.selected, [tail.id]: node.id } };
    upsertConv(next);
    await saveTurn(next, [node]);
    if (chatStore.get().currentId === conv.id) bump({ messages: map });
    return { compacted: true, node, coveredCount: plan.covered.length, keptCount: plan.kept.length };
  } catch (e) {
    if (e instanceof Error && e.message) e.message = redact(e.message, apiKey);
    throw e;
  } finally {
    controllers.delete(conv.id);
    const r = new Set(chatStore.get().running);
    r.delete(conv.id);
    bump({ running: r });
  }
}

/** Resolves provider + key + request skeleton shared by generation and compaction. */
async function buildRequest(
  providerId: string | undefined, model: string | undefined, system: string | undefined,
  tools: ToolDef[], nativeSearch: boolean, thinking?: boolean, overrides?: ConversationSettings, sessionId?: string,
): Promise<{ provider: NonNullable<ReturnType<typeof providerById>>; request: Omit<ChatRequest, 'messages'>; apiKey: string }> {
  const provider = providerById(providerId);
  if (!provider || !model) throw new Error('Pick a model first (tap the model name at the top).');
  const apiKey = (await getSecret(secretName.provider(provider.id))) ?? '';
  if (provider.keyRequired && !apiKey) throw new Error(`Add your ${provider.label} API key in Settings → Providers.`);
  const settings = settingsStore.get();
  const effective = resolveGenerationSettings(overrides, {
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    thinking: settings.thinkingEnabled !== false,
    nativeSearch: settings.nativeSearch,
  });
  return {
    provider,
    apiKey,
    request: {
      providerId: provider.id,
      providerLabel: provider.label,
      baseUrl: baseUrlFor(provider, settings),
      apiKey,
      model,
      system,
      tools,
      temperature: effective.temperature,
      maxTokens: effective.maxTokens,
      nativeSearch,
      // An explicit caller value (compaction forces thinking off) beats the override.
      thinking: thinking ?? effective.thinking,
      extraHeaders: provider.extraHeaders,
      sessionId,
      retryMissingV1: provider.retryMissingV1,
    },
  };
}

/** Adds a user message under `parentId`, plus an assistant reply, and generates it. */
async function startTurn(conv: Conversation, parentId: string | null, text: string, attachments: Attachment[] = []): Promise<void> {
  const map = await messagesFor(conv.id);
  const user: Message = { id: newId('m_'), convId: conv.id, parentId, role: 'user', text, parts: [], createdAt: Date.now(), status: 'done' };
  if (attachments.length) user.attachments = attachments;
  const assistant = makeAssistant(conv.id, user.id);
  assistant.createdAt = user.createdAt + 1;
  map.set(user.id, user);
  map.set(assistant.id, assistant);
  const next: Conversation = {
    ...conv,
    updatedAt: Date.now(),
    selected: { ...conv.selected, [keyOf(parentId)]: user.id, [user.id]: assistant.id },
  };
  upsertConv(next);
  await saveTurn(next, [user, assistant]);
  await generate(next, assistant);
}

/** Edit: a new user message beside the original (same parent), so the old branch stays. */
export async function editMessage(msgId: string, text: string): Promise<void> {
  const conv = current();
  const msg = chatStore.get().messages.get(msgId);
  if (!conv || !msg || msg.role !== 'user' || controllers.has(conv.id) || (!text.trim() && !msg.attachments?.length)) return;
  await startTurn(conv, msg.parentId, text.trim(), msg.attachments ?? []);
}

/** Regenerate: a new assistant reply beside the original. */
export async function regenerate(msgId: string): Promise<void> {
  const conv = current();
  const msg = chatStore.get().messages.get(msgId);
  if (!conv || !msg || msg.role !== 'assistant' || !msg.parentId || controllers.has(conv.id)) return;
  const map = await messagesFor(conv.id);
  const assistant = makeAssistant(conv.id, msg.parentId);
  map.set(assistant.id, assistant);
  const next: Conversation = { ...conv, updatedAt: Date.now(), selected: { ...conv.selected, [msg.parentId]: assistant.id } };
  upsertConv(next);
  await saveTurn(next, [assistant]);
  await generate(next, assistant);
}

export async function switchBranch(msgId: string, delta: number): Promise<void> {
  const conv = current();
  const s = chatStore.get();
  const msg = s.messages.get(msgId);
  if (!conv || !msg || controllers.has(conv.id)) return;
  const next = { ...conv, selected: selectSibling(conv, msg, s.messages.values(), delta) };
  upsertConv(next);
  await saveConversation(next);
}

export function stop(convId = chatStore.get().currentId): void {
  if (convId) controllers.get(convId)?.abort();
}

export async function deleteChat(id: string): Promise<void> {
  stop(id);
  cache.delete(id);
  await deleteConversation(id);
  const s = chatStore.get();
  bump({
    conversations: s.conversations.filter((c) => c.id !== id),
    ...(s.currentId === id ? { currentId: null, messages: new Map() } : {}),
  });
}

export async function renameChat(id: string, title: string): Promise<void> {
  const conv = chatStore.get().conversations.find((c) => c.id === id);
  if (!conv || !title.trim()) return;
  const next = { ...conv, title: title.trim().slice(0, 80) };
  upsertConv(next);
  await saveConversation(next);
}

/** Drops cached messages (after import or erase) and reloads the list. */
export async function reloadAll(): Promise<void> {
  for (const c of controllers.values()) c.abort();
  cache.clear();
  bump({ conversations: await listConversations(), currentId: null, messages: new Map() });
}

async function generate(conv: Conversation, assistant: Message): Promise<void> {
  const ctrl = new AbortController();
  controllers.set(conv.id, ctrl);
  const running = new Set(chatStore.get().running);
  running.add(conv.id);
  bump({ running });

  const map = cache.get(conv.id)!;
  let apiKey = '';
  let lastSave = Date.now();
  let uiTimer: ReturnType<typeof setTimeout> | null = null;
  const refresh = () => {
    if (uiTimer) return;
    uiTimer = setTimeout(() => {
      uiTimer = null;
      map.set(assistant.id, { ...assistant, parts: assistant.parts.map((p) => ({ ...p })) });
      if (chatStore.get().currentId === conv.id) bump();
      if (Date.now() - lastSave > 1000) {
        lastSave = Date.now();
        saveMessage(snapshot(assistant)).catch(() => undefined);
      }
    }, 50);
  };

  try {
    const settings = settingsStore.get();
    const path = activePath(conv, map.values());
    const before = path.slice(0, path.findIndex((m) => m.id === assistant.id));
    const history = historyToWire(before);
    const toolSetup = await toolHost.prepare(conv);
    const overrides = sanitizeConversationSettings(conv.settings);
    // An explicit per-chat system prompt (even '') wins over the prompt template.
    const resolved = overrides.systemPrompt !== undefined
      ? renderPrompt(overrides.systemPrompt, { model: assistant.model ?? '' }).trim()
      : resolveSystemPrompt({
        conversationPromptId: conv.promptId, activePromptId: settings.activePromptId,
        custom: settings.prompts, fallback: settings.systemPrompt,
        vars: { model: assistant.model ?? '' },
      });
    const system = [resolved, ...toolSetup.system].filter(Boolean).join('\n\n') || undefined;
    const effective = resolveGenerationSettings(overrides, { nativeSearch: settings.nativeSearch });
    const built = await buildRequest(
      assistant.providerId, assistant.model, system, toolSetup.tools,
      toolSetup.nativeSearch && effective.nativeSearch, undefined, overrides, conv.id,
    );
    apiKey = built.apiKey;
    if (!readsPdf(built.provider) && history.some((m) => m.role === 'user' && m.attachments?.some((a) => a.kind === 'pdf'))) {
      throw new Error(`${built.provider.label} can't read PDF files here. Use Anthropic, Google, OpenAI or Open Router for PDFs.`);
    }
    await runTurn({
      adapter: adapterFor(built.provider.protocol),
      request: built.request,
      history,
      message: assistant,
      executeTool: (call, signal) => toolHost.execute(call, signal),
      onChange: refresh,
      onCheckpoint: () => saveMessage(snapshot(assistant)).catch(() => undefined),
      signal: ctrl.signal,
    });
  } catch (e) {
    assistant.status = 'error';
    assistant.error = (e as Error)?.message ?? String(e);
  } finally {
    if (uiTimer) clearTimeout(uiTimer);
    if (assistant.error) assistant.error = redact(assistant.error, apiKey);
    controllers.delete(conv.id);
    map.set(assistant.id, snapshot(assistant));
    await saveMessage(snapshot(assistant)).catch(() => undefined);
    const r = new Set(chatStore.get().running);
    r.delete(conv.id);
    bump({ running: r });
  }
}

function snapshot(m: Message): Message {
  return JSON.parse(JSON.stringify(m));
}
