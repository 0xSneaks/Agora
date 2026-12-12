// Token estimation, context budget, and conversation compaction. Licensed under GPL-3.0.
//
// Compaction model (minimal, tree-compatible): a compact node is an ordinary assistant
// Message with kind:'compact', appended as a child of the current path tail and selected.
// It carries the summary in `parts` and `compact.coversThroughId`. Nothing is deleted or
// reparented: the original branch stays in the tree, and historyToWire (generate.ts)
// replaces everything at or before coversThroughId with the summary, keeping the messages
// between coversThroughId and the compact node verbatim. Later turns hang off the compact
// node, so the summary naturally stays in the prompt until a newer compaction supersedes it.
import { historyToWire } from './generate';
import type { Message, ToolDef, WireMessage } from './types';

export const DEFAULT_CONTEXT_LIMIT_TOKENS = 128_000;
/** Auto-compact when estimated/measured usage crosses this fraction of the usable budget. */
export const AUTO_COMPACT_RATIO = 0.75;
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;
export const MIN_KEEP_RECENT_MESSAGES = 2;
export const MIN_COVERED_MESSAGES = 2;
/** Tokens held back for the summary itself when planning a compaction. */
export const SUMMARY_RESERVE_TOKENS = 1_024;

const CJK = /[\u1100-\u11ff\u2e80-\u9fff\ua000-\ua4ff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;

/**
 * Rough token estimate with no tokenizer dependency: ~4 chars/token for ordinary text,
 * ~1 token per CJK character, whitespace nearly free. Deliberately a little conservative
 * (rounds up) because it drives a safety budget, not billing.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of text) {
    if (CJK.test(ch)) tokens += 1;
    else if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') tokens += 0.1;
    else tokens += 0.27;
  }
  return Math.max(1, Math.ceil(tokens));
}

/** Text of a message as it reaches the provider (thought parts are never replayed). */
export function messageWireText(m: Message): string {
  if (m.role === 'user') return m.text;
  const out: string[] = [];
  for (const p of m.parts) {
    if (p.type === 'text') out.push(p.text);
    else if (p.type === 'tool') out.push(`${p.call.name} ${p.call.arguments} ${p.result ?? ''}`);
  }
  return out.join('\n');
}

export function estimateMessageTokens(m: Message): number {
  let tokens = 4 + estimateTokens(messageWireText(m)); // per-message framing overhead
  for (const a of m.attachments ?? []) {
    if (a.kind === 'image') tokens += 1_024;
    else if (a.kind === 'pdf') tokens += Math.min(8_192, 512 + Math.ceil((a.size || 0) / 16));
    else tokens += estimateTokens(a.text ?? '');
  }
  return tokens;
}

export function estimateWireTokens(messages: WireMessage[]): number {
  let tokens = 0;
  for (const m of messages) {
    tokens += 4 + (m.role === 'tool' ? 0 : estimateTokens(m.text));
    if (m.role === 'assistant') for (const c of m.toolCalls ?? []) tokens += estimateTokens(`${c.name} ${c.arguments}`);
    if (m.role === 'tool') tokens += estimateTokens(m.result);
    if (m.role === 'user') {
      for (const a of m.attachments ?? []) {
        tokens += a.kind === 'image' ? 1_024 : a.kind === 'pdf' ? Math.min(8_192, 512 + Math.ceil((a.size || 0) / 16)) : estimateTokens(a.text ?? '');
      }
    }
  }
  return tokens;
}

export interface ContextBudgetInput {
  /** Visible path (activePath output), oldest first. */
  path: Message[];
  system?: string;
  tools?: ToolDef[];
  /** Model context window. Defaults to DEFAULT_CONTEXT_LIMIT_TOKENS. */
  limitTokens?: number;
  /** Tokens reserved for the next reply. Defaults to 4096. */
  reserveOutputTokens?: number;
  /** Fraction of the usable budget that triggers auto-compaction. */
  thresholdRatio?: number;
}

export interface ContextBudget {
  /** Tokens the next prompt is expected to occupy (system + history). */
  usedTokens: number;
  limitTokens: number;
  /** limitTokens - reserveOutputTokens: what the prompt may occupy. */
  usableTokens: number;
  remainingTokens: number;
  /** usedTokens / usableTokens. */
  ratio: number;
  /** 'usage' when anchored on a provider-reported prompt size, else the estimator. */
  source: 'usage' | 'estimate';
  overBudget: boolean;
  shouldCompact: boolean;
}

/**
 * Budget for the next turn. When the newest assistant message carries provider usage,
 * its reported input size already includes system + history up to that turn, so it
 * anchors the total and only later messages are estimated. Otherwise everything is
 * estimated. A compact node resets the history the same way historyToWire sends it.
 */
export function contextBudget(input: ContextBudgetInput): ContextBudget {
  const limitTokens = Math.max(1_024, Math.floor(input.limitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS));
  const reserve = Math.max(0, Math.floor(input.reserveOutputTokens ?? 4_096));
  const usableTokens = Math.max(1, limitTokens - reserve);
  const threshold = input.thresholdRatio ?? AUTO_COMPACT_RATIO;

  const wire = historyToWire(input.path);
  const estimated =
    estimateTokens(input.system ?? '') +
    (input.tools?.length ? estimateTokens(JSON.stringify(input.tools)) : 0) +
    estimateWireTokens(wire);

  let usedTokens = estimated;
  let source: ContextBudget['source'] = 'estimate';
  for (let i = input.path.length - 1; i >= 0; i--) {
    const m = input.path[i];
    if (m.role === 'assistant' && m.usage?.input !== undefined && m.kind !== 'compact') {
      const after = input.path.slice(i + 1).reduce((n, x) => n + estimateMessageTokens(x), 0);
      const measured = m.usage.input + (m.usage.output ?? estimateMessageTokens(m)) + after;
      // The anchor predates any compaction after it; historyToWire already shrank the
      // estimate in that case, so only trust the anchor when no compact node follows it.
      const compactAfter = input.path.slice(i + 1).some((x) => x.kind === 'compact');
      if (!compactAfter) {
        usedTokens = measured;
        source = 'usage';
      }
      break;
    }
  }

  const ratio = usedTokens / usableTokens;
  return {
    usedTokens,
    limitTokens,
    usableTokens,
    remainingTokens: Math.max(0, usableTokens - usedTokens),
    ratio,
    source,
    overBudget: usedTokens > usableTokens,
    shouldCompact: ratio >= threshold,
  };
}

export interface CompactionPlan {
  /** Older path messages folded into the summary (oldest first). */
  covered: Message[];
  /** Recent path messages kept verbatim after the summary. */
  kept: Message[];
  coversThroughId: string;
}

export interface PlanOptions {
  keepRecentMessages?: number;
  minKeepRecentMessages?: number;
  minCoveredMessages?: number;
  /** When set, cover more (down to minKeepRecentMessages) until kept + summary reserve fits. */
  targetTokens?: number;
  systemTokens?: number;
}

/**
 * Chooses the split point, or null when there is nothing worth compacting. Never splits
 * inside a message (tool rounds live inside one assistant message), keeps the kept tail
 * starting on a user message when possible, and refuses to cover a streaming message.
 */
export function planCompaction(path: Message[], opts: PlanOptions = {}): CompactionPlan | null {
  const minCovered = opts.minCoveredMessages ?? MIN_COVERED_MESSAGES;
  const minKeep = Math.max(1, opts.minKeepRecentMessages ?? MIN_KEEP_RECENT_MESSAGES);
  let keep = Math.max(minKeep, opts.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES);
  if (path.length - keep < minCovered) keep = path.length - minCovered;
  if (keep < minKeep || path.length - keep < minCovered) return null;

  const fits = (k: number) => {
    if (opts.targetTokens === undefined) return true;
    const keptTokens = path.slice(path.length - k).reduce((n, m) => n + estimateMessageTokens(m), 0);
    return (opts.systemTokens ?? 0) + SUMMARY_RESERVE_TOKENS + keptTokens <= opts.targetTokens;
  };
  while (keep > minKeep && !fits(keep)) keep--;

  // Start the kept tail on a user message so the wire stays user/assistant alternating.
  let boundary = path.length - keep;
  while (boundary > minCovered && path[boundary]?.role === 'assistant') boundary--;
  if (boundary < minCovered) return null;

  const covered = path.slice(0, boundary);
  const kept = path.slice(boundary);
  if (covered.some((m) => m.status === 'streaming')) return null;
  if (covered.every((m) => m.kind === 'compact')) return null; // only a prior summary: nothing to gain
  return { covered, kept, coversThroughId: covered[covered.length - 1].id };
}

export const COMPACT_SYSTEM_PROMPT =
  'You compact a conversation so it can continue in a smaller context window. ' +
  'Write a dense summary of the conversation so far: goals, decisions, facts, names, ' +
  'numbers, code or file details, open questions, and anything the assistant must not ' +
  'forget or contradict. Preserve exact identifiers and values. Do not add new ' +
  'information, do not answer the conversation, and do not mention that you are summarizing.';

export const COMPACT_INSTRUCTION =
  'Summarize everything above into the compact context summary now.';

/** Wire messages to send to the summarizer for the covered slice (prior summaries included). */
export function compactionRequestMessages(plan: CompactionPlan): WireMessage[] {
  return [...historyToWire(plan.covered), { role: 'user', text: COMPACT_INSTRUCTION }];
}

export interface CompactNodeInput {
  id: string;
  convId: string;
  parentId: string;
  summary: string;
  plan: CompactionPlan;
  createdBy: 'auto' | 'manual';
  createdAt: number;
  providerId?: string;
  model?: string;
  usage?: Message['usage'];
}

/** Builds the compact summary node. The summary lives in parts (assistant output) and text. */
export function makeCompactNode(input: CompactNodeInput): Message {
  const summary = input.summary.trim();
  return {
    id: input.id,
    convId: input.convId,
    parentId: input.parentId,
    role: 'assistant',
    text: summary,
    parts: summary ? [{ type: 'text', text: summary }] : [],
    createdAt: input.createdAt,
    status: 'done',
    providerId: input.providerId,
    model: input.model,
    kind: 'compact',
    compact: {
      coversThroughId: input.plan.coversThroughId,
      coversCount: input.plan.covered.length,
      createdBy: input.createdBy,
    },
    ...(input.usage ? { usage: input.usage } : {}),
  };
}
