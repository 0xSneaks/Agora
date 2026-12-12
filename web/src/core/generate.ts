// One assistant turn: stream from the provider, run requested tools, continue until the model
// answers without tools. Licensed under GPL-3.0.
import type { ChatRequest, ConversationSettings, Message, Part, ProviderAdapter, ToolCall, WireMessage } from './types';

export const MAX_TOOL_ROUNDS = 8;

/** App-wide values a conversation inherits when it has no override for a field. */
export interface GenerationDefaults {
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  thinking?: boolean;
  nativeSearch?: boolean;
}

export interface EffectiveGenerationSettings {
  temperature?: number;
  maxTokens?: number;
  systemPrompt?: string;
  thinking: boolean;
  nativeSearch: boolean;
}

function cleanTemperature(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : undefined;
}

function cleanMaxTokens(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.max(1, Math.floor(v)) : undefined;
}

/**
 * Drops invalid override values (e.g. from an imported backup) and clamps the
 * rest. `false` and `''` are kept: they are explicit overrides, not "inherit".
 */
export function sanitizeConversationSettings(input: ConversationSettings | undefined | null): ConversationSettings {
  const out: ConversationSettings = {};
  if (!input || typeof input !== 'object') return out;
  const temperature = cleanTemperature(input.temperature);
  if (temperature !== undefined) out.temperature = temperature;
  const maxTokens = cleanMaxTokens(input.maxTokens);
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  if (typeof input.systemPrompt === 'string') out.systemPrompt = input.systemPrompt;
  if (typeof input.thinking === 'boolean') out.thinking = input.thinking;
  if (typeof input.nativeSearch === 'boolean') out.nativeSearch = input.nativeSearch;
  return out;
}

/** Per-conversation overrides win over app-wide defaults, field by field. */
export function resolveGenerationSettings(
  overrides: ConversationSettings | undefined | null,
  defaults: GenerationDefaults,
): EffectiveGenerationSettings {
  const o = sanitizeConversationSettings(overrides);
  return {
    temperature: o.temperature ?? cleanTemperature(defaults.temperature),
    maxTokens: o.maxTokens ?? cleanMaxTokens(defaults.maxTokens),
    systemPrompt: o.systemPrompt ?? defaults.systemPrompt,
    thinking: o.thinking ?? defaults.thinking ?? true,
    nativeSearch: o.nativeSearch ?? defaults.nativeSearch ?? false,
  };
}

/** Converts an assistant message's parts back into provider-neutral transcript turns. */
export function partsToWire(parts: Part[]): WireMessage[] {
  const out: WireMessage[] = [];
  let text = '';
  let calls: ToolCall[] = [];
  let results: WireMessage[] = [];
  const flush = () => {
    if (calls.length) {
      out.push({ role: 'assistant', text, toolCalls: calls }, ...results);
      calls = [];
      results = [];
      text = '';
    }
  };
  for (const p of parts) {
    if (p.type === 'text') {
      flush();
      text += p.text;
    } else if (p.type === 'tool') {
      calls.push(p.call);
      results.push({ role: 'tool', callId: p.call.id, name: p.call.name, result: p.result ?? '(no result: interrupted)' });
    }
  }
  flush();
  if (text.trim()) out.push({ role: 'assistant', text });
  return out;
}

export const COMPACT_SUMMARY_PREFIX = '[Summary of the earlier conversation, compacted to save context]';

/**
 * Builds the transcript for the messages before the turn being generated. When the path
 * contains a compact node (core/compaction.ts), everything it covers is replaced by its
 * summary; the messages between coversThroughId and the node, and everything after the
 * node, are sent verbatim. Originals stay in the tree untouched.
 */
export function historyToWire(path: Message[]): WireMessage[] {
  let compactIdx = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i].kind === 'compact' && path[i].compact) { compactIdx = i; break; }
  }
  if (compactIdx >= 0) {
    const node = path[compactIdx];
    const summary = node.text.trim() || node.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
    const coversIdx = path.findIndex((m) => m.id === node.compact!.coversThroughId);
    const keptBefore = coversIdx >= 0 && coversIdx < compactIdx ? path.slice(coversIdx + 1, compactIdx) : [];
    return [
      ...(summary ? [{ role: 'user' as const, text: `${COMPACT_SUMMARY_PREFIX}\n\n${summary}` }] : []),
      ...historyToWire(keptBefore),
      ...historyToWire(path.slice(compactIdx + 1)),
    ];
  }
  const out: WireMessage[] = [];
  for (const m of path) {
    if (m.role === 'user') out.push({ role: 'user', text: m.text, ...(m.attachments?.length ? { attachments: m.attachments } : {}) });
    else out.push(...partsToWire(m.parts));
  }
  return out;
}

function append(parts: Part[], type: 'text' | 'thought', text: string) {
  const last = parts[parts.length - 1];
  if (last && last.type === type) last.text += text;
  else parts.push({ type, text });
}

export interface TurnOptions {
  adapter: ProviderAdapter;
  request: Omit<ChatRequest, 'messages'>;
  history: WireMessage[];
  message: Message;
  executeTool: (call: ToolCall, signal: AbortSignal) => Promise<string>;
  onChange: () => void;
  onCheckpoint?: () => void;
  signal: AbortSignal;
}

/** Mutates `message` in place and resolves when the turn ends. Never throws for provider errors. */
export async function runTurn(o: TurnOptions): Promise<void> {
  const msg = o.message;
  msg.status = 'streaming';
  msg.error = undefined;
  let outputTotal = 0;
  try {
    for (let round = 0; ; round++) {
      const req: ChatRequest = { ...o.request, messages: [...o.history, ...partsToWire(msg.parts)] };
      let calls: ToolCall[] = [];
      // Usage may arrive split (Anthropic: input then output) or cumulative within a
      // round (Gemini), so keep the last value per round and fold it in at round end:
      // input = last round's prompt size, output = sum across rounds.
      let roundInput: number | undefined;
      let roundOutput: number | undefined;
      for await (const ev of o.adapter.stream(req, o.signal)) {
        if (ev.type === 'text' || ev.type === 'thought') {
          append(msg.parts, ev.type, ev.text);
          o.onChange();
        } else if (ev.type === 'tool_calls') calls = ev.calls;
        else if (ev.type === 'usage') {
          if (ev.input !== undefined) roundInput = ev.input;
          if (ev.output !== undefined) roundOutput = ev.output;
        }
      }
      if (roundInput !== undefined || roundOutput !== undefined) {
        outputTotal += roundOutput ?? 0;
        msg.usage = {
          ...(roundInput !== undefined ? { input: roundInput } : msg.usage?.input !== undefined ? { input: msg.usage.input } : {}),
          ...(outputTotal > 0 || roundOutput !== undefined ? { output: outputTotal } : {}),
        };
        o.onChange();
      }
      if (!calls.length) break;
      if (round >= MAX_TOOL_ROUNDS) {
        append(msg.parts, 'text', `\n\n_(Stopped after ${MAX_TOOL_ROUNDS} tool rounds.)_`);
        break;
      }
      const toolParts = calls.map((call) => ({ type: 'tool' as const, call, status: 'running' as const } as Extract<Part, { type: 'tool' }>));
      msg.parts.push(...toolParts);
      o.onChange();
      for (const part of toolParts) {
        try {
          part.result = await o.executeTool(part.call, o.signal);
          part.status = 'done';
        } catch (e) {
          if ((e as Error)?.name === 'AbortError') throw e;
          part.result = `Error: ${(e as Error)?.message ?? String(e)}`;
          part.status = 'error';
        }
        o.onChange();
      }
      o.onCheckpoint?.();
    }
    msg.status = 'done';
  } catch (e) {
    for (const p of msg.parts) {
      if (p.type === 'tool' && p.status === 'running') {
        p.status = 'error';
        p.result = '(stopped)';
      }
    }
    if ((e as Error)?.name === 'AbortError' || o.signal.aborted) msg.status = 'stopped';
    else {
      msg.status = 'error';
      msg.error = (e as Error)?.message ?? String(e);
    }
  }
  o.onChange();
}
