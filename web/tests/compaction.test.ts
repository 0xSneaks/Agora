import { describe, expect, it } from 'vitest';
import {
  compactionRequestMessages, contextBudget, estimateMessageTokens, estimateTokens,
  makeCompactNode, planCompaction,
} from '../src/core/compaction';
import { historyToWire, runTurn } from '../src/core/generate';
import type { Message, ProviderAdapter, StreamEvent } from '../src/core/types';

const m = (id: string, parentId: string | null, t: number, role: 'user' | 'assistant', text = id): Message =>
  ({ id, convId: 'c', parentId, role, text: role === 'user' ? text : '', parts: role === 'assistant' ? [{ type: 'text', text }] : [], createdAt: t, status: 'done' });

/** u1 a1 u2 a2 ... chained, each with `chars` of text. */
function chain(pairs: number, chars = 40): Message[] {
  const out: Message[] = [];
  let parent: string | null = null;
  for (let i = 1; i <= pairs; i++) {
    const u = m(`u${i}`, parent, i * 2 - 1, 'user', 'q'.repeat(chars));
    const a = m(`a${i}`, u.id, i * 2, 'assistant', 'r'.repeat(chars));
    out.push(u, a);
    parent = a.id;
  }
  return out;
}

describe('token estimator', () => {
  it('is zero for empty, roughly chars/4 for prose, denser for CJK', () => {
    expect(estimateTokens('')).toBe(0);
    const prose = estimateTokens('the quick brown fox jumps over the lazy dog '.repeat(10));
    expect(prose).toBeGreaterThan(80);
    expect(prose).toBeLessThan(160);
    expect(estimateTokens('你'.repeat(100))).toBeGreaterThan(estimateTokens('a'.repeat(100)) * 2);
    expect(estimateTokens('hello world hello')).toBeGreaterThan(estimateTokens('hello'));
  });

  it('counts attachments and tool results, ignores thought parts', () => {
    const withImage = m('u', null, 1, 'user', 'hi');
    withImage.attachments = [{ id: 'a', kind: 'image', name: 'x.png', mime: 'image/png', size: 10, data: 'AA' }];
    expect(estimateMessageTokens(withImage)).toBeGreaterThan(1_000);
    const thought: Message = { ...m('a', 'u', 2, 'assistant', 'ok'), parts: [{ type: 'thought', text: 'x'.repeat(4_000) }, { type: 'text', text: 'ok' }] };
    expect(estimateMessageTokens(thought)).toBeLessThan(20);
  });
});

describe('context budget', () => {
  it('estimates, flags compaction past the threshold, and anchors on provider usage', () => {
    const path = chain(4, 400);
    const est = contextBudget({ path, limitTokens: 1_200, reserveOutputTokens: 200 });
    expect(est.source).toBe('estimate');
    expect(est.shouldCompact).toBe(true);
    expect(est.remainingTokens).toBe(Math.max(0, est.usableTokens - est.usedTokens));

    const small = contextBudget({ path: chain(1, 10), limitTokens: 128_000 });
    expect(small.shouldCompact).toBe(false);
    expect(small.overBudget).toBe(false);

    path[path.length - 1].usage = { input: 1_500, output: 50 };
    const measured = contextBudget({ path, limitTokens: 2_000, reserveOutputTokens: 200 });
    expect(measured.source).toBe('usage');
    expect(measured.usedTokens).toBe(1_550);
  });
});

describe('compaction planning and wire shape', () => {
  it('keeps the recent tail starting on a user message and refuses short paths', () => {
    const path = chain(6);
    const plan = planCompaction(path, { keepRecentMessages: 5 })!;
    expect(plan.kept[0].role).toBe('user');
    expect(plan.covered.length + plan.kept.length).toBe(path.length);
    expect(plan.coversThroughId).toBe(plan.covered[plan.covered.length - 1].id);
    expect(planCompaction(chain(1))).toBeNull();
    expect(planCompaction([])).toBeNull();
  });

  it('covers more when a target budget demands it', () => {
    const path = chain(10, 2_000);
    const relaxed = planCompaction(path, { keepRecentMessages: 6 })!;
    const tight = planCompaction(path, { keepRecentMessages: 6, targetTokens: 1_500 })!;
    expect(tight.covered.length).toBeGreaterThan(relaxed.covered.length);
    expect(tight.kept.length).toBeGreaterThanOrEqual(2);
  });

  it('historyToWire swaps covered messages for the summary and keeps the rest verbatim', () => {
    const path = chain(6);
    const plan = planCompaction(path, { keepRecentMessages: 4 })!;
    const node = makeCompactNode({
      id: 'k1', convId: 'c', parentId: path[path.length - 1].id, summary: 'SUMMARY',
      plan, createdBy: 'manual', createdAt: 99,
    });
    const next = m('u7', 'k1', 100, 'user', 'next question');
    const wire = historyToWire([...path, node, next]);
    expect(wire[0].role).toBe('user');
    expect((wire[0] as { text: string }).text).toContain('SUMMARY');
    // Kept tail (u5 a5 u6 a6) + the new question, nothing covered.
    expect(wire).toHaveLength(1 + plan.kept.length + 1);
    expect(wire.at(-1)).toEqual({ role: 'user', text: 'next question' });
    // Originals untouched.
    expect(path).toHaveLength(12);
    expect(path[0].text).toBe('q'.repeat(40));
    // Budget shrinks after compaction.
    const before = contextBudget({ path, limitTokens: 128_000 }).usedTokens;
    const after = contextBudget({ path: [...path, node], limitTokens: 128_000 }).usedTokens;
    expect(after).toBeLessThan(before);
  });

  it('a second compaction supersedes the first and its request includes the prior summary', () => {
    const path = chain(6);
    const plan1 = planCompaction(path, { keepRecentMessages: 4 })!;
    const node1 = makeCompactNode({ id: 'k1', convId: 'c', parentId: 'a6', summary: 'FIRST', plan: plan1, createdBy: 'auto', createdAt: 50 });
    const more = [m('u7', 'k1', 51, 'user'), m('a7', 'u7', 52, 'assistant'), m('u8', 'a7', 53, 'user'), m('a8', 'u8', 54, 'assistant')];
    const full = [...path, node1, ...more];
    const plan2 = planCompaction(full, { keepRecentMessages: 2 })!;
    expect(compactionRequestMessages(plan2).some((w) => w.role === 'user' && w.text.includes('FIRST'))).toBe(true);
    const node2 = makeCompactNode({ id: 'k2', convId: 'c', parentId: 'a8', summary: 'SECOND', plan: plan2, createdBy: 'auto', createdAt: 60 });
    const wire = historyToWire([...full, node2]);
    const texts = wire.map((w) => (w.role === 'tool' ? w.result : w.text)).join('\n');
    expect(texts).toContain('SECOND');
    expect(texts).not.toContain('FIRST');
  });
});

describe('usage capture in runTurn', () => {
  it('folds split/cumulative usage per round: last input, summed output', async () => {
    let round = 0;
    const adapter: ProviderAdapter = {
      async *stream() {
        if (round++ === 0) {
          yield { type: 'usage', input: 100 } as StreamEvent;
          yield { type: 'text', text: 'checking' } as StreamEvent;
          yield { type: 'usage', output: 10 } as StreamEvent;
          yield { type: 'tool_calls', calls: [{ id: 't1', name: 'echo', arguments: '{}' }] } as StreamEvent;
        } else {
          // Cumulative within the round: 5 then 12 must count once, as 12.
          yield { type: 'usage', input: 140, output: 5 } as StreamEvent;
          yield { type: 'text', text: 'done' } as StreamEvent;
          yield { type: 'usage', output: 12 } as StreamEvent;
        }
      },
      listModels: async () => [],
    };
    const msg = m('a', 'u', 1, 'assistant', '');
    msg.parts = [];
    await runTurn({
      adapter, request: { providerId: 'p', providerLabel: 'P', baseUrl: '', apiKey: '', model: 'x' },
      history: [{ role: 'user', text: 'q' }], message: msg,
      executeTool: async () => 'ok', onChange: () => {}, signal: new AbortController().signal,
    });
    expect(msg.usage).toEqual({ input: 140, output: 22 });
  });

  it('leaves usage unset when the provider reports none', async () => {
    const adapter: ProviderAdapter = {
      async *stream() { yield { type: 'text', text: 'hi' } as StreamEvent; },
      listModels: async () => [],
    };
    const msg = m('a', 'u', 1, 'assistant', '');
    msg.parts = [];
    await runTurn({
      adapter, request: { providerId: 'p', providerLabel: 'P', baseUrl: '', apiKey: '', model: 'x' },
      history: [], message: msg, executeTool: async () => '', onChange: () => {}, signal: new AbortController().signal,
    });
    expect(msg.usage).toBeUndefined();
  });
});
