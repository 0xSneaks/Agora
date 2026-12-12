// Prompts library, skills, citations, local RAG search and i18n. GPL-3.0.
export interface PromptTemplate { id: string; name: string; body: string; builtin?: boolean }
export interface Skill { id: string; name: string; description: string; body: string; enabled: boolean }

export const BUILTIN_PROMPTS: PromptTemplate[] = [
  { id: 'builtin-default', name: 'Default', body: '', builtin: true },
  { id: 'builtin-concise', name: 'Concise', body: 'Answer concisely. Lead with the result, then only the evidence needed.', builtin: true },
  { id: 'builtin-engineer', name: 'Senior engineer', body: 'You are a senior engineer. State the real problem, compare approaches when the choice matters, verify claims, and label VERIFIED / INFERENCE / UNKNOWN. Date: {{date}}.', builtin: true },
  { id: 'builtin-research', name: 'Research with citations', body: 'Research carefully. Cite sources as markdown links for factual claims, distinguish verified facts from inference, and note uncertainty. Date: {{date}}.', builtin: true },
  { id: 'builtin-tutor', name: 'Tutor', body: 'Teach step by step in plain language. Check understanding with one short question at a time.', builtin: true },
];

export function allPrompts(custom: PromptTemplate[] = []): PromptTemplate[] {
  const ids = new Set(custom.map((p) => p.id));
  return [...BUILTIN_PROMPTS.filter((p) => !ids.has(p.id)), ...custom];
}
export function renderPrompt(body: string, vars: Record<string, string> = {}): string {
  const now = new Date();
  const all: Record<string, string> = {
    date: now.toLocaleDateString(), time: now.toLocaleTimeString(),
    datetime: now.toLocaleString(), year: String(now.getFullYear()), ...vars,
  };
  return body.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k) => all[k] ?? m);
}
export function resolveSystemPrompt(opts: {
  conversationPromptId?: string; activePromptId?: string; custom?: PromptTemplate[];
  fallback?: string; vars?: Record<string, string>;
}): string {
  const prompts = allPrompts(opts.custom);
  const picked = prompts.find((p) => p.id === opts.conversationPromptId)
    ?? prompts.find((p) => p.id === opts.activePromptId);
  const body = picked?.body?.trim() ? picked.body : (opts.fallback ?? '');
  return renderPrompt(body, opts.vars).trim();
}

/** Parse a SKILL.md: optional --- frontmatter (name/description) + markdown body. */
export function parseSkillMarkdown(text: string, fallbackName = 'Imported skill'): Omit<Skill, 'id' | 'enabled'> {
  let name = fallbackName, description = '', body = text.trim();
  const fm = body.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fm) {
    body = fm[2].trim();
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^(name|description)\s*:\s*(.+)$/i);
      if (m) { if (m[1].toLowerCase() === 'name') name = m[2].trim().replace(/^["']|["']$/g, ''); else description = m[2].trim().replace(/^["']|["']$/g, ''); }
    }
  } else {
    const h = body.match(/^#\s+(.+)$/m);
    if (h) name = h[1].trim();
    const para = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (para) description = para.slice(0, 160);
  }
  return { name: name.slice(0, 80) || fallbackName, description: description.slice(0, 240), body };
}

export interface Citation { index: number; title: string; url: string }
export function extractCitations(text: string): Citation[] {
  const seen = new Map<string, Citation>();
  const add = (title: string, url: string) => {
    const clean = url.replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    seen.set(clean, { index: seen.size + 1, title: title.trim() || clean, url: clean });
  };
  for (const m of text.matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g)) add(m[1], m[2]);
  for (const m of text.matchAll(/(^|[\s(])(https?:\/\/[^\s<)]+)/g)) add(m[2], m[2]);
  return [...seen.values()];
}

// --- Local RAG: hybrid TF-IDF + hashing-embedding cosine over history.
// No server, no key, works offline, history never leaves the device.
// The embedding is a signed feature-hashing vector (384 dims) over stemmed
// tokens, token bigrams, character trigrams (typos/morphology) and curated
// synonym-concept features, so "automobile purchase cost" can match a doc
// about "car buying price" with zero shared words. Honest scope: this is a
// lexical-semantic approximation, not a neural embedding model — it cannot
// capture paraphrase beyond its synonym/stem/trigram features. TF-IDF stays
// as an exact-term signal and a selectable fallback mode.
export interface RagDoc { id: string; convId: string; title: string; role: string; text: string; createdAt: number }
export interface RagHit extends RagDoc { score: number; tfidfScore: number; embeddingScore: number; snippet: string }
export interface SearchOptions { mode?: 'hybrid' | 'tfidf' | 'embedding'; /** Min embedding cosine for a hit with no shared terms. */ threshold?: number }
const STOP = new Set('the a an and or of to in is it for on with as at by from that this be are was were i you he she we they my your our me him her us them what when where which who how why can could should would do does did have has had not no yes if then than so such into about over under more most other some any only own same too very just'.split(' '));
export function tokenize(s: string): string[] {
  const raw = s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out: string[] = [];
  for (const w of raw) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/.test(w)) {
      // CJK has no word spaces: index characters + bigrams.
      const chars = [...w];
      out.push(...chars);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
    } else if (w.length > 2 && !STOP.has(w)) out.push(w);
  }
  return out;
}

/** Light suffix stemmer: enough to conflate buying/bought-adjacent forms. */
export function stemWord(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  for (const suf of ['ingly', 'edly', 'ing', 'edly', 'ed', 'ly', 'est', 'ers', 'er', 'es', 's']) {
    if (w.length - suf.length >= 3 && w.endsWith(suf)) return w.slice(0, -suf.length);
  }
  return w;
}

const SYNONYM_GROUPS: string[][] = [
  ['car', 'vehicle', 'automobile', 'auto'], ['buy', 'purchase', 'bought', 'buying', 'purchasing'],
  ['price', 'cost', 'pricing', 'fee', 'charge'], ['cheap', 'inexpensive', 'affordable', 'budget'],
  ['expensive', 'costly', 'pricey'], ['error', 'bug', 'failure', 'crash', 'broken'],
  ['fix', 'repair', 'resolve', 'debug'], ['chat', 'conversation', 'discussion', 'thread'],
  ['image', 'picture', 'photo', 'artwork'], ['video', 'clip', 'movie', 'film'],
  ['fast', 'quick', 'rapid', 'speed', 'swift'], ['slow', 'laggy', 'sluggish'],
  ['big', 'large', 'huge', 'massive'], ['small', 'tiny', 'little', 'mini'],
  ['start', 'begin', 'launch', 'initiate'], ['stop', 'end', 'finish', 'halt', 'quit'],
  ['create', 'build', 'make', 'generate', 'develop'], ['delete', 'remove', 'erase', 'wipe'],
  ['save', 'store', 'keep', 'persist'], ['search', 'find', 'lookup', 'query'],
  ['money', 'cash', 'payment', 'pay', 'paid', 'funds'], ['job', 'work', 'employment', 'career'],
  ['home', 'house', 'apartment', 'housing'], ['phone', 'mobile', 'iphone', 'android', 'smartphone'],
  ['computer', 'laptop', 'desktop', 'pc'], ['code', 'program', 'software', 'coding'],
  ['model', 'llm'], ['key', 'token', 'password', 'credential', 'secret'],
  ['account', 'login', 'signin', 'signup'], ['setting', 'config', 'preference', 'option', 'configuration'],
  ['file', 'document', 'doc'], ['learn', 'teach', 'study', 'tutorial', 'lesson'],
  ['help', 'assist', 'support', 'assistance'], ['weather', 'rain', 'snow', 'storm', 'forecast'],
  ['food', 'meal', 'recipe', 'cooking', 'dinner', 'lunch'], ['health', 'doctor', 'medical', 'hospital'],
  ['travel', 'trip', 'flight', 'hotel', 'vacation'], ['music', 'song', 'audio', 'album'],
  ['book', 'read', 'reading', 'novel'], ['game', 'gaming', 'play', 'playing'],
  ['trade', 'trading', 'market', 'stock', 'crypto', 'invest'], ['question', 'ask', 'asking'],
  ['answer', 'reply', 'response', 'respond'], ['summary', 'summarize', 'recap', 'overview'],
  ['translate', 'translation', 'language'], ['write', 'writing', 'draft', 'compose'],
  ['idea', 'suggestion', 'proposal', 'brainstorm'], ['plan', 'schedule', 'calendar', 'planning'],
  ['reminder', 'remind', 'alert', 'notification'], ['voice', 'speak', 'speech', 'talk', 'talking'],
  ['offline', 'local', 'device'], ['online', 'internet', 'web', 'website'],
  ['private', 'privacy', 'secure', 'security', 'safe', 'safety'], ['new', 'latest', 'recent'],
  ['old', 'previous', 'past', 'history', 'earlier'], ['good', 'great', 'excellent', 'best'],
  ['bad', 'poor', 'terrible', 'worst'], ['important', 'critical', 'priority', 'urgent'],
  ['problem', 'issue', 'trouble', 'difficulty'], ['change', 'update', 'modify', 'edit', 'adjust'],
  ['add', 'insert', 'include', 'append'], ['show', 'display', 'view', 'visible'],
  ['hide', 'hidden', 'conceal'], ['user', 'customer', 'client'], ['free', 'costless', 'gratis'],
  ['child', 'kid', 'son', 'daughter', 'baby'], ['dog', 'puppy', 'pet'], ['cat', 'kitten'],
  ['birthday', 'anniversary', 'celebration', 'party'], ['gift', 'present'],
  ['school', 'class', 'student', 'teacher', 'homework'], ['exercise', 'workout', 'fitness', 'gym', 'run', 'running'],
  ['sleep', 'tired', 'rest', 'nap'], ['happy', 'glad', 'joy', 'excited'], ['sad', 'unhappy', 'depressed', 'down'],
];
const CONCEPT = new Map<string, string>();
for (const group of SYNONYM_GROUPS) for (const w of group) CONCEPT.set(stemWord(w), group[0]);

export const EMBEDDING_DIM = 384;
function fnv1a(s: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
const embedCache = new Map<string, Float32Array>();
/** Deterministic L2-normalized hashing embedding of a text. */
export function embedText(text: string, dim = EMBEDDING_DIM): Float32Array {
  const cacheKey = text.length <= 2000 ? `${dim}:${text}` : '';
  const cached = cacheKey ? embedCache.get(cacheKey) : undefined;
  if (cached) return cached;
  const vec = new Float32Array(dim);
  const add = (feature: string, weight: number) => {
    const h = fnv1a(feature, 0x811c9dc5);
    vec[h % dim] += (fnv1a(feature, 0x9e3779b1) & 1 ? -1 : 1) * weight;
  };
  const stems = tokenize(text).map(stemWord);
  const counts = new Map<string, number>();
  for (const t of stems) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const [t, c] of counts) {
    const w = 1 + Math.log(c);
    add(`w:${t}`, w);
    const concept = CONCEPT.get(t);
    if (concept) add(`c:${concept}`, 1.5 * w);
    const padded = `#${t}#`;
    for (let i = 0; i + 3 <= padded.length; i++) add(`g:${padded.slice(i, i + 3)}`, 0.3 * w);
  }
  for (let i = 0; i + 1 < stems.length; i++) add(`b:${stems[i]} ${stems[i + 1]}`, 0.6);
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  if (cacheKey) {
    if (embedCache.size >= 256) embedCache.delete(embedCache.keys().next().value as string);
    embedCache.set(cacheKey, vec);
  }
  return vec;
}
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot;
}

export function searchCorpus(docs: RagDoc[], query: string, limit = 8, opts: SearchOptions = {}): RagHit[] {
  const q = tokenize(query);
  if (!q.length || !docs.length) return [];
  const mode = opts.mode ?? 'hybrid';
  const threshold = opts.threshold ?? 0.22;
  const df = new Map<string, number>();
  const docTokens = docs.map((d) => tokenize(d.text));
  for (const toks of docTokens) for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + docs.length / (1 + (df.get(t) ?? 0)));
  const qVec = new Map<string, number>();
  for (const t of q) qVec.set(t, (qVec.get(t) ?? 0) + idf(t));
  const qNorm = Math.sqrt([...qVec.values()].reduce((a, v) => a + v * v, 0)) || 1;
  const qEmbed = mode === 'tfidf' ? null : embedText(query);
  const hits: RagHit[] = [];
  docs.forEach((d, i) => {
    const tf = new Map<string, number>();
    for (const t of docTokens[i]) tf.set(t, (tf.get(t) ?? 0) + 1);
    let dot = 0, norm = 0;
    for (const [t, c] of tf) { const w = (1 + Math.log(c)) * idf(t); norm += w * w; if (qVec.has(t)) dot += w * qVec.get(t)!; }
    const tfidfScore = dot / (qNorm * (Math.sqrt(norm) || 1));
    const embeddingScore = qEmbed ? cosineSimilarity(qEmbed, embedText(`${d.title} ${d.text}`)) : 0;
    const score = mode === 'tfidf' ? tfidfScore
      : mode === 'embedding' ? embeddingScore
      : 0.6 * tfidfScore + 0.4 * Math.max(0, embeddingScore);
    const qualifies = mode === 'tfidf' ? tfidfScore > 0
      : mode === 'embedding' ? embeddingScore >= threshold
      : tfidfScore > 0 || embeddingScore >= threshold;
    if (!qualifies || score <= 0) return;
    const lower = d.text.toLowerCase();
    const terms = [...q, ...q.map((t) => CONCEPT.get(stemWord(t)) ?? '')].filter(Boolean);
    const positions = terms.map((t) => lower.indexOf(t)).filter((p) => p >= 0);
    const at = positions.length ? Math.min(...positions) : 0;
    hits.push({
      ...d, score, tfidfScore, embeddingScore,
      snippet: d.text.slice(Math.max(0, at - 80), at + 220).replace(/\s+/g, ' ').trim(),
    });
  });
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

// --- i18n: UI strings for Settings/Library/Message surfaces (20 locales).
// Every locale must define every key — enforced at compile time by
// Record<Locale, Record<StringKey, string>>. Unknown/regional locales
// normalize to the closest supported one, then fall back to English.
export const LOCALES = [
  ['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'],
  ['pt-BR', 'Português (BR)'], ['it', 'Italiano'], ['nl', 'Nederlands'], ['pl', 'Polski'],
  ['tr', 'Türkçe'], ['uk', 'Українська'], ['ru', 'Русский'], ['ar', 'العربية'],
  ['he', 'עברית'], ['hi', 'हिन्दी'], ['id', 'Bahasa Indonesia'], ['vi', 'Tiếng Việt'],
  ['ja', '日本語'], ['ko', '한국어'], ['zh', '中文'], ['zh-TW', '繁體中文'],
] as const;
export type Locale = typeof LOCALES[number][0];

const EN = {
  newChat: 'New chat', settings: 'Settings', searchChats: 'Search chats', message: 'Message',
  tools: 'Tools', send: 'Send', delete: 'Delete', cancel: 'Cancel', copy: 'Copy', edit: 'Edit',
  share: 'Share message', regenerate: 'Regenerate', thinking: 'Thinking', stopped: 'Stopped',
  sources: 'Sources', activePrompt: 'Active system prompt', customPrompt: 'Custom text (Generation above)',
  yours: 'yours', newPromptName: 'New prompt name', promptBody: 'Prompt body…', addPrompt: 'Add prompt',
  promptSaved: 'Prompt saved', skillsIntro: 'Markdown skills the model can list and load on demand. Import a SKILL.md or paste one in Data export.',
  importSkill: 'Import SKILL.md', skillInstalled: 'Skill "{name}" installed',
  searchPastChats: 'Search past chats (on-device history search tool)', imageGen: 'Image generation tool',
  imageProvider: 'Image provider (OpenAI-compatible)', defaultProvider: 'Default provider',
  imageModel: 'Image model', language: 'Language',
  corsProxy: 'Route provider calls through this site’s CORS proxy',
  corsProxyHelp: 'Opt-in. Only for providers that block direct browser calls; your key is relayed per request and never stored. See CORS-PROXY.md.',
  previousBranch: 'Previous branch', nextBranch: 'Next branch', deleteMessage: 'Delete message',
  deleteConfirm: 'Delete this message and everything after it in this branch?',
  copied: 'Copied', copyFailed: 'Copy failed', forked: 'Forked into a new chat',
  fork: 'Fork from here', calling: 'Calling {name}…', called: 'Called {name}', remove: 'Remove {name}',
} as const;
export type StringKey = keyof typeof EN;
export const I18N_KEYS = Object.keys(EN) as StringKey[];

const STRINGS: Record<Locale, Record<StringKey, string>> = {
  en: EN,
  es: { newChat: 'Nuevo chat', settings: 'Ajustes', searchChats: 'Buscar chats', message: 'Mensaje', tools: 'Herramientas', send: 'Enviar', delete: 'Eliminar', cancel: 'Cancelar', copy: 'Copiar', edit: 'Editar', share: 'Compartir mensaje', regenerate: 'Regenerar', thinking: 'Pensando', stopped: 'Detenido', sources: 'Fuentes', activePrompt: 'Prompt del sistema activo', customPrompt: 'Texto personalizado (Generación arriba)', yours: 'tuyo', newPromptName: 'Nombre del nuevo prompt', promptBody: 'Cuerpo del prompt…', addPrompt: 'Añadir prompt', promptSaved: 'Prompt guardado', skillsIntro: 'Skills en Markdown que el modelo puede listar y cargar bajo demanda. Importa un SKILL.md o pégalo en la exportación de datos.', importSkill: 'Importar SKILL.md', skillInstalled: 'Skill "{name}" instalada', searchPastChats: 'Buscar en chats anteriores (búsqueda en el dispositivo)', imageGen: 'Herramienta de generación de imágenes', imageProvider: 'Proveedor de imágenes (compatible con OpenAI)', defaultProvider: 'Proveedor predeterminado', imageModel: 'Modelo de imagen', language: 'Idioma', corsProxy: 'Enviar las llamadas al proveedor por el proxy CORS de este sitio', corsProxyHelp: 'Opcional. Solo para proveedores que bloquean llamadas directas del navegador; tu clave se reenvía por solicitud y nunca se guarda. Ver CORS-PROXY.md.', previousBranch: 'Rama anterior', nextBranch: 'Rama siguiente', deleteMessage: 'Eliminar mensaje', deleteConfirm: '¿Eliminar este mensaje y todo lo que sigue en esta rama?', copied: 'Copiado', copyFailed: 'Error al copiar', forked: 'Bifurcado en un chat nuevo', fork: 'Bifurcar desde aquí', calling: 'Llamando a {name}…', called: 'Llamó a {name}', remove: 'Quitar {name}' },
  fr: { newChat: 'Nouvelle discussion', settings: 'Réglages', searchChats: 'Rechercher', message: 'Message', tools: 'Outils', send: 'Envoyer', delete: 'Supprimer', cancel: 'Annuler', copy: 'Copier', edit: 'Modifier', share: 'Partager le message', regenerate: 'Régénérer', thinking: 'Réflexion', stopped: 'Arrêté', sources: 'Sources', activePrompt: 'Prompt système actif', customPrompt: 'Texte personnalisé (Génération ci-dessus)', yours: 'à vous', newPromptName: 'Nom du nouveau prompt', promptBody: 'Corps du prompt…', addPrompt: 'Ajouter le prompt', promptSaved: 'Prompt enregistré', skillsIntro: 'Skills Markdown que le modèle peut lister et charger à la demande. Importez un SKILL.md ou collez-en un dans l’export de données.', importSkill: 'Importer SKILL.md', skillInstalled: 'Skill « {name} » installée', searchPastChats: 'Rechercher dans les discussions passées (sur l’appareil)', imageGen: 'Outil de génération d’images', imageProvider: 'Fournisseur d’images (compatible OpenAI)', defaultProvider: 'Fournisseur par défaut', imageModel: 'Modèle d’image', language: 'Langue', corsProxy: 'Faire passer les appels fournisseur par le proxy CORS de ce site', corsProxyHelp: 'Optionnel. Uniquement pour les fournisseurs qui bloquent les appels directs du navigateur ; votre clé est relayée par requête et jamais stockée. Voir CORS-PROXY.md.', previousBranch: 'Branche précédente', nextBranch: 'Branche suivante', deleteMessage: 'Supprimer le message', deleteConfirm: 'Supprimer ce message et tout ce qui suit dans cette branche ?', copied: 'Copié', copyFailed: 'Échec de la copie', forked: 'Bifurqué dans une nouvelle discussion', fork: 'Bifurquer d’ici', calling: 'Appel de {name}…', called: 'A appelé {name}', remove: 'Retirer {name}' },
  de: { newChat: 'Neuer Chat', settings: 'Einstellungen', searchChats: 'Chats suchen', message: 'Nachricht', tools: 'Werkzeuge', send: 'Senden', delete: 'Löschen', cancel: 'Abbrechen', copy: 'Kopieren', edit: 'Bearbeiten', share: 'Nachricht teilen', regenerate: 'Neu generieren', thinking: 'Denkt nach', stopped: 'Gestoppt', sources: 'Quellen', activePrompt: 'Aktiver System-Prompt', customPrompt: 'Eigener Text (Generierung oben)', yours: 'deiner', newPromptName: 'Name des neuen Prompts', promptBody: 'Prompt-Text…', addPrompt: 'Prompt hinzufügen', promptSaved: 'Prompt gespeichert', skillsIntro: 'Markdown-Skills, die das Modell auflisten und bei Bedarf laden kann. Importiere eine SKILL.md oder füge sie im Datenexport ein.', importSkill: 'SKILL.md importieren', skillInstalled: 'Skill „{name}“ installiert', searchPastChats: 'Frühere Chats durchsuchen (Suche auf dem Gerät)', imageGen: 'Bildgenerierungs-Tool', imageProvider: 'Bildanbieter (OpenAI-kompatibel)', defaultProvider: 'Standardanbieter', imageModel: 'Bildmodell', language: 'Sprache', corsProxy: 'Anbieter-Aufrufe über den CORS-Proxy dieser Seite leiten', corsProxyHelp: 'Optional. Nur für Anbieter, die direkte Browser-Aufrufe blockieren; dein Schlüssel wird pro Anfrage weitergeleitet und nie gespeichert. Siehe CORS-PROXY.md.', previousBranch: 'Vorheriger Zweig', nextBranch: 'Nächster Zweig', deleteMessage: 'Nachricht löschen', deleteConfirm: 'Diese Nachricht und alles danach in diesem Zweig löschen?', copied: 'Kopiert', copyFailed: 'Kopieren fehlgeschlagen', forked: 'In neuen Chat abgezweigt', fork: 'Von hier abzweigen', calling: '{name} wird aufgerufen…', called: '{name} aufgerufen', remove: '{name} entfernen' },
  'pt-BR': { newChat: 'Novo chat', settings: 'Configurações', searchChats: 'Buscar chats', message: 'Mensagem', tools: 'Ferramentas', send: 'Enviar', delete: 'Excluir', cancel: 'Cancelar', copy: 'Copiar', edit: 'Editar', share: 'Compartilhar mensagem', regenerate: 'Regenerar', thinking: 'Pensando', stopped: 'Interrompido', sources: 'Fontes', activePrompt: 'Prompt de sistema ativo', customPrompt: 'Texto personalizado (Geração acima)', yours: 'seu', newPromptName: 'Nome do novo prompt', promptBody: 'Corpo do prompt…', addPrompt: 'Adicionar prompt', promptSaved: 'Prompt salvo', skillsIntro: 'Skills em Markdown que o modelo pode listar e carregar sob demanda. Importe um SKILL.md ou cole um na exportação de dados.', importSkill: 'Importar SKILL.md', skillInstalled: 'Skill "{name}" instalada', searchPastChats: 'Buscar em chats anteriores (busca no dispositivo)', imageGen: 'Ferramenta de geração de imagens', imageProvider: 'Provedor de imagens (compatível com OpenAI)', defaultProvider: 'Provedor padrão', imageModel: 'Modelo de imagem', language: 'Idioma', corsProxy: 'Enviar chamadas ao provedor pelo proxy CORS deste site', corsProxyHelp: 'Opcional. Só para provedores que bloqueiam chamadas diretas do navegador; sua chave é repassada por solicitação e nunca armazenada. Veja CORS-PROXY.md.', previousBranch: 'Ramificação anterior', nextBranch: 'Próxima ramificação', deleteMessage: 'Excluir mensagem', deleteConfirm: 'Excluir esta mensagem e tudo depois dela nesta ramificação?', copied: 'Copiado', copyFailed: 'Falha ao copiar', forked: 'Bifurcado em um novo chat', fork: 'Bifurcar daqui', calling: 'Chamando {name}…', called: 'Chamou {name}', remove: 'Remover {name}' },
  it: { newChat: 'Nuova chat', settings: 'Impostazioni', searchChats: 'Cerca chat', message: 'Messaggio', tools: 'Strumenti', send: 'Invia', delete: 'Elimina', cancel: 'Annulla', copy: 'Copia', edit: 'Modifica', share: 'Condividi messaggio', regenerate: 'Rigenera', thinking: 'Sto pensando', stopped: 'Interrotto', sources: 'Fonti', activePrompt: 'Prompt di sistema attivo', customPrompt: 'Testo personalizzato (Generazione sopra)', yours: 'tuo', newPromptName: 'Nome del nuovo prompt', promptBody: 'Corpo del prompt…', addPrompt: 'Aggiungi prompt', promptSaved: 'Prompt salvato', skillsIntro: 'Skill Markdown che il modello può elencare e caricare su richiesta. Importa un SKILL.md o incollalo nell’esportazione dati.', importSkill: 'Importa SKILL.md', skillInstalled: 'Skill "{name}" installata', searchPastChats: 'Cerca nelle chat passate (ricerca sul dispositivo)', imageGen: 'Strumento di generazione immagini', imageProvider: 'Provider immagini (compatibile OpenAI)', defaultProvider: 'Provider predefinito', imageModel: 'Modello immagine', language: 'Lingua', corsProxy: 'Instrada le chiamate al provider tramite il proxy CORS di questo sito', corsProxyHelp: 'Facoltativo. Solo per provider che bloccano le chiamate dirette dal browser; la chiave viene inoltrata per richiesta e mai salvata. Vedi CORS-PROXY.md.', previousBranch: 'Ramo precedente', nextBranch: 'Ramo successivo', deleteMessage: 'Elimina messaggio', deleteConfirm: 'Eliminare questo messaggio e tutto ciò che segue in questo ramo?', copied: 'Copiato', copyFailed: 'Copia non riuscita', forked: 'Biforcato in una nuova chat', fork: 'Biforca da qui', calling: 'Chiamata a {name}…', called: 'Chiamato {name}', remove: 'Rimuovi {name}' },
  nl: { newChat: 'Nieuwe chat', settings: 'Instellingen', searchChats: 'Chats zoeken', message: 'Bericht', tools: 'Tools', send: 'Verzenden', delete: 'Verwijderen', cancel: 'Annuleren', copy: 'Kopiëren', edit: 'Bewerken', share: 'Bericht delen', regenerate: 'Opnieuw genereren', thinking: 'Denkt na', stopped: 'Gestopt', sources: 'Bronnen', activePrompt: 'Actieve systeemprompt', customPrompt: 'Eigen tekst (Generatie hierboven)', yours: 'van jou', newPromptName: 'Naam van nieuwe prompt', promptBody: 'Prompttekst…', addPrompt: 'Prompt toevoegen', promptSaved: 'Prompt opgeslagen', skillsIntro: 'Markdown-skills die het model kan tonen en op aanvraag laden. Importeer een SKILL.md of plak er een in de data-export.', importSkill: 'SKILL.md importeren', skillInstalled: 'Skill "{name}" geïnstalleerd', searchPastChats: 'Eerdere chats doorzoeken (zoeken op apparaat)', imageGen: 'Tool voor beeldgeneratie', imageProvider: 'Beeldprovider (OpenAI-compatibel)', defaultProvider: 'Standaardprovider', imageModel: 'Beeldmodel', language: 'Taal', corsProxy: 'Provider-oproepen via de CORS-proxy van deze site leiden', corsProxyHelp: 'Optioneel. Alleen voor providers die directe browseroproepen blokkeren; je sleutel wordt per verzoek doorgestuurd en nooit opgeslagen. Zie CORS-PROXY.md.', previousBranch: 'Vorige vertakking', nextBranch: 'Volgende vertakking', deleteMessage: 'Bericht verwijderen', deleteConfirm: 'Dit bericht en alles daarna in deze vertakking verwijderen?', copied: 'Gekopieerd', copyFailed: 'Kopiëren mislukt', forked: 'Afgesplitst naar een nieuwe chat', fork: 'Vanaf hier afsplitsen', calling: '{name} wordt aangeroepen…', called: '{name} aangeroepen', remove: '{name} verwijderen' },
  pl: { newChat: 'Nowy czat', settings: 'Ustawienia', searchChats: 'Szukaj czatów', message: 'Wiadomość', tools: 'Narzędzia', send: 'Wyślij', delete: 'Usuń', cancel: 'Anuluj', copy: 'Kopiuj', edit: 'Edytuj', share: 'Udostępnij wiadomość', regenerate: 'Generuj ponownie', thinking: 'Myślenie', stopped: 'Zatrzymano', sources: 'Źródła', activePrompt: 'Aktywny prompt systemowy', customPrompt: 'Własny tekst (Generowanie powyżej)', yours: 'twój', newPromptName: 'Nazwa nowego promptu', promptBody: 'Treść promptu…', addPrompt: 'Dodaj prompt', promptSaved: 'Prompt zapisany', skillsIntro: 'Skille Markdown, które model może listować i ładować na żądanie. Zaimportuj SKILL.md lub wklej go w eksporcie danych.', importSkill: 'Importuj SKILL.md', skillInstalled: 'Skill „{name}” zainstalowany', searchPastChats: 'Szukaj w poprzednich czatach (na urządzeniu)', imageGen: 'Narzędzie generowania obrazów', imageProvider: 'Dostawca obrazów (zgodny z OpenAI)', defaultProvider: 'Domyślny dostawca', imageModel: 'Model obrazu', language: 'Język', corsProxy: 'Kieruj wywołania dostawcy przez proxy CORS tej witryny', corsProxyHelp: 'Opcjonalne. Tylko dla dostawców blokujących bezpośrednie wywołania z przeglądarki; klucz jest przekazywany per żądanie i nigdy nie zapisywany. Zobacz CORS-PROXY.md.', previousBranch: 'Poprzednia gałąź', nextBranch: 'Następna gałąź', deleteMessage: 'Usuń wiadomość', deleteConfirm: 'Usunąć tę wiadomość i wszystko po niej w tej gałęzi?', copied: 'Skopiowano', copyFailed: 'Kopiowanie nie powiodło się', forked: 'Rozgałęziono do nowego czatu', fork: 'Rozgałęź stąd', calling: 'Wywoływanie {name}…', called: 'Wywołano {name}', remove: 'Usuń {name}' },
  tr: { newChat: 'Yeni sohbet', settings: 'Ayarlar', searchChats: 'Sohbetlerde ara', message: 'Mesaj', tools: 'Araçlar', send: 'Gönder', delete: 'Sil', cancel: 'İptal', copy: 'Kopyala', edit: 'Düzenle', share: 'Mesajı paylaş', regenerate: 'Yeniden üret', thinking: 'Düşünüyor', stopped: 'Durduruldu', sources: 'Kaynaklar', activePrompt: 'Etkin sistem istemi', customPrompt: 'Özel metin (yukarıdaki Üretim)', yours: 'senin', newPromptName: 'Yeni istem adı', promptBody: 'İstem gövdesi…', addPrompt: 'İstem ekle', promptSaved: 'İstem kaydedildi', skillsIntro: 'Modelin listeleyip isteğe bağlı yükleyebildiği Markdown becerileri. Bir SKILL.md içe aktar veya veri dışa aktarımına yapıştır.', importSkill: 'SKILL.md içe aktar', skillInstalled: '"{name}" becerisi yüklendi', searchPastChats: 'Geçmiş sohbetlerde ara (cihaz içi arama)', imageGen: 'Görüntü üretme aracı', imageProvider: 'Görüntü sağlayıcı (OpenAI uyumlu)', defaultProvider: 'Varsayılan sağlayıcı', imageModel: 'Görüntü modeli', language: 'Dil', corsProxy: 'Sağlayıcı çağrılarını bu sitenin CORS vekili üzerinden yönlendir', corsProxyHelp: 'İsteğe bağlı. Yalnızca doğrudan tarayıcı çağrılarını engelleyen sağlayıcılar için; anahtarın istek başına iletilir ve asla saklanmaz. Bkz. CORS-PROXY.md.', previousBranch: 'Önceki dal', nextBranch: 'Sonraki dal', deleteMessage: 'Mesajı sil', deleteConfirm: 'Bu mesaj ve bu dalda sonrasındaki her şey silinsin mi?', copied: 'Kopyalandı', copyFailed: 'Kopyalama başarısız', forked: 'Yeni sohbete çatallandı', fork: 'Buradan çatalla', calling: '{name} çağrılıyor…', called: '{name} çağrıldı', remove: '{name} kaldır' },
  uk: { newChat: 'Новий чат', settings: 'Налаштування', searchChats: 'Пошук чатів', message: 'Повідомлення', tools: 'Інструменти', send: 'Надіслати', delete: 'Видалити', cancel: 'Скасувати', copy: 'Копіювати', edit: 'Редагувати', share: 'Поділитися повідомленням', regenerate: 'Згенерувати знову', thinking: 'Думає', stopped: 'Зупинено', sources: 'Джерела', activePrompt: 'Активний системний промпт', customPrompt: 'Власний текст (Генерація вище)', yours: 'ваш', newPromptName: 'Назва нового промпта', promptBody: 'Текст промпта…', addPrompt: 'Додати промпт', promptSaved: 'Промпт збережено', skillsIntro: 'Markdown-скіли, які модель може перелічувати й завантажувати за потреби. Імпортуйте SKILL.md або вставте його в експорт даних.', importSkill: 'Імпортувати SKILL.md', skillInstalled: 'Скіл «{name}» встановлено', searchPastChats: 'Шукати в минулих чатах (пошук на пристрої)', imageGen: 'Інструмент генерації зображень', imageProvider: 'Провайдер зображень (сумісний з OpenAI)', defaultProvider: 'Провайдер за замовчуванням', imageModel: 'Модель зображення', language: 'Мова', corsProxy: 'Спрямовувати виклики провайдера через CORS-проксі цього сайту', corsProxyHelp: 'Необов’язково. Лише для провайдерів, що блокують прямі виклики з браузера; ключ передається на кожен запит і ніколи не зберігається. Див. CORS-PROXY.md.', previousBranch: 'Попередня гілка', nextBranch: 'Наступна гілка', deleteMessage: 'Видалити повідомлення', deleteConfirm: 'Видалити це повідомлення і все після нього в цій гілці?', copied: 'Скопійовано', copyFailed: 'Не вдалося скопіювати', forked: 'Розгалужено в новий чат', fork: 'Розгалузити звідси', calling: 'Виклик {name}…', called: 'Викликано {name}', remove: 'Вилучити {name}' },
  ru: { newChat: 'Новый чат', settings: 'Настройки', searchChats: 'Поиск чатов', message: 'Сообщение', tools: 'Инструменты', send: 'Отправить', delete: 'Удалить', cancel: 'Отмена', copy: 'Копировать', edit: 'Изменить', share: 'Поделиться сообщением', regenerate: 'Сгенерировать заново', thinking: 'Думает', stopped: 'Остановлено', sources: 'Источники', activePrompt: 'Активный системный промпт', customPrompt: 'Свой текст (Генерация выше)', yours: 'ваш', newPromptName: 'Название нового промпта', promptBody: 'Текст промпта…', addPrompt: 'Добавить промпт', promptSaved: 'Промпт сохранён', skillsIntro: 'Markdown-скиллы, которые модель может перечислять и загружать по запросу. Импортируйте SKILL.md или вставьте его в экспорт данных.', importSkill: 'Импортировать SKILL.md', skillInstalled: 'Скилл «{name}» установлен', searchPastChats: 'Искать в прошлых чатах (поиск на устройстве)', imageGen: 'Инструмент генерации изображений', imageProvider: 'Провайдер изображений (совместимый с OpenAI)', defaultProvider: 'Провайдер по умолчанию', imageModel: 'Модель изображения', language: 'Язык', corsProxy: 'Направлять вызовы провайдера через CORS-прокси этого сайта', corsProxyHelp: 'Необязательно. Только для провайдеров, блокирующих прямые вызовы из браузера; ключ передаётся на каждый запрос и никогда не сохраняется. См. CORS-PROXY.md.', previousBranch: 'Предыдущая ветка', nextBranch: 'Следующая ветка', deleteMessage: 'Удалить сообщение', deleteConfirm: 'Удалить это сообщение и всё после него в этой ветке?', copied: 'Скопировано', copyFailed: 'Не удалось скопировать', forked: 'Ответвлено в новый чат', fork: 'Ответвить отсюда', calling: 'Вызов {name}…', called: 'Вызван {name}', remove: 'Убрать {name}' },
  ar: { newChat: 'محادثة جديدة', settings: 'الإعدادات', searchChats: 'بحث في المحادثات', message: 'رسالة', tools: 'الأدوات', send: 'إرسال', delete: 'حذف', cancel: 'إلغاء', copy: 'نسخ', edit: 'تحرير', share: 'مشاركة الرسالة', regenerate: 'إعادة توليد', thinking: 'يفكر', stopped: 'توقف', sources: 'المصادر', activePrompt: 'موجه النظام النشط', customPrompt: 'نص مخصص (التوليد أعلاه)', yours: 'خاصتك', newPromptName: 'اسم الموجه الجديد', promptBody: 'نص الموجه…', addPrompt: 'إضافة موجه', promptSaved: 'تم حفظ الموجه', skillsIntro: 'مهارات Markdown يمكن للنموذج سردها وتحميلها عند الطلب. استورد SKILL.md أو الصقه في تصدير البيانات.', importSkill: 'استيراد SKILL.md', skillInstalled: 'تم تثبيت المهارة "{name}"', searchPastChats: 'البحث في المحادثات السابقة (بحث على الجهاز)', imageGen: 'أداة توليد الصور', imageProvider: 'مزود الصور (متوافق مع OpenAI)', defaultProvider: 'المزود الافتراضي', imageModel: 'نموذج الصورة', language: 'اللغة', corsProxy: 'توجيه مكالمات المزود عبر وكيل CORS لهذا الموقع', corsProxyHelp: 'اختياري. فقط للمزودين الذين يحظرون مكالمات المتصفح المباشرة؛ يُمرَّر مفتاحك مع كل طلب ولا يُحفظ أبدًا. انظر CORS-PROXY.md.', previousBranch: 'الفرع السابق', nextBranch: 'الفرع التالي', deleteMessage: 'حذف الرسالة', deleteConfirm: 'حذف هذه الرسالة وكل ما بعدها في هذا الفرع؟', copied: 'تم النسخ', copyFailed: 'فشل النسخ', forked: 'تم التفرع إلى محادثة جديدة', fork: 'تفرع من هنا', calling: 'استدعاء {name}…', called: 'تم استدعاء {name}', remove: 'إزالة {name}' },
  he: { newChat: 'צ׳אט חדש', settings: 'הגדרות', searchChats: 'חיפוש צ׳אטים', message: 'הודעה', tools: 'כלים', send: 'שלח', delete: 'מחק', cancel: 'בטל', copy: 'העתק', edit: 'ערוך', share: 'שתף הודעה', regenerate: 'צור מחדש', thinking: 'חושב', stopped: 'נעצר', sources: 'מקורות', activePrompt: 'הנחיית מערכת פעילה', customPrompt: 'טקסט מותאם (יצירה למעלה)', yours: 'שלך', newPromptName: 'שם הנחיה חדשה', promptBody: 'גוף ההנחיה…', addPrompt: 'הוסף הנחיה', promptSaved: 'ההנחיה נשמרה', skillsIntro: 'מיומנויות Markdown שהמודל יכול לרשום ולטעון לפי דרישה. ייבא SKILL.md או הדבק אותו בייצוא הנתונים.', importSkill: 'ייבוא SKILL.md', skillInstalled: 'המיומנות "{name}" הותקנה', searchPastChats: 'חיפוש בצ׳אטים קודמים (חיפוש במכשיר)', imageGen: 'כלי יצירת תמונות', imageProvider: 'ספק תמונות (תואם OpenAI)', defaultProvider: 'ספק ברירת מחדל', imageModel: 'מודל תמונה', language: 'שפה', corsProxy: 'נתב קריאות ספק דרך פרוקסי CORS של אתר זה', corsProxyHelp: 'אופציונלי. רק לספקים החוסמים קריאות דפדפן ישירות; המפתח מועבר בכל בקשה ולעולם לא נשמר. ראה CORS-PROXY.md.', previousBranch: 'ענף קודם', nextBranch: 'ענף הבא', deleteMessage: 'מחק הודעה', deleteConfirm: 'למחוק הודעה זו וכל מה שאחריה בענף זה?', copied: 'הועתק', copyFailed: 'ההעתקה נכשלה', forked: 'התפצל לצ׳אט חדש', fork: 'התפצל מכאן', calling: 'קורא ל־{name}…', called: 'נקרא {name}', remove: 'הסר {name}' },
  hi: { newChat: 'नई चैट', settings: 'सेटिंग्स', searchChats: 'चैट खोजें', message: 'संदेश', tools: 'टूल्स', send: 'भेजें', delete: 'हटाएँ', cancel: 'रद्द करें', copy: 'कॉपी करें', edit: 'संपादित करें', share: 'संदेश साझा करें', regenerate: 'फिर से बनाएँ', thinking: 'सोच रहा है', stopped: 'रुका हुआ', sources: 'स्रोत', activePrompt: 'सक्रिय सिस्टम प्रॉम्प्ट', customPrompt: 'कस्टम टेक्स्ट (ऊपर जनरेशन)', yours: 'आपका', newPromptName: 'नए प्रॉम्प्ट का नाम', promptBody: 'प्रॉम्प्ट बॉडी…', addPrompt: 'प्रॉम्प्ट जोड़ें', promptSaved: 'प्रॉम्प्ट सहेजा गया', skillsIntro: 'Markdown स्किल्स जिन्हें मॉडल सूचीबद्ध करके आवश्यकता पर लोड कर सकता है। SKILL.md आयात करें या डेटा एक्सपोर्ट में चिपकाएँ।', importSkill: 'SKILL.md आयात करें', skillInstalled: 'स्किल "{name}" स्थापित हुई', searchPastChats: 'पुरानी चैट खोजें (डिवाइस पर खोज)', imageGen: 'छवि निर्माण टूल', imageProvider: 'छवि प्रदाता (OpenAI-संगत)', defaultProvider: 'डिफ़ॉल्ट प्रदाता', imageModel: 'छवि मॉडल', language: 'भाषा', corsProxy: 'प्रदाता कॉल इस साइट के CORS प्रॉक्सी से भेजें', corsProxyHelp: 'वैकल्पिक। केवल उन प्रदाताओं के लिए जो सीधी ब्राउज़र कॉल रोकते हैं; आपकी कुंजी हर अनुरोध के साथ भेजी जाती है और कभी सहेजी नहीं जाती। CORS-PROXY.md देखें।', previousBranch: 'पिछली शाखा', nextBranch: 'अगली शाखा', deleteMessage: 'संदेश हटाएँ', deleteConfirm: 'यह संदेश और इस शाखा में इसके बाद का सब हटाएँ?', copied: 'कॉपी हुआ', copyFailed: 'कॉपी विफल', forked: 'नई चैट में फोर्क हुआ', fork: 'यहाँ से फोर्क करें', calling: '{name} को बुला रहे हैं…', called: '{name} बुलाया गया', remove: '{name} हटाएँ' },
  id: { newChat: 'Chat baru', settings: 'Pengaturan', searchChats: 'Cari chat', message: 'Pesan', tools: 'Alat', send: 'Kirim', delete: 'Hapus', cancel: 'Batal', copy: 'Salin', edit: 'Edit', share: 'Bagikan pesan', regenerate: 'Buat ulang', thinking: 'Berpikir', stopped: 'Berhenti', sources: 'Sumber', activePrompt: 'Prompt sistem aktif', customPrompt: 'Teks kustom (Generasi di atas)', yours: 'milikmu', newPromptName: 'Nama prompt baru', promptBody: 'Isi prompt…', addPrompt: 'Tambah prompt', promptSaved: 'Prompt disimpan', skillsIntro: 'Skill Markdown yang dapat didaftar dan dimuat model sesuai kebutuhan. Impor SKILL.md atau tempel di ekspor data.', importSkill: 'Impor SKILL.md', skillInstalled: 'Skill "{name}" terpasang', searchPastChats: 'Cari chat lama (pencarian di perangkat)', imageGen: 'Alat pembuatan gambar', imageProvider: 'Penyedia gambar (kompatibel OpenAI)', defaultProvider: 'Penyedia default', imageModel: 'Model gambar', language: 'Bahasa', corsProxy: 'Arahkan panggilan penyedia lewat proxy CORS situs ini', corsProxyHelp: 'Opsional. Hanya untuk penyedia yang memblokir panggilan browser langsung; kuncimu diteruskan per permintaan dan tidak pernah disimpan. Lihat CORS-PROXY.md.', previousBranch: 'Cabang sebelumnya', nextBranch: 'Cabang berikutnya', deleteMessage: 'Hapus pesan', deleteConfirm: 'Hapus pesan ini dan semua setelahnya di cabang ini?', copied: 'Tersalin', copyFailed: 'Gagal menyalin', forked: 'Dicabangkan ke chat baru', fork: 'Cabangkan dari sini', calling: 'Memanggil {name}…', called: 'Memanggil {name}', remove: 'Hapus {name}' },
  vi: { newChat: 'Trò chuyện mới', settings: 'Cài đặt', searchChats: 'Tìm trò chuyện', message: 'Tin nhắn', tools: 'Công cụ', send: 'Gửi', delete: 'Xóa', cancel: 'Hủy', copy: 'Sao chép', edit: 'Chỉnh sửa', share: 'Chia sẻ tin nhắn', regenerate: 'Tạo lại', thinking: 'Đang nghĩ', stopped: 'Đã dừng', sources: 'Nguồn', activePrompt: 'Prompt hệ thống đang dùng', customPrompt: 'Văn bản tùy chỉnh (Tạo ở trên)', yours: 'của bạn', newPromptName: 'Tên prompt mới', promptBody: 'Nội dung prompt…', addPrompt: 'Thêm prompt', promptSaved: 'Đã lưu prompt', skillsIntro: 'Skill Markdown mà mô hình có thể liệt kê và tải khi cần. Nhập SKILL.md hoặc dán vào xuất dữ liệu.', importSkill: 'Nhập SKILL.md', skillInstalled: 'Đã cài skill "{name}"', searchPastChats: 'Tìm trong trò chuyện cũ (tìm trên thiết bị)', imageGen: 'Công cụ tạo hình ảnh', imageProvider: 'Nhà cung cấp hình ảnh (tương thích OpenAI)', defaultProvider: 'Nhà cung cấp mặc định', imageModel: 'Mô hình hình ảnh', language: 'Ngôn ngữ', corsProxy: 'Định tuyến cuộc gọi nhà cung cấp qua proxy CORS của trang này', corsProxyHelp: 'Tùy chọn. Chỉ cho nhà cung cấp chặn cuộc gọi trực tiếp từ trình duyệt; khóa của bạn được chuyển tiếp theo từng yêu cầu và không bao giờ lưu. Xem CORS-PROXY.md.', previousBranch: 'Nhánh trước', nextBranch: 'Nhánh tiếp', deleteMessage: 'Xóa tin nhắn', deleteConfirm: 'Xóa tin nhắn này và mọi thứ sau nó trong nhánh này?', copied: 'Đã sao chép', copyFailed: 'Sao chép thất bại', forked: 'Đã rẽ sang trò chuyện mới', fork: 'Rẽ nhánh từ đây', calling: 'Đang gọi {name}…', called: 'Đã gọi {name}', remove: 'Gỡ {name}' },
  ja: { newChat: '新しいチャット', settings: '設定', searchChats: 'チャットを検索', message: 'メッセージ', tools: 'ツール', send: '送信', delete: '削除', cancel: 'キャンセル', copy: 'コピー', edit: '編集', share: 'メッセージを共有', regenerate: '再生成', thinking: '考え中', stopped: '停止', sources: 'ソース', activePrompt: '有効なシステムプロンプト', customPrompt: 'カスタムテキスト（上の生成）', yours: 'あなた', newPromptName: '新しいプロンプト名', promptBody: 'プロンプト本文…', addPrompt: 'プロンプトを追加', promptSaved: 'プロンプトを保存しました', skillsIntro: 'モデルが一覧表示して必要時に読み込めるMarkdownスキル。SKILL.mdをインポートするか、データエクスポートに貼り付けてください。', importSkill: 'SKILL.mdをインポート', skillInstalled: 'スキル「{name}」をインストールしました', searchPastChats: '過去のチャットを検索（デバイス内検索）', imageGen: '画像生成ツール', imageProvider: '画像プロバイダー（OpenAI互換）', defaultProvider: 'デフォルトプロバイダー', imageModel: '画像モデル', language: '言語', corsProxy: 'プロバイダー呼び出しをこのサイトのCORSプロキシ経由にする', corsProxyHelp: '任意。ブラウザからの直接呼び出しをブロックするプロバイダー専用。キーはリクエストごとに中継され、保存されません。CORS-PROXY.mdを参照。', previousBranch: '前の分岐', nextBranch: '次の分岐', deleteMessage: 'メッセージを削除', deleteConfirm: 'このメッセージと、この分岐の以降すべてを削除しますか？', copied: 'コピーしました', copyFailed: 'コピーに失敗しました', forked: '新しいチャットに分岐しました', fork: 'ここから分岐', calling: '{name}を呼び出し中…', called: '{name}を呼び出しました', remove: '{name}を削除' },
  ko: { newChat: '새 채팅', settings: '설정', searchChats: '채팅 검색', message: '메시지', tools: '도구', send: '보내기', delete: '삭제', cancel: '취소', copy: '복사', edit: '편집', share: '메시지 공유', regenerate: '다시 생성', thinking: '생각 중', stopped: '중지됨', sources: '출처', activePrompt: '활성 시스템 프롬프트', customPrompt: '사용자 지정 텍스트(위 생성)', yours: '내 것', newPromptName: '새 프롬프트 이름', promptBody: '프롬프트 본문…', addPrompt: '프롬프트 추가', promptSaved: '프롬프트 저장됨', skillsIntro: '모델이 나열하고 필요할 때 불러올 수 있는 Markdown 스킬입니다. SKILL.md를 가져오거나 데이터 내보내기에 붙여넣으세요.', importSkill: 'SKILL.md 가져오기', skillInstalled: '스킬 "{name}" 설치됨', searchPastChats: '지난 채팅 검색(기기 내 검색)', imageGen: '이미지 생성 도구', imageProvider: '이미지 제공자(OpenAI 호환)', defaultProvider: '기본 제공자', imageModel: '이미지 모델', language: '언어', corsProxy: '제공자 호출을 이 사이트의 CORS 프록시로 라우팅', corsProxyHelp: '선택 사항. 직접 브라우저 호출을 차단하는 제공자 전용이며, 키는 요청마다 전달되고 저장되지 않습니다. CORS-PROXY.md 참조.', previousBranch: '이전 분기', nextBranch: '다음 분기', deleteMessage: '메시지 삭제', deleteConfirm: '이 메시지와 이 분기의 이후 내용을 모두 삭제할까요?', copied: '복사됨', copyFailed: '복사 실패', forked: '새 채팅으로 분기됨', fork: '여기서 분기', calling: '{name} 호출 중…', called: '{name} 호출됨', remove: '{name} 제거' },
  zh: { newChat: '新聊天', settings: '设置', searchChats: '搜索聊天', message: '消息', tools: '工具', send: '发送', delete: '删除', cancel: '取消', copy: '复制', edit: '编辑', share: '分享消息', regenerate: '重新生成', thinking: '思考中', stopped: '已停止', sources: '来源', activePrompt: '当前系统提示词', customPrompt: '自定义文本（上方生成）', yours: '你的', newPromptName: '新提示词名称', promptBody: '提示词内容…', addPrompt: '添加提示词', promptSaved: '提示词已保存', skillsIntro: '模型可列出并按需加载的 Markdown 技能。导入 SKILL.md，或在数据导出中粘贴。', importSkill: '导入 SKILL.md', skillInstalled: '技能“{name}”已安装', searchPastChats: '搜索历史聊天（设备内搜索）', imageGen: '图像生成工具', imageProvider: '图像提供商（OpenAI 兼容）', defaultProvider: '默认提供商', imageModel: '图像模型', language: '语言', corsProxy: '通过本站 CORS 代理转发提供商请求', corsProxyHelp: '可选。仅用于阻止浏览器直连的提供商；密钥随每次请求转发，绝不存储。见 CORS-PROXY.md。', previousBranch: '上一分支', nextBranch: '下一分支', deleteMessage: '删除消息', deleteConfirm: '删除此消息及该分支之后的全部内容？', copied: '已复制', copyFailed: '复制失败', forked: '已分叉到新聊天', fork: '从这里分叉', calling: '正在调用 {name}…', called: '已调用 {name}', remove: '移除 {name}' },
  'zh-TW': { newChat: '新聊天', settings: '設定', searchChats: '搜尋聊天', message: '訊息', tools: '工具', send: '傳送', delete: '刪除', cancel: '取消', copy: '複製', edit: '編輯', share: '分享訊息', regenerate: '重新產生', thinking: '思考中', stopped: '已停止', sources: '來源', activePrompt: '目前系統提示詞', customPrompt: '自訂文字（上方產生）', yours: '你的', newPromptName: '新提示詞名稱', promptBody: '提示詞內容…', addPrompt: '新增提示詞', promptSaved: '提示詞已儲存', skillsIntro: '模型可列出並按需載入的 Markdown 技能。匯入 SKILL.md，或在資料匯出中貼上。', importSkill: '匯入 SKILL.md', skillInstalled: '技能「{name}」已安裝', searchPastChats: '搜尋歷史聊天（裝置內搜尋）', imageGen: '影像產生工具', imageProvider: '影像提供商（OpenAI 相容）', defaultProvider: '預設提供商', imageModel: '影像模型', language: '語言', corsProxy: '透過本站 CORS 代理轉發提供商請求', corsProxyHelp: '可選。僅用於阻止瀏覽器直連的提供商；金鑰隨每次請求轉發，絕不儲存。見 CORS-PROXY.md。', previousBranch: '上一分支', nextBranch: '下一分支', deleteMessage: '刪除訊息', deleteConfirm: '刪除此訊息及該分支之後的全部內容？', copied: '已複製', copyFailed: '複製失敗', forked: '已分叉到新聊天', fork: '從這裡分叉', calling: '正在呼叫 {name}…', called: '已呼叫 {name}', remove: '移除 {name}' },
};

/** Map any BCP-47-ish tag to the closest supported locale. */
export function normalizeLocale(locale: string | undefined | null): Locale {
  if (!locale) return 'en';
  const tag = locale.trim().replace(/_/g, '-');
  const exact = LOCALES.find(([code]) => code.toLowerCase() === tag.toLowerCase());
  if (exact) return exact[0];
  const lower = tag.toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.includes('hant')) return 'zh-TW';
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('pt')) return 'pt-BR';
  const base = lower.split('-')[0];
  const byBase = LOCALES.find(([code]) => code.toLowerCase().split('-')[0] === base);
  return byBase ? byBase[0] : 'en';
}

export function t(locale: string | undefined, key: StringKey | string, vars?: Record<string, string>): string {
  const table = STRINGS[normalizeLocale(locale)] as Record<string, string>;
  let out = table[key] ?? (EN as Record<string, string>)[key] ?? key;
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
  return out;
}
export function isRtl(locale: string | undefined): boolean {
  const l = normalizeLocale(locale);
  return l === 'ar' || l === 'he';
}
export function dirForLocale(locale: string | undefined): 'rtl' | 'ltr' {
  return isRtl(locale) ? 'rtl' : 'ltr';
}

// --- CORS proxy opt-in (see CORS-PROXY.md and api/proxy.ts) ---
// settings.ts is owned by another lane; read the flag defensively so this
// works before/after `corsProxyEnabled?: boolean` lands in the Settings type.
export function isCorsProxyEnabled(settingsLike: unknown): boolean {
  return !!settingsLike && typeof settingsLike === 'object'
    && (settingsLike as { corsProxyEnabled?: unknown }).corsProxyEnabled === true;
}
/**
 * Same-origin base URL that adapters can append `/chat/completions` etc. to:
 * the appended path lands in the `path` query value, which api/proxy.ts
 * validates against its provider allowlist before relaying.
 */
export function corsProxyBase(providerId: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(providerId)) throw new TypeError(`Invalid provider id: ${providerId}`);
  return `/api/proxy?provider=${encodeURIComponent(providerId)}&path=`;
}
export function corsProxyUrl(providerId: string, path: string): string {
  return corsProxyBase(providerId) + '/' + path.replace(/^\/+/, '');
}
