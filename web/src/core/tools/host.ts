// Wires memory, web search and MCP into the chat engine's tool host. Licensed under GPL-3.0.
import { setToolHost } from '../chat';
import { newId, safeParseArgs } from '../providers/http';
import { getSecret, secretName } from '../secrets';
import { settingsStore, type McpServer } from '../settings';
import { providerById } from '../settings';
import type { AskUserOption, AskUserRequest, ToolCall, ToolDef } from '../types';
import { createStore } from '../store';
import { executeMemoryTool, getActiveMemory, MEMORY_TOOL_NAMES, MEMORY_TOOLS } from './memory';
import { McpClient, mcpToolDef, parseHeaders } from './mcp';
import { formatResults, WEB_SEARCH_TOOL, webSearch } from './websearch';
import { searchCorpus, type RagDoc } from '../library';
import { getAll } from '../db';
import type { Conversation, Message } from '../types';
import { generateImage, IMAGE_GEN_TOOL } from './imagegen';
import { baseUrlFor } from '../settings';

export const RAG_TOOL: ToolDef = {
  name: 'search_history',
  description: 'Search the user\'s past conversations on this device for relevant messages. Use when the user refers to something discussed before.',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};
export const SKILL_TOOLS: ToolDef[] = [
  { name: 'list_skills', description: 'List installed skills (name + description).', parameters: { type: 'object', properties: {} } },
  { name: 'load_skill', description: 'Load a skill\'s full instructions by name, then follow them.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
];

async function ragSearch(query: string, excludeConvId?: string): Promise<string> {
  const [convs, msgs] = await Promise.all([getAll<Conversation>('conversations'), getAll<Message>('messages')]);
  const titles = new Map(convs.map((c) => [c.id, c.title]));
  const docs: RagDoc[] = msgs.filter((m) => m.convId !== excludeConvId).map((m) => ({
    id: m.id, convId: m.convId, title: titles.get(m.convId) ?? 'Chat', role: m.role, createdAt: m.createdAt,
    text: m.role === 'user' ? m.text : m.parts.filter((x) => x.type === 'text').map((x) => (x as { text: string }).text).join(''),
  })).filter((d) => d.text.trim());
  const hits = searchCorpus(docs, query, 8);
  if (!hits.length) return 'No relevant past messages found.';
  return hits.map((h, i) => `[${i + 1}] "${h.title}" (${h.role}, ${new Date(h.createdAt).toLocaleDateString()}, score ${h.score.toFixed(2)}): ${h.snippet}`).join('\n\n');
}

export const ASK_USER_TOOL: ToolDef = {
  name: 'ask_user',
  description:
    'Ask the user a question and wait for their answer before continuing. Use it when a choice or a missing ' +
    'detail would materially change what you do next and you cannot determine it yourself. When the likely ' +
    'answers are known, pass them as 2-8 short options; the user can also type a free-text answer unless ' +
    'allow_free_text is false. Do not use it for questions you can answer yourself.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question to show the user.' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional short answer choices (2-8) shown as buttons.',
      },
      allow_free_text: {
        type: 'boolean',
        description: 'Whether the user may type their own answer instead of picking an option. Default true.',
      },
    },
    required: ['question'],
  },
};

/** Pending ask_user questions, oldest first. ChatScreen renders the head of the queue. */
export const askUserStore = createStore<{ pending: AskUserRequest[] }>({ pending: [] });

interface AskWaiter {
  resolve: (result: string) => void;
  reject: (err: Error) => void;
  signal: AbortSignal;
  onAbort: () => void;
}
const askWaiters = new Map<string, AskWaiter>();

/** Normalizes model-supplied ask_user arguments; null when there is no usable question. */
export function normalizeAskUserArgs(
  args: Record<string, unknown>,
): { question: string; options: AskUserOption[]; allowFreeText: boolean } | null {
  const question = typeof args.question === 'string' ? args.question.trim().slice(0, 2000) : '';
  if (!question) return null;
  const options: AskUserOption[] = [];
  const seen = new Set<string>();
  if (Array.isArray(args.options)) {
    for (const raw of args.options) {
      const label = typeof raw === 'string'
        ? raw.trim()
        : raw && typeof raw === 'object' && typeof (raw as { label?: unknown }).label === 'string'
          ? ((raw as { label: string }).label).trim()
          : '';
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      const description = raw && typeof raw === 'object' && typeof (raw as { description?: unknown }).description === 'string'
        ? ((raw as { description: string }).description).trim().slice(0, 300) || undefined
        : undefined;
      options.push({ label: label.slice(0, 200), ...(description ? { description } : {}) });
      if (options.length >= 8) break;
    }
  }
  const flag = args.allow_free_text ?? args.allowFreeText;
  // With no options a free-text field is the only way to answer, so it stays on.
  const allowFreeText = options.length === 0 || flag !== false;
  return { question, options, allowFreeText };
}

function settleAskUser(id: string, act: (w: AskWaiter) => void): boolean {
  const waiter = askWaiters.get(id);
  if (!waiter) return false;
  askWaiters.delete(id);
  waiter.signal.removeEventListener('abort', waiter.onAbort);
  askUserStore.update((s) => ({ pending: s.pending.filter((q) => q.id !== id) }));
  act(waiter);
  return true;
}

/** Delivers the user's answer as the ask_user tool result. False if already settled. */
export function answerAskUser(id: string, answer: string): boolean {
  const text = answer.trim();
  if (!text) return false;
  return settleAskUser(id, (w) => w.resolve(`User answered: ${text}`));
}

/** Dismisses the question; the model is told to continue without an answer. */
export function dismissAskUser(id: string): boolean {
  return settleAskUser(id, (w) => w.resolve(
    'User dismissed the question without answering. Continue with your best judgment and do not ask again.',
  ));
}

/**
 * Runs one ask_user call: publishes the question for the UI and resolves with
 * the user's answer as the tool result. Aborting the turn rejects with
 * AbortError and withdraws the prompt.
 */
export async function executeAskUser(
  args: Record<string, unknown>,
  signal: AbortSignal,
  convId?: string,
): Promise<string> {
  const normalized = normalizeAskUserArgs(args);
  if (!normalized) return 'Error: ask_user requires a non-empty "question". Call it again with a clear question.';
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const request: AskUserRequest = { id: newId('ask_'), convId, ...normalized };
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      settleAskUser(request.id, (w) => w.reject(new DOMException('Aborted', 'AbortError')));
    };
    askWaiters.set(request.id, { resolve, reject, signal, onAbort });
    signal.addEventListener('abort', onAbort, { once: true });
    askUserStore.update((s) => ({ pending: [...s.pending, request] }));
  });
}

const NATIVE_SEARCH = new Set(['google', 'anthropic', 'openrouter']);
const clients = new Map<string, { key: string; client: McpClient }>();
let mcpRoutes = new Map<string, { client: McpClient; tool: string }>();

export async function mcpClientFor(server: McpServer): Promise<McpClient> {
  const headers = parseHeaders((await getSecret(secretName.mcpHeaders(server.id))) ?? '');
  const key = JSON.stringify([server.url, server.transport, headers]);
  const cached = clients.get(server.id);
  if (cached && cached.key === key) return cached.client;
  cached?.client.close();
  const client = new McpClient(server, headers);
  clients.set(server.id, { key, client });
  return client;
}

let currentConvId: string | undefined;
export function installToolHost(): void {
  setToolHost({
    async prepare(conv) {
      currentConvId = conv.id;
      const s = settingsStore.get();
      const tools: ToolDef[] = [ASK_USER_TOOL];
      const system: string[] = [];
      if (s.memoryEnabled) {
        tools.push(...MEMORY_TOOLS);
        const active = (await getActiveMemory()).trim();
        if (active) system.push(`Active memory (things to remember about the user):\n${active}`);
      }
      if (s.searchProvider !== 'off') tools.push(WEB_SEARCH_TOOL);
      if (s.ragEnabled) tools.push(RAG_TOOL);
      if (s.skills.some((k) => k.enabled)) {
        tools.push(...SKILL_TOOLS);
        system.push('Installed skills (load one with load_skill when relevant):\n' +
          s.skills.filter((k) => k.enabled).map((k) => `- ${k.name}: ${k.description}`).join('\n'));
      }
      if (s.imageGenEnabled) tools.push(IMAGE_GEN_TOOL);
      const routes = new Map<string, { client: McpClient; tool: string }>();
      for (const server of s.mcpServers.filter((m) => m.enabled)) {
        try {
          const client = await mcpClientFor(server);
          for (const t of await client.listTools()) {
            const def = mcpToolDef(server, t);
            if (routes.has(def.name)) continue;
            routes.set(def.name, { client, tool: t.name });
            tools.push(def);
          }
        } catch {
          // An unreachable server just contributes no tools; Settings → Test shows the reason.
        }
      }
      mcpRoutes = routes;
      const provider = providerById(conv.providerId);
      const nativeWanted = typeof conv.settings?.nativeSearch === 'boolean' ? conv.settings.nativeSearch : s.nativeSearch;
      const nativeSearch = nativeWanted && !!provider && NATIVE_SEARCH.has(provider.id);
      return { tools, system, nativeSearch };
    },
    async execute(call: ToolCall, signal: AbortSignal) {
      const args = safeParseArgs(call.arguments);
      if (call.name === ASK_USER_TOOL.name) return executeAskUser(args, signal, currentConvId);
      if (MEMORY_TOOL_NAMES.has(call.name)) return executeMemoryTool(call.name, args);
      if (call.name === WEB_SEARCH_TOOL.name) {
        const s = settingsStore.get();
        const key = (await getSecret(secretName.search(s.searchProvider))) ?? '';
        return formatResults(await webSearch(s.searchProvider, String(args.query ?? ''), key, s.searxngUrl, signal));
      }
      if (call.name === RAG_TOOL.name) return ragSearch(String(args.query ?? ''), currentConvId);
      if (call.name === 'list_skills') {
        const list = settingsStore.get().skills.filter((k) => k.enabled);
        return list.length ? list.map((k) => `- ${k.name}: ${k.description}`).join('\n') : 'No skills installed.';
      }
      if (call.name === 'load_skill') {
        const skill = settingsStore.get().skills.find((k) => k.enabled && k.name.toLowerCase() === String(args.name ?? '').toLowerCase());
        return skill ? skill.body : `Skill not found: ${String(args.name ?? '')}`;
      }
      if (call.name === IMAGE_GEN_TOOL.name) {
        const s = settingsStore.get();
        const provider = providerById(s.imageGenProviderId ?? s.defaultProviderId);
        if (!provider) return 'Image generation is on but no provider is configured. Set one in Settings → Image generation.';
        const key = (await getSecret(secretName.provider(provider.id))) ?? '';
        return generateImage({
          baseUrl: baseUrlFor(provider, s), apiKey: key,
          model: s.imageGenModel || 'gpt-image-1',
          prompt: String(args.prompt ?? ''), size: typeof args.size === 'string' ? args.size : undefined, signal,
        });
      }
      const route = mcpRoutes.get(call.name);
      if (route) return route.client.callTool(route.tool, args, signal);
      return `Unknown tool: ${call.name}`;
    },
  });
}
