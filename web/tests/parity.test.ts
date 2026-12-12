import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/core/markdown';
import { allPrompts, extractCitations, parseSkillMarkdown, renderPrompt, resolveSystemPrompt, searchCorpus, t } from '../src/core/library';
import { parseChatGptExport, parseClaudeExport, sanitizeSettings } from '../src/core/backup';
import { shareText } from '../src/core/chat';
import { generateImage } from '../src/core/tools/imagegen';
import type { Message } from '../src/core/types';

describe('markdown depth', () => {
  it('renders GFM tables with alignment', () => {
    const html = renderMarkdown('| A | B |\n|:--|--:|\n| 1 | 2 |');
    expect(html).toContain('<table>');
    expect(html).toContain('text-align:right');
    expect(html).toContain('<td style="text-align:left">1</td>');
  });
  it('renders display and inline LaTeX safely', () => {
    expect(renderMarkdown('$$x^2+1$$')).toContain('math display');
    expect(renderMarkdown('value $a<b$ end')).toContain('math inline');
    expect(renderMarkdown('$$<script>$$')).not.toContain('<script>');
  });
  it('renders images and task lists, blocks unsafe urls', () => {
    expect(renderMarkdown('![cat](https://x.test/c.png)')).toContain('<img');
    expect(renderMarkdown('![x](javascript:alert(1))')).not.toContain('<img');
    expect(renderMarkdown('- [x] done\n- [ ] todo')).toContain('type="checkbox" disabled checked');
  });
});

describe('prompts library', () => {
  it('renders variables and resolves per-conversation over active over fallback', () => {
    expect(renderPrompt('Hi {{name}} {{missing}}', { name: 'S' })).toBe('Hi S {{missing}}');
    const custom = [{ id: 'p1', name: 'Mine', body: 'Custom {{model}}' }];
    expect(resolveSystemPrompt({ conversationPromptId: 'p1', custom, fallback: 'fb', vars: { model: 'm' } })).toBe('Custom m');
    expect(resolveSystemPrompt({ activePromptId: 'builtin-concise', fallback: 'fb' })).toContain('concisely');
    expect(resolveSystemPrompt({ fallback: 'fb' })).toBe('fb');
    expect(allPrompts(custom).length).toBeGreaterThan(4);
  });
});

describe('skills + citations + i18n', () => {
  it('parses SKILL.md frontmatter and plain markdown', () => {
    expect(parseSkillMarkdown('---\nname: Review\ndescription: Reviews code\n---\n# Body\nDo it.'))
      .toMatchObject({ name: 'Review', description: 'Reviews code' });
    expect(parseSkillMarkdown('# Deploy\nShip safely.').name).toBe('Deploy');
  });
  it('extracts deduped citations', () => {
    const c = extractCitations('See [Docs](https://a.test) and https://a.test plus [B](https://b.test/x).');
    expect(c.map((x) => x.url)).toEqual(['https://a.test', 'https://b.test/x']);
  });
  it('translates core strings with fallback', () => {
    expect(t('es', 'settings')).toBe('Ajustes');
    expect(t('xx', 'settings')).toBe('Settings');
  });
});

describe('local RAG search', () => {
  it('ranks relevant history first', () => {
    const docs = [
      { id: '1', convId: 'a', title: 'Kalshi', role: 'user', text: 'Kalshi exit rules trailing stop profit floor', createdAt: 1 },
      { id: '2', convId: 'b', title: 'Food', role: 'user', text: 'pizza pasta dinner recipe tomato', createdAt: 2 },
    ];
    const hits = searchCorpus(docs, 'trailing stop exit');
    expect(hits[0].id).toBe('1');
    expect(searchCorpus(docs, 'zzzqqq')).toEqual([]);
  });
});

describe('ChatGPT / Claude imports', () => {
  it('parses ChatGPT mapping via current_node chain', () => {
    const data = [{ title: 'T', create_time: 1700000000, current_node: 'n2', mapping: {
      n1: { parent: null, message: { author: { role: 'user' }, content: { parts: ['hello'] }, create_time: 1700000000 } },
      n2: { parent: 'n1', message: { author: { role: 'assistant' }, content: { parts: ['hi there'] }, create_time: 1700000001 } },
    } }];
    const r = parseChatGptExport(data);
    expect(r.conversations).toHaveLength(1);
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(r.messages[1].parentId).toBe(r.messages[0].id);
  });
  it('parses Claude chat_messages', () => {
    const r = parseClaudeExport([{ name: 'C', created_at: '2026-01-01T00:00:00Z', chat_messages: [
      { sender: 'human', text: 'q', created_at: '2026-01-01T00:00:00Z' },
      { sender: 'assistant', content: [{ type: 'text', text: 'a' }], created_at: '2026-01-01T00:01:00Z' },
    ] }]);
    expect(r.messages).toHaveLength(2);
    expect(r.messages[1].parts[0]).toMatchObject({ type: 'text', text: 'a' });
  });
  it('sanitizes new settings, drops secret-shaped fields', () => {
    const out: any = sanitizeSettings({ prompts: [{ id: 'p', name: 'N', body: 'B', apiKey: 'x' }],
      skills: [{ id: 's', name: 'S', body: 'B' }], language: 'es', ragEnabled: false, apiKey: 'secret' });
    expect(out.prompts).toHaveLength(1);
    expect(out.skills[0].enabled).toBe(true);
    expect(out.language).toBe('es');
    expect(JSON.stringify(out)).not.toContain('secret');
  });
});

describe('share + image gen', () => {
  it('formats share text', () => {
    const msgs = [
      { role: 'user', text: 'q', parts: [] },
      { role: 'assistant', text: '', parts: [{ type: 'text', text: 'a' }] },
    ] as unknown as Message[];
    expect(shareText(msgs, 'Title')).toContain('You:\nq');
    expect(shareText(msgs)).toContain('Assistant:\na');
  });
  it('calls images endpoint and embeds result', async () => {
    let url = '';
    const fetchFn = async (u: any) => { url = String(u); return { ok: true, json: async () => ({ data: [{ b64_json: 'AAAA' }] }) } as Response; };
    const out = await generateImage({ baseUrl: 'https://api.test/v1', apiKey: 'k', model: 'm', prompt: 'cat', fetchFn: fetchFn as any });
    expect(url).toBe('https://api.test/v1/images/generations');
    expect(out).toContain('data:image/png;base64,AAAA');
  });
});
