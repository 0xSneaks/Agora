// Lane C: MathML math, fuller i18n, hybrid embedding RAG, CORS proxy.
import { describe, expect, it } from 'vitest';
import { renderMarkdown, renderMath } from '../src/core/markdown';
import {
  cosineSimilarity, corsProxyBase, corsProxyUrl, dirForLocale, embedText, EMBEDDING_DIM,
  I18N_KEYS, isCorsProxyEnabled, isRtl, LOCALES, normalizeLocale, searchCorpus, t,
  type RagDoc,
} from '../src/core/library';
import { handleProxyRequest, isPrivateHost, PROVIDER_PROXY_ALLOWLIST, resolveProxyTarget } from '../api/proxy';

describe('math rendering (TeX -> MathML, no KaTeX dep)', () => {
  it('renders fractions, roots, scripts and Greek as MathML', () => {
    const html = renderMarkdown('Energy $E = mc^2$ and $\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$ plus $\\alpha_i$');
    expect(html).toContain('<math');
    expect(html).toContain('<msup>');
    expect(html).toContain('<mfrac>');
    expect(html).toContain('<msqrt>');
    expect(html).toContain('±');
    expect(html).toContain('α');
    expect(html).toContain('<msub>');
    expect(html).toContain('class="math inline"');
  });
  it('renders display math, sums with limits, matrices and cases', () => {
    const html = renderMarkdown('$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$');
    expect(html).toContain('class="math display"');
    expect(html).toContain('display="block"');
    expect(html).toContain('<msubsup>');
    expect(html).toContain('∑');
    const m = renderMath('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', true);
    expect(m).toContain('<mtable>');
    expect(m).toContain('<mtd>');
    const c = renderMarkdown('\\[ f(x)=\\begin{cases} x & x>0 \\\\ 0 & x\\le 0 \\end{cases} \\]');
    expect(c).toContain('class="math display"');
    expect(c).toContain('<mtable');
  });
  it('supports \\( \\), text, fonts, accents, binom and nth root', () => {
    expect(renderMarkdown('\\(x \\in \\mathbb{R}\\)')).toContain('double-struck');
    expect(renderMath('\\text{if } x \\ge 0')).toContain('<mtext>if </mtext>');
    expect(renderMath('\\hat{y} + \\vec{v}')).toContain('<mover>');
    expect(renderMath('\\binom{n}{k}')).toContain('linethickness="0"');
    expect(renderMath('\\sqrt[3]{x}')).toContain('<mroot>');
    expect(renderMath('\\lim_{x \\to \\infty} \\sin x')).toContain('∞');
  });
  it('is injection-safe: href/class/script in TeX cannot emit markup', () => {
    const html = renderMarkdown('$\\href{javascript:alert(1)}{click}$ $$<script>alert(1)</script>$$');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<script>');
    expect(html).toContain('click');
    expect(renderMath('\\class{evil}{x}')).not.toContain('class="evil"');
    expect(renderMath('\\unknowncmd{x}')).toContain('\\unknowncmd');
  });
  it('does not swallow prices or code spans as math', () => {
    const html = renderMarkdown('It costs $5 and $10 total, code `$x^2$` stays.');
    expect(html).not.toContain('<math');
    expect(html).toContain('<code>$x^2$</code>');
    expect(renderMarkdown('price \\$5')).toContain('$5');
  });
});

describe('i18n expansion', () => {
  it('has 20 locales and every key in every locale', () => {
    expect(LOCALES).toHaveLength(20);
    expect(I18N_KEYS.length).toBeGreaterThanOrEqual(40);
    for (const [code] of LOCALES) {
      for (const key of I18N_KEYS) {
        const s = t(code, key, { name: 'X' });
        expect(s, `${code}/${key}`).toBeTruthy();
        if (code !== 'en') expect(s, `${code}/${key}`).not.toBe(key);
      }
    }
  });
  it('translates Settings/Library/Message labels, interpolates, normalizes', () => {
    expect(t('es', 'delete')).toBe('Eliminar');
    expect(t('ja', 'sources')).toBe('ソース');
    expect(t('de', 'skillInstalled', { name: 'Review' })).toContain('Review');
    expect(t('es-MX', 'settings')).toBe('Ajustes');
    expect(t('pt', 'settings')).toBe(t('pt-BR', 'settings'));
    expect(t('zh-HK', 'settings')).toBe('設定');
    expect(t('xx-YY', 'settings')).toBe('Settings');
    expect(normalizeLocale(undefined)).toBe('en');
    expect(isRtl('ar')).toBe(true);
    expect(isRtl('he-IL')).toBe(true);
    expect(dirForLocale('fr')).toBe('ltr');
  });
});

const doc = (id: string, text: string, title = 'Chat'): RagDoc =>
  ({ id, convId: id, title, role: 'user', text, createdAt: 1 });

describe('embedding RAG (hashing vectors + TF-IDF fallback)', () => {
  it('embeds deterministically, normalized, with semantic cosine ordering', () => {
    const a = embedText('car buying price');
    expect(a).toHaveLength(EMBEDDING_DIM);
    expect(embedText('car buying price')).toEqual(a);
    let norm = 0; for (const v of a) norm += v * v;
    expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
    const synonym = cosineSimilarity(a, embedText('automobile purchase cost'));
    const unrelated = cosineSimilarity(a, embedText('pizza pasta tomato recipe'));
    expect(synonym).toBeGreaterThan(0.3);
    expect(synonym).toBeGreaterThan(unrelated + 0.2);
  });
  it('finds synonym-only matches with zero shared words (hybrid + embedding)', () => {
    const docs = [
      doc('1', 'We talked about the car buying price and the lease payment'),
      doc('2', 'pizza pasta dinner recipe tomato basil'),
    ];
    const hits = searchCorpus(docs, 'automobile purchase cost');
    expect(hits[0]?.id).toBe('1');
    expect(hits[0].tfidfScore).toBe(0);
    expect(hits[0].embeddingScore).toBeGreaterThan(0.22);
    expect(searchCorpus(docs, 'automobile purchase cost', 8, { mode: 'embedding' })[0]?.id).toBe('1');
    // TF-IDF fallback mode keeps the old exact-term behavior.
    expect(searchCorpus(docs, 'automobile purchase cost', 8, { mode: 'tfidf' })).toEqual([]);
    expect(searchCorpus(docs, 'car lease', 8, { mode: 'tfidf' })[0]?.id).toBe('1');
  });
  it('still ranks exact matches first and returns [] for nonsense', () => {
    const docs = [
      doc('1', 'Kalshi exit rules trailing stop profit floor'),
      doc('2', 'pizza pasta dinner recipe tomato'),
    ];
    expect(searchCorpus(docs, 'trailing stop exit')[0].id).toBe('1');
    expect(searchCorpus(docs, 'zzzqqq')).toEqual([]);
    expect(searchCorpus([], 'car')).toEqual([]);
  });
});

describe('CORS proxy (api/proxy.ts)', () => {
  it('resolves allowlisted providers and merges query params', () => {
    expect(resolveProxyTarget('https://app.test/api/proxy?provider=deepseek&path=/chat/completions'))
      .toMatchObject({ ok: true, url: 'https://api.deepseek.com/chat/completions' });
    expect(resolveProxyTarget('https://app.test/api/proxy?provider=google&path=/models/gemini-x:streamGenerateContent?alt=sse'))
      .toMatchObject({ ok: true, url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse' });
    expect(corsProxyBase('groq') + '/models').toBe('/api/proxy?provider=groq&path=/models');
    expect(corsProxyUrl('openai', 'chat/completions')).toContain('path=/chat/completions');
    expect(() => corsProxyBase('../evil')).toThrow();
  });
  it('rejects non-allowlisted providers and SSRF path tricks', () => {
    for (const url of [
      'https://app.test/api/proxy?provider=ollama&path=/api/chat',
      'https://app.test/api/proxy?provider=evil&path=/x',
      'https://app.test/api/proxy?path=/models',
      'https://app.test/api/proxy?provider=openai&path=//169.254.169.254/latest/meta-data',
      'https://app.test/api/proxy?provider=openai&path=/../admin',
      'https://app.test/api/proxy?provider=openai&path=%2e%2e%2fadmin',
      'https://app.test/api/proxy?provider=openai&path=/x%2f..%2fadmin',
      'https://app.test/api/proxy?provider=openai&path=https://evil.test/x',
      'https://app.test/api/proxy?provider=openai&path=/x\\y',
      'https://app.test/api/proxy?provider=openai',
    ]) {
      expect(resolveProxyTarget(url).ok, url).toBe(false);
    }
    expect(isPrivateHost('127.0.0.1')).toBe(true);
    expect(isPrivateHost('10.0.0.5')).toBe(true);
    expect(isPrivateHost('169.254.169.254')).toBe(true);
    expect(isPrivateHost('192.168.1.1')).toBe(true);
    expect(isPrivateHost('::1')).toBe(true);
    expect(isPrivateHost('localhost')).toBe(true);
    expect(isPrivateHost('api.openai.com')).toBe(false);
    for (const base of Object.values(PROVIDER_PROXY_ALLOWLIST)) {
      const u = new URL(base);
      expect(u.protocol).toBe('https:');
      expect(isPrivateHost(u.hostname)).toBe(false);
    }
  });
  it('relays only allowlisted headers, streams SSE, refuses redirects/methods', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Set-Cookie': 'x=1' } });
    }) as typeof fetch;
    const req = new Request('https://app.test/api/proxy?provider=deepseek&path=/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json', Cookie: 's=1', 'X-Evil': '1' },
      body: '{"model":"m"}',
    });
    const res = await handleProxyRequest(req, fetchFn);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data: {}\n\n');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(calls[0].url).toBe('https://api.deepseek.com/chat/completions');
    expect(calls[0].init.headers).toEqual({ authorization: 'Bearer k', 'content-type': 'application/json' });
    expect(calls[0].init.redirect).toBe('manual');

    const redirecting = (async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } })) as typeof fetch;
    expect((await handleProxyRequest(new Request('https://app.test/api/proxy?provider=groq&path=/models'), redirecting)).status).toBe(502);
    expect((await handleProxyRequest(new Request('https://app.test/api/proxy?provider=groq&path=/models', { method: 'DELETE' }), fetchFn)).status).toBe(405);
    expect((await handleProxyRequest(new Request('https://app.test/api/proxy?provider=nope&path=/models'), fetchFn)).status).toBe(403);
  });
  it('opt-in flag is read defensively', () => {
    expect(isCorsProxyEnabled({ corsProxyEnabled: true })).toBe(true);
    expect(isCorsProxyEnabled({ corsProxyEnabled: 'yes' })).toBe(false);
    expect(isCorsProxyEnabled({})).toBe(false);
    expect(isCorsProxyEnabled(undefined)).toBe(false);
    expect(isCorsProxyEnabled(null)).toBe(false);
  });
});
