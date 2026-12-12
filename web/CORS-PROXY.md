# CORS proxy design (generic provider proxy)

Status: implemented in `api/proxy.ts`; client opt-in toggle in
Settings → Library tools (`corsProxyEnabled`). The pre-existing OpenCode Go
routes (`api/proxy/models.ts`, `api/proxy/chat/completions.ts`,
`api/_opencode-proxy.ts`) are unchanged and keep working independently.

## Why

The PWA runs entirely in the browser. Providers that don't return
`Access-Control-Allow-Origin` on preflight can't be called directly, no
matter how correct the key is. A same-origin relay removes CORS from the
equation: the browser talks to its own origin, the Edge Function talks to
the provider.

## Opt-in rule

The proxy is **off by default per user**. The app only routes through it
when the user enables **"Route provider calls through this site's CORS
proxy"** (`corsProxyEnabled === true` in settings; read defensively via
`isCorsProxyEnabled()` in `src/core/library.ts` until the field lands in
the `Settings` type in `src/core/settings.ts` — follow-up for that lane:
add `corsProxyEnabled?: boolean` to `Settings` + `DEFAULT_SETTINGS` +
backup sanitizer allowlist).

The server cannot see the client setting, so the toggle is a client gate,
not a server authorization. Anyone who can reach the deployment can call
the endpoint with **their own** provider key. That is the same exposure
the OpenCode Go proxy already has. Mitigations available at deploy time:
Vercel Firewall rate-limit rules on `/api/proxy`, Deployment Protection,
or removing providers from the allowlist. The endpoint is deliberately
**not** a public CORS relay: it sends no `Access-Control-Allow-Origin`,
so other websites cannot use it from a browser.

## Request shape

```
POST /api/proxy?provider=deepseek&path=/chat/completions
GET  /api/proxy?provider=groq&path=/models
POST /api/proxy?provider=google&path=/models/gemini-x:streamGenerateContent&alt=sse
```

Client wiring: `corsProxyBase(providerId)` in `src/core/library.ts`
returns `/api/proxy?provider=<id>&path=`; adapters append
`/chat/completions`, `/messages`, `/models`, … and the appended text lands
in the `path` query value. A `?…` appended after the path (Gemini's
`?alt=sse`) is split off server-side and merged with the other query
params. Suggested `baseUrlFor` integration (settings lane, not done here):

```ts
if (isCorsProxyEnabled(s) && PROVIDER_PROXY_IDS.has(p.id)) return corsProxyBase(p.id);
```

where `PROVIDER_PROXY_IDS` mirrors the server allowlist keys. Custom
providers and Ollama are never proxied (see SSRF below).

## Allowlist

`provider` must be a key of `PROVIDER_PROXY_ALLOWLIST` in `api/proxy.ts`
(openai, anthropic, google, deepseek, qwen, groq, openrouter,
opencode-go, mistral, xai, together, fireworks, perplexity). Each maps to
a **compile-time-constant** `https://` base URL. Adding a provider is a
code review, not a runtime input.

## SSRF guards

- The caller never supplies a host, scheme, or port — only an allowlist
  key plus a relative path.
- Path validation: length cap (512), no whitespace/backslash/control
  characters/`#`, no leading `//`, no scheme prefix, per-segment
  percent-decoding to reject `%2e%2e` / `%2f` / `%5c` traversal smuggling,
  restricted character set.
- Defense in depth: the constructed URL is re-checked — `https:` only,
  hostname exactly the allowlisted host, no userinfo, and
  `isPrivateHost()` rejects IP literals and loopback/private/link-local/
  CGNAT/multicast ranges plus `.local`/`.internal`/`.home.arpa` names.
  (Allowlist bases are public provider hosts today; this keeps a future
  allowlist edit from silently pointing at an internal address. DNS
  rebinding against a public provider hostname is out of scope — the
  platform resolver fetches the real provider.)
- Redirects are **refused** (`redirect: 'manual'`, 3xx → 502), never
  followed to an unvetted host.
- Methods: `GET` and `POST` only. Declared body size cap 10 MB (413).
  Upstream connect timeout 120 s; the response body (SSE included) is
  streamed back untouched.
- Headers: only an allowlist is forwarded (`authorization`, `x-api-key`,
  `x-goog-api-key`, `anthropic-version`, `anthropic-beta`,
  `openai-organization/project/beta`, `content-type`, `accept`,
  `http-referer`, `x-title`). `Cookie`, `Host`, and forwarding headers
  are never relayed; upstream `Set-Cookie` is never relayed back.
  Responses carry `Cache-Control: no-store` and `nosniff`.

## Keys and logging

The forwarded key is the user's own provider key, supplied by the app per
request from its on-device secret store. `api/proxy.ts` has no logging, no
storage, and no environment variables. The platform (Vercel) logs request
metadata (path, status, time) — note the path contains the provider id
and endpoint, never the key (keys travel in headers, not the URL; the
Gemini adapter must keep using `x-goog-api-key`, not `?key=`).

## What this does not solve

- Providers not on the allowlist (add them in code, or use a provider
  with browser CORS).
- Local/LAN servers (Ollama): proxying to loopback/private addresses is
  exactly the SSRF hole this design refuses. Use `OLLAMA_ORIGINS` + HTTPS
  or a user-controlled tunnel.
- Abuse of the deployment as a free relay with someone else's key:
  bounded by the allowlist + no-CORS + deploy-time rate limiting above.
