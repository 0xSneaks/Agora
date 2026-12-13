// Generic provider CORS proxy (opt-in). Licensed under GPL-3.0.
//
// Some providers do not answer browser preflight requests, so the PWA
// cannot call them directly. This same-origin Edge Function relays to a
// FIXED allowlist of provider API bases (below) when — and only when — the
// user has enabled the `corsProxyEnabled` setting in the app (the client
// gate; see CORS-PROXY.md). The existing OpenCode Go routes under
// api/proxy/* are separate and unchanged.
//
//   POST /api/proxy?provider=deepseek&path=/chat/completions
//   GET  /api/proxy?provider=groq&path=/models
//
// Adapters build this by appending "/chat/completions" to
// corsProxyBase(providerId) (src/core/library.ts); the appended path lands
// in the `path` query value. Extra query params (e.g. Gemini's alt=sse)
// are forwarded; a "?…" embedded in `path` is split off and merged.
//
// SSRF posture: the caller can never choose a host. `provider` must be an
// allowlist key, the base URL is a compile-time constant, the relative
// path is validated (no scheme/host, no "..", no backslashes, no encoded
// traversal), redirects are refused rather than followed, only GET/POST
// are relayed, and only an allowlist of headers is forwarded (never
// Cookie/Host/forwarding headers). The Authorization/x-api-key value is
// the user's own provider key, supplied per request, never stored or
// logged here. There is deliberately no Access-Control-Allow-Origin:
// this endpoint is same-origin only, not a public relay for other sites.

export const config = { runtime: 'edge' };

/** Provider id -> fixed upstream base. Adding a provider is a code change. */
export const PROVIDER_PROXY_ALLOWLIST: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  deepseek: 'https://api.deepseek.com',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  mistral: 'https://api.mistral.ai/v1',
  xai: 'https://api.x.ai/v1',
  together: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  perplexity: 'https://api.perplexity.ai',
  // Deliberately absent: ollama/localhost and any custom base URL — a
  // caller-chosen or loopback/private target is exactly the SSRF hole
  // this design refuses. Local servers must allow the app origin (CORS)
  // or be reached through a tunnel the user controls.
};

const FORWARDED_HEADERS = [
  'authorization', 'content-type', 'accept',
  'x-api-key', 'x-goog-api-key',
  'anthropic-version', 'anthropic-beta',
  'openai-organization', 'openai-project', 'openai-beta',
  'http-referer', 'x-title', 'x-opencode-session',
] as const;

const MAX_PATH_LENGTH = 512;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120_000;

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** True for IP literals and private/loopback/link-local hostnames. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host.includes(':')) return true; // any IPv6 literal
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    || a >= 224;
}

export type ProxyTarget =
  | { ok: true; provider: string; url: string }
  | { ok: false; status: number; message: string };

/** Validate provider + relative path and build the upstream URL. Pure. */
export function resolveProxyTarget(requestUrl: string): ProxyTarget {
  let req: URL;
  try { req = new URL(requestUrl); } catch { return { ok: false, status: 400, message: 'Bad request URL' }; }
  const provider = req.searchParams.get('provider') ?? '';
  const base = PROVIDER_PROXY_ALLOWLIST[provider];
  if (!base) return { ok: false, status: 403, message: `Provider not allowlisted: ${provider || '(missing)'}` };

  let rawPath = req.searchParams.get('path') ?? '';
  // Adapters may append "?alt=sse" after the path; split and merge below.
  const embeddedQuery = rawPath.includes('?') ? rawPath.slice(rawPath.indexOf('?') + 1) : '';
  if (embeddedQuery) rawPath = rawPath.slice(0, rawPath.indexOf('?'));

  if (!rawPath || rawPath.length > MAX_PATH_LENGTH) {
    return { ok: false, status: 400, message: 'Missing or overlong path' };
  }
  if (/[\s\\\u0000-\u001f\u007f#]/.test(rawPath) || rawPath.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(rawPath)) {
    return { ok: false, status: 400, message: 'Invalid path' };
  }
  // Decode each segment to catch %2e%2e, %2f, %5c traversal smuggling.
  const segments = rawPath.replace(/^\/+/, '').split('/');
  for (const seg of segments) {
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return { ok: false, status: 400, message: 'Invalid path encoding' }; }
    if (decoded === '..' || decoded === '.' || /[/\\]/.test(decoded) || /[\u0000-\u001f\u007f]/.test(decoded)) {
      return { ok: false, status: 400, message: 'Invalid path segment' };
    }
  }
  if (!/^[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(rawPath)) {
    return { ok: false, status: 400, message: 'Invalid path characters' };
  }

  const upstream = new URL(base + '/' + segments.join('/'));
  // Defense in depth: the built URL must still be the allowlisted host.
  const baseUrl = new URL(base);
  if (upstream.protocol !== 'https:' || upstream.hostname !== baseUrl.hostname
    || upstream.username || upstream.password || isPrivateHost(upstream.hostname)) {
    return { ok: false, status: 403, message: 'Upstream not allowed' };
  }
  const params = new URLSearchParams(embeddedQuery);
  for (const [k, v] of req.searchParams) {
    if (k !== 'provider' && k !== 'path') params.set(k, v);
  }
  const qs = params.toString();
  if (qs) upstream.search = qs;
  return { ok: true, provider, url: upstream.toString() };
}

export async function handleProxyRequest(
  request: Request,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return jsonError(405, 'Method not allowed: use GET or POST');
  }
  const target = resolveProxyTarget(request.url);
  if (!target.ok) return jsonError(target.status, target.message);

  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return jsonError(413, 'Request body too large');

  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }

  if (target.provider === 'opencode-go') {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(headers['x-opencode-session'] ?? '')) {
      headers['x-opencode-session'] = `sneaky-alpha-${crypto.randomUUID()}`;
    }
    headers['user-agent'] = '0x-sneaky-alpha/0.1.0';
  } else {
    delete headers['x-opencode-session'];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetchFn(target.url, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? request.body : undefined,
      redirect: 'manual', // never follow a redirect to an unvetted host
      signal: controller.signal,
      // Edge runtimes require this when streaming a request body.
      // @ts-expect-error duplex is not in the DOM lib types
      duplex: 'half',
    });
  } catch {
    return jsonError(502, `Could not reach provider: ${target.provider}`);
  } finally {
    clearTimeout(timer);
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    return jsonError(502, 'Provider redirect refused');
  }
  const responseHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const contentType = upstream.headers.get('content-type');
  if (contentType) responseHeaders['Content-Type'] = contentType;
  // Streamed straight back (SSE included); Set-Cookie etc. never relayed.
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export default function handler(request: Request): Promise<Response> {
  return handleProxyRequest(request);
}
