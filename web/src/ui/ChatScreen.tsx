// Main chat screen: top bar, drawer, messages, composer. Licensed under GPL-3.0.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { chatStore, compactCurrentConversation, currentModel, deleteChat, getContextBudget, newChat, openChat, renameChat, send, setConversationModel, setConversationPrompt, setConversationSettings, stop } from '../core/chat';
import { greetingFor } from '../core/greeting';
import { isIos, isStandalone } from '../core/platform';
import { settingsStore, updateSettings, type SearchProvider } from '../core/settings';
import { allPrompts, isRtl, t } from '../core/library';
import { answerAskUser, askUserStore, dismissAskUser } from '../core/tools/host';
import { useStore } from '../core/store';
import { activePath } from '../core/tree';
import { AttachmentChips, MessageView } from './MessageView';
import { MAX_ATTACHMENTS, processFile } from '../core/attachments';
import type { Attachment, Conversation } from '../core/types';
import { toast } from './toast';
import { ModelSheet } from './ModelSheet';
import { Settings } from './Settings';
import {
  AttachmentIcon, CheckIcon, ChevronIcon, CloseIcon, EditIcon, MenuIcon, PinIcon,
  PlusIcon, SearchIcon, SendIcon, SettingsIcon, StopIcon, ToolsIcon, TrashIcon,
} from './icons';

const finePointer = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: fine)').matches ?? false);

const PINS_KEY = 'agora.pins.v1';
const QUEUE_KEY = 'agora.queue.v1';
const THINKING_KEY = 'agora.tools.thinking';
const SEARCH_PROVIDER_KEY = 'agora.tools.searchProvider';

interface QueuedSend {
  id: string;
  convId: string;
  text: string;
  attachments: Attachment[];
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function loadPins(): string[] {
  const v = loadJson<unknown>(PINS_KEY, []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function loadQueue(): QueuedSend[] {
  const v = loadJson<unknown>(QUEUE_KEY, []);
  if (!Array.isArray(v)) return [];
  return v.filter(
    (q): q is QueuedSend =>
      !!q && typeof q === 'object' &&
      typeof (q as QueuedSend).id === 'string' &&
      typeof (q as QueuedSend).convId === 'string' &&
      typeof (q as QueuedSend).text === 'string',
  ).map((q) => ({ ...q, attachments: Array.isArray(q.attachments) ? q.attachments : [] }));
}

let queueSeq = 0;

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${Math.round(n)}`);

export function ChatScreen({ name, onName }: { name: string; onName: (n: string) => void }) {
  const state = useStore(chatStore);
  const settings = useStore(settingsStore);
  const [drawer, setDrawer] = useState(false);
  const [drawerQuery, setDrawerQuery] = useState('');
  const [pins, setPins] = useState<string[]>(loadPins);
  const [queue, setQueue] = useState<QueuedSend[]>(loadQueue);
  const [models, setModels] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [menu, setMenu] = useState<'attach' | 'tools' | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'rename' | 'delete'; conv: Conversation } | null>(null);
  const [renameText, setRenameText] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [askText, setAskText] = useState('');
  const [convSettingsEpoch, setConvSettingsEpoch] = useState(0);
  const pendingAsk = useStore(askUserStore).pending[0];
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<Attachment[]>([]);
  const [processing, setProcessing] = useState(0);
  const [drainTick, setDrainTick] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLElement>(null);
  const stick = useRef(true);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const draining = useRef<string | null>(null);
  const greetHour = useMemo(() => new Date().getHours(), [state.currentId]);

  const conv = state.conversations.find((c) => c.id === state.currentId);
  const path = conv ? activePath(conv, state.messages.values()) : [];
  const busy = !!conv && state.running.has(conv.id);
  const model = currentModel();
  const searchOn = settings.nativeSearch || settings.searchProvider !== 'off';
  const thinking = settings.thinkingEnabled !== false;
  const budget = conv ? getContextBudget() : null;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state.version, state.currentId]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.4) + 'px';
  }, [draft]);

  useEffect(() => {
    try { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); } catch { /* private mode */ }
  }, [pins]);

  useEffect(() => {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    } catch {
      // Attachments can exceed the localStorage quota; keep the text queue.
      try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.map((q) => ({ ...q, attachments: [] })))); } catch { /* give up */ }
    }
  }, [queue]);

  // Drain one queued send at a time for the open conversation once it is idle.
  useEffect(() => {
    if (busy || draining.current || !conv) return;
    const next = queue.find((q) => q.convId === conv.id);
    if (!next) return;
    draining.current = next.id;
    setQueue((q) => q.filter((x) => x.id !== next.id));
    stick.current = true;
    send(next.text, next.attachments).finally(() => {
      draining.current = null;
      setDrainTick((n) => n + 1);
    });
  }, [busy, queue, conv?.id, drainTick]);

  useEffect(() => { setAskText(''); }, [pendingAsk?.id]);

  useEffect(() => {
    if (dialog?.kind === 'rename') {
      renameInput.current?.focus();
      renameInput.current?.select();
    }
  }, [dialog]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pendingAsk) dismissAskUser(pendingAsk.id);
      else if (dialog) setDialog(null);
      else if (menu) setMenu(null);
      else if (drawer) setDrawer(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, menu, drawer, pendingAsk]);

  const hasContent = !!draft.trim() || files.length > 0;
  const canSend = !busy && processing === 0 && hasContent;
  const canQueue = busy && processing === 0 && hasContent && !!conv;

  const submit = () => {
    if (canQueue && conv) {
      setQueue((q) => [...q, { id: `q_${Date.now()}_${queueSeq++}`, convId: conv.id, text: draft, attachments: files }]);
      setDraft('');
      setFiles([]);
      toast('Queued — sends when this reply finishes');
      return;
    }
    if (!canSend) return;
    const text = draft;
    const attached = files;
    setDraft('');
    setFiles([]);
    stick.current = true;
    send(text, attached);
  };

  const addFiles = async (list: FileList | null) => {
    const picked = Array.from(list ?? []).slice(0, Math.max(0, MAX_ATTACHMENTS - files.length));
    if (list && list.length > picked.length) toast(`Up to ${MAX_ATTACHMENTS} attachments per message`);
    setProcessing((n) => n + picked.length);
    for (const f of picked) {
      try {
        const a = await processFile(f);
        setFiles((prev) => [...prev, a]);
      } catch (e) {
        toast((e as Error).message, 4000);
      }
      setProcessing((n) => n - 1);
    }
  };

  const toggleThinking = () => {
    const next = !thinking;
    updateSettings({ thinkingEnabled: next });
    try { localStorage.setItem(THINKING_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  };

  const compactNow = async () => {
    if (!conv || busy || compacting) return;
    setCompacting(true);
    try {
      const r = await compactCurrentConversation();
      if (r.compacted) {
        toast(`Compacted ${r.coveredCount ?? 0} message${r.coveredCount === 1 ? '' : 's'} into a summary`);
        setMenu(null);
      } else if (r.reason === 'too-short') toast('Not enough history to compact yet');
      else if (r.reason === 'running') toast('Wait for the current reply to finish');
      else toast('Open a chat first');
    } catch (e) {
      toast((e as Error).message, 5000);
    } finally {
      setCompacting(false);
    }
  };

  const toggleSearch = () => {
    if (searchOn) {
      // Remember the configured provider so turning search back on restores it.
      if (settings.searchProvider !== 'off') {
        try { localStorage.setItem(SEARCH_PROVIDER_KEY, settings.searchProvider); } catch { /* ignore */ }
      }
      updateSettings({ nativeSearch: false, searchProvider: 'off' });
    } else {
      const remembered = loadJson<string>(SEARCH_PROVIDER_KEY, 'off') as SearchProvider;
      if (remembered && remembered !== 'off') updateSettings({ searchProvider: remembered });
      else updateSettings({ nativeSearch: true });
    }
  };

  const togglePin = (id: string) =>
    setPins((p) => (p.includes(id) ? p.filter((x) => x !== id) : [id, ...p]));

  const startNewChat = () => {
    newChat();
    setDraft('');
    setFiles([]);
    setMenu(null);
    setDrawer(false);
  };

  const query = drawerQuery.trim().toLowerCase();
  const visible = state.conversations.filter((c) => !query || c.title.toLowerCase().includes(query));
  const pinned = visible.filter((c) => pins.includes(c.id));
  const recent = visible.filter((c) => !pins.includes(c.id));

  const convRow = (c: Conversation) => (
    <div class={'conv' + (c.id === state.currentId ? ' active' : '')} key={c.id}>
      <button data-testid="conv-item" onClick={() => { openChat(c.id); setDrawer(false); }}>
        {state.running.has(c.id) && <span class="run-dot" aria-label="Generating" />}
        <span class="conv-title">{c.title}</span>
      </button>
      <button
        class={'icon-btn conv-action' + (pins.includes(c.id) ? ' pinned' : '')}
        aria-label={pins.includes(c.id) ? 'Unpin chat' : 'Pin chat'}
        aria-pressed={pins.includes(c.id)}
        data-testid="conv-pin"
        onClick={() => togglePin(c.id)}
      >
        <PinIcon size={18} />
      </button>
      <button class="icon-btn conv-action" aria-label="Rename" data-testid="conv-rename"
        onClick={() => { setRenameText(c.title); setDialog({ kind: 'rename', conv: c }); }}>
        <EditIcon size={18} />
      </button>
      <button class="icon-btn conv-action" aria-label="Delete" data-testid="conv-delete"
        onClick={() => setDialog({ kind: 'delete', conv: c })}>
        <TrashIcon size={18} />
      </button>
    </div>
  );

  const toolRow = (label: string, sub: string, on: boolean, onToggle: () => void, testid: string) => (
    <button type="button" class="tool-row" role="switch" aria-checked={on} data-testid={testid} onClick={onToggle}>
      <span class="tool-row-text">
        <span>{label}</span>
        <span class="subtle">{sub}</span>
      </span>
      <span class={'switch' + (on ? ' on' : '')}><span class="switch-knob" /></span>
    </button>
  );

  return (
    <div class="shell" dir={isRtl(settings.language) ? 'rtl' : undefined}>
      <header class="topbar">
        <button class="icon-btn" aria-label="Chats" data-testid="open-drawer" onClick={() => setDrawer(true)}>
          <MenuIcon />
        </button>
        <div class="title" data-testid="conv-title">{conv?.title ?? t(settings.language, 'newChat')}</div>
        <button class="icon-btn" aria-label="New chat" data-testid="new-chat" onClick={startNewChat}>
          <EditIcon />
        </button>
      </header>
      <main class="main" ref={scroller} onScroll={(e) => {
        const el = e.currentTarget as HTMLElement;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}>
        {!isStandalone() && isIos() && <div class="banner" data-testid="install-hint">Install: tap <b>Share</b>, then <b>Add to Home Screen</b>.</div>}
        {path.length === 0 ? (
          <div class="greeting" data-testid="greeting">{greetingFor(greetHour, name)}</div>
        ) : (
          <div class="msgs" data-testid="messages">
            {path.map((m) => <MessageView key={m.id} msg={m} all={state.messages} busy={busy} />)}
          </div>
        )}
      </main>
      <footer class="bottom composer-wrap">
        {queue.length > 0 && (
          <div class="queue-row" data-testid="queue">
            {queue.map((q, i) => (
              <span class="queue-chip" data-testid="queue-item" key={q.id}>
                <span class="queue-chip-text">{i + 1}. {q.text.trim() || `${q.attachments.length} attachment${q.attachments.length === 1 ? '' : 's'}`}</span>
                <button type="button" aria-label="Remove queued message" data-testid="queue-remove"
                  onClick={() => setQueue((prev) => prev.filter((x) => x.id !== q.id))}>
                  <CloseIcon size={14} />
                </button>
              </span>
            ))}
          </div>
        )}
        {(files.length > 0 || processing > 0) && (
          <div class="attach-row" data-testid="composer-attachments">
            <AttachmentChips attachments={files} onRemove={(id) => setFiles((prev) => prev.filter((a) => a.id !== id))} />
            {processing > 0 && <span class="subtle">Adding…</span>}
          </div>
        )}
        <form class="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <button type="button" class="attach" aria-label="Add attachment" aria-haspopup="menu" aria-expanded={menu === 'attach'}
            data-testid="attach" onClick={() => setMenu(menu === 'attach' ? null : 'attach')}>
            <PlusIcon />
          </button>
          <input ref={fileInput} type="file" multiple hidden data-testid="attach-input"
            accept="image/*,application/pdf,text/*,.md,.csv,.json,.xml,.yaml,.yml,.toml,.log,.py,.js,.ts,.tsx,.jsx,.java,.kt,.swift,.go,.rs,.c,.cpp,.h,.cs,.php,.rb,.sh,.sql,.html,.css"
            onChange={(e) => { const input = e.target as HTMLInputElement; addFiles(input.files).finally(() => { input.value = ''; }); }} />
          <input ref={imageInput} type="file" multiple hidden data-testid="attach-image-input" accept="image/*"
            onChange={(e) => { const input = e.target as HTMLInputElement; addFiles(input.files).finally(() => { input.value = ''; }); }} />
          <textarea ref={taRef} rows={1} placeholder={busy ? 'Message (queues while generating)' : t(settings.language, 'message')} data-testid="composer" value={draft}
            onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => { if (finePointer && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } }} />
          {busy && (
            <button type="button" class="send stop" aria-label="Stop" data-testid="stop" onClick={() => stop()}>
              <StopIcon size={18} />
            </button>
          )}
          {busy ? (
            <button type="submit" class="send" aria-label="Queue message" data-testid="queue-send" disabled={!canQueue}>
              <SendIcon size={20} />
            </button>
          ) : (
            <button type="submit" class="send" aria-label="Send" data-testid="send" disabled={!canSend}>
              <SendIcon size={20} />
            </button>
          )}
        </form>
        <div class="composer-bar">
          <button type="button" class="bar-btn" aria-haspopup="menu" aria-expanded={menu === 'tools'}
            data-testid="tools" onClick={() => setMenu(menu === 'tools' ? null : 'tools')}>
            <ToolsIcon size={18} />
            <span>{t(settings.language, 'tools')}</span>
            {(thinking || searchOn || settings.memoryEnabled) && <span class="bar-dot" aria-hidden="true" />}
          </button>
          <button type="button" class="model-chip" data-testid="model-chip" onClick={() => { setMenu(null); setModels(true); }}>
            <span class="model-chip-name">{model.model ?? 'Choose a model'}</span>
            <ChevronIcon direction="down" size={16} />
          </button>
        </div>

        {menu && <div class="menu-scrim" onClick={() => setMenu(null)} />}
        {menu === 'attach' && (
          <div class="popover" role="menu" data-testid="attach-menu">
            <button type="button" class="popover-item" role="menuitem" data-testid="attach-photo"
              onClick={() => { setMenu(null); imageInput.current?.click(); }}>
              <AttachmentIcon size={20} />
              <span>Photo or image</span>
            </button>
            <button type="button" class="popover-item" role="menuitem" data-testid="attach-file"
              onClick={() => { setMenu(null); fileInput.current?.click(); }}>
              <PlusIcon size={20} />
              <span>File</span>
            </button>
          </div>
        )}
        {menu === 'tools' && (
          <div class="popover tools-popover" role="menu" data-testid="tools-menu">
            {toolRow('Thinking', conv?.settings?.thinking !== undefined ? `This chat: ${conv.settings.thinking ? 'on' : 'off'} (override below)` : 'Reasoning for supported models', thinking, toggleThinking, 'tool-thinking')}
            {toolRow('Web search', conv?.settings?.nativeSearch !== undefined ? `Provider search this chat: ${conv.settings.nativeSearch ? 'on' : 'off'} (override below)` : searchOn ? 'On — provider or search tool' : 'Off', searchOn, toggleSearch, 'tool-search')}
            {toolRow('Memory', 'Read and write saved memory', settings.memoryEnabled,
              () => updateSettings({ memoryEnabled: !settings.memoryEnabled }), 'tool-memory')}
            {toolRow('History search', 'Search past chats on this device', settings.ragEnabled,
              () => updateSettings({ ragEnabled: !settings.ragEnabled }), 'tool-rag')}
            {toolRow('Image generation', 'Generate images with a tool', settings.imageGenEnabled,
              () => updateSettings({ imageGenEnabled: !settings.imageGenEnabled }), 'tool-imagegen')}
            <label class="field" style={{ margin: '8px 4px' }}>
              <span>System prompt for this chat</span>
              <select class="select" data-testid="conv-prompt" value={conv?.promptId ?? ''}
                onChange={(e) => setConversationPrompt((e.target as HTMLSelectElement).value || undefined)}>
                <option value="">App default</option>
                {allPrompts(settings.prompts).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <div class="context-box" data-testid="conv-settings">
              <div class="context-head">
                <span>This chat</span>
                <span class="subtle">{conv ? 'Overrides app settings' : 'Open a chat first'}</span>
              </div>
              {!conv && <div class="subtle">Send a message first, then set temperature, token limit, system prompt, thinking and provider search for this chat only.</div>}
              {conv && (
                <>
                  <label class="field">
                    <span>Temperature {conv.settings?.temperature === undefined ? `(app: ${settings.temperature ?? 'default'})` : ''}</span>
                    <input class="input" inputMode="decimal" data-testid="conv-temperature"
                      key={`${conv.id}-${convSettingsEpoch}-temperature`}
                      defaultValue={conv.settings?.temperature ?? ''} placeholder="Inherit app setting"
                      onChange={(e) => {
                        const v = (e.target as HTMLInputElement).value.trim();
                        const n = Number(v);
                        setConversationSettings({ temperature: v === '' || !Number.isFinite(n) ? undefined : Math.min(2, Math.max(0, n)) });
                      }} />
                  </label>
                  <label class="field">
                    <span>Max tokens {conv.settings?.maxTokens === undefined ? `(app: ${settings.maxTokens ?? 'default'})` : ''}</span>
                    <input class="input" inputMode="numeric" data-testid="conv-max-tokens"
                      key={`${conv.id}-${convSettingsEpoch}-max-tokens`}
                      defaultValue={conv.settings?.maxTokens ?? ''} placeholder="Inherit app setting"
                      onChange={(e) => {
                        const n = Math.floor(Number((e.target as HTMLInputElement).value));
                        setConversationSettings({ maxTokens: Number.isFinite(n) && n > 0 ? n : undefined });
                      }} />
                  </label>
                  <label class="field">
                    <span>System prompt for this chat</span>
                    <textarea class="textarea" data-testid="conv-system-prompt"
                      key={`${conv.id}-${convSettingsEpoch}-system-prompt`}
                      defaultValue={conv.settings?.systemPrompt ?? ''}
                      placeholder="Empty = inherit the app / template prompt above"
                      onChange={(e) => {
                        const v = (e.target as HTMLTextAreaElement).value;
                        setConversationSettings({ systemPrompt: v === '' ? undefined : v });
                      }} />
                  </label>
                  <div class="subtle" data-testid="conv-system-prompt-state">
                    {conv.settings?.systemPrompt === undefined
                      ? 'Inheriting the app / template prompt.'
                      : conv.settings.systemPrompt === ''
                        ? 'Explicitly no system prompt for this chat.'
                        : 'Custom system prompt for this chat (wins over the template above).'}
                  </div>
                  <div class="btn-row" style={{ margin: '6px 0' }}>
                    {conv.settings?.systemPrompt !== '' && (
                      <button type="button" class="btn" data-testid="conv-system-prompt-none"
                        onClick={() => { setConversationSettings({ systemPrompt: '' }); setConvSettingsEpoch((n) => n + 1); }}>
                        No system prompt
                      </button>
                    )}
                    {conv.settings?.systemPrompt !== undefined && (
                      <button type="button" class="btn" data-testid="conv-system-prompt-inherit"
                        onClick={() => { setConversationSettings({ systemPrompt: undefined }); setConvSettingsEpoch((n) => n + 1); }}>
                        Inherit app prompt
                      </button>
                    )}
                  </div>
                  <label class="field">
                    <span>Thinking for this chat</span>
                    <select class="select" data-testid="conv-thinking"
                      value={conv.settings?.thinking === undefined ? '' : conv.settings.thinking ? 'on' : 'off'}
                      onChange={(e) => {
                        const v = (e.target as HTMLSelectElement).value;
                        setConversationSettings({ thinking: v === '' ? undefined : v === 'on' });
                      }}>
                      <option value="">Inherit app setting ({thinking ? 'on' : 'off'})</option>
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>Provider web search for this chat</span>
                    <select class="select" data-testid="conv-native-search"
                      value={conv.settings?.nativeSearch === undefined ? '' : conv.settings.nativeSearch ? 'on' : 'off'}
                      onChange={(e) => {
                        const v = (e.target as HTMLSelectElement).value;
                        setConversationSettings({ nativeSearch: v === '' ? undefined : v === 'on' });
                      }}>
                      <option value="">Inherit app setting ({settings.nativeSearch ? 'on' : 'off'})</option>
                      <option value="on">On (Google, Anthropic, Open Router)</option>
                      <option value="off">Off</option>
                    </select>
                  </label>
                  <button type="button" class="btn" data-testid="conv-settings-clear"
                    disabled={!conv.settings || Object.keys(conv.settings).length === 0}
                    onClick={() => {
                      setConversationSettings({ temperature: undefined, maxTokens: undefined, systemPrompt: undefined, thinking: undefined, nativeSearch: undefined });
                      setConvSettingsEpoch((n) => n + 1);
                    }}>
                    Clear overrides for this chat
                  </button>
                </>
              )}
            </div>
            <div class="context-box" data-testid="context-budget">
              <div class="context-head">
                <span>Context</span>
                <span class="subtle">
                  {budget
                    ? `${fmtTokens(budget.usedTokens)} / ${fmtTokens(budget.usableTokens)} tokens · ${Math.min(999, Math.round(budget.ratio * 100))}%${budget.source === 'estimate' ? ' (est.)' : ''}`
                    : 'No chat open'}
                </span>
              </div>
              {budget && (
                <div class="context-meter" role="progressbar" aria-label="Context used"
                  aria-valuenow={Math.round(Math.min(1, budget.ratio) * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div class={'context-fill' + (budget.shouldCompact ? ' warn' : '')}
                    style={{ width: `${Math.min(100, Math.max(2, budget.ratio * 100))}%` }} />
                </div>
              )}
              {budget?.shouldCompact && <div class="subtle">Context is nearly full — compacting is recommended.</div>}
              <button type="button" class="btn context-compact" data-testid="compact-now"
                disabled={!conv || busy || compacting} onClick={compactNow}>
                {compacting ? 'Compacting…' : 'Compact conversation'}
              </button>
            </div>
          </div>
        )}
      </footer>

      <div class={'scrim drawer-scrim' + (drawer ? ' open' : '')} aria-hidden="true" onClick={() => setDrawer(false)} />
      <nav class={'drawer drawer-slide' + (drawer ? ' open' : '')} data-testid="drawer" aria-hidden={!drawer}>
        <button class="btn primary drawer-new" onClick={startNewChat}>
          <PlusIcon size={18} />
          <span>{t(settings.language, 'newChat')}</span>
        </button>
        <div class="drawer-search">
          <SearchIcon size={18} />
          <input type="search" placeholder={t(settings.language, 'searchChats')} aria-label={t(settings.language, 'searchChats')} data-testid="drawer-search"
            value={drawerQuery} onInput={(e) => setDrawerQuery((e.target as HTMLInputElement).value)} />
          {drawerQuery && (
            <button class="icon-btn conv-action" aria-label="Clear search" onClick={() => setDrawerQuery('')}>
              <CloseIcon size={16} />
            </button>
          )}
        </div>
        <div class="list">
          {state.conversations.length === 0 && <p class="subtle center">No chats yet</p>}
          {state.conversations.length > 0 && visible.length === 0 && <p class="subtle center">No chats match your search</p>}
          {pinned.length > 0 && (
            <>
              <div class="drawer-section" data-testid="pinned-section">Pinned</div>
              {pinned.map(convRow)}
              {recent.length > 0 && <div class="drawer-section">Recent</div>}
            </>
          )}
          {recent.map(convRow)}
        </div>
        <button class="btn drawer-settings" data-testid="open-settings" onClick={() => { setDrawer(false); setSettingsOpen(true); }}>
          <SettingsIcon size={20} />
          <span>Settings</span>
        </button>
      </nav>

      {dialog && (
        <>
          <div class="scrim dialog-scrim" onClick={() => setDialog(null)} />
          <div class="dialog" role="dialog" aria-modal="true" data-testid={dialog.kind === 'rename' ? 'rename-dialog' : 'delete-dialog'}>
            {dialog.kind === 'rename' ? (
              <form onSubmit={(e) => {
                e.preventDefault();
                if (renameText.trim()) renameChat(dialog.conv.id, renameText);
                setDialog(null);
              }}>
                <h2>Rename chat</h2>
                <input ref={renameInput} class="input" data-testid="rename-input" value={renameText} maxLength={80}
                  onInput={(e) => setRenameText((e.target as HTMLInputElement).value)} />
                <div class="dialog-actions">
                  <button type="button" class="btn" onClick={() => setDialog(null)}>Cancel</button>
                  <button type="submit" class="btn primary" data-testid="rename-save" disabled={!renameText.trim()}>
                    <CheckIcon size={18} />
                    <span>Save</span>
                  </button>
                </div>
              </form>
            ) : (
              <>
                <h2>Delete chat?</h2>
                <p class="subtle">“{dialog.conv.title}” and its messages will be deleted. This cannot be undone.</p>
                <div class="dialog-actions">
                  <button type="button" class="btn" onClick={() => setDialog(null)}>Cancel</button>
                  <button type="button" class="btn danger" data-testid="delete-confirm" onClick={() => {
                    const id = dialog.conv.id;
                    setDialog(null);
                    setPins((p) => p.filter((x) => x !== id));
                    setQueue((q) => q.filter((x) => x.convId !== id));
                    deleteChat(id);
                  }}>
                    <TrashIcon size={18} />
                    <span>Delete</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
      {pendingAsk && (
        <>
          <div class="scrim dialog-scrim" />
          <div class="dialog" role="dialog" aria-modal="true" aria-label="Question from the assistant" data-testid="ask-user-dialog">
            <h2>Question for you</h2>
            <p style={{ whiteSpace: 'pre-wrap' }} data-testid="ask-question">{pendingAsk.question}</p>
            {pendingAsk.options.length > 0 && (
              <div style={{ display: 'grid', gap: '8px', margin: '12px 0' }}>
                {pendingAsk.options.map((o) => (
                  <button type="button" class="btn" key={o.label} data-testid="ask-option"
                    onClick={() => answerAskUser(pendingAsk.id, o.label)}>
                    <span>{o.label}</span>
                    {o.description && <span class="subtle" style={{ display: 'block' }}>{o.description}</span>}
                  </button>
                ))}
              </div>
            )}
            {pendingAsk.allowFreeText && (
              <form onSubmit={(e) => { e.preventDefault(); if (askText.trim()) answerAskUser(pendingAsk.id, askText); }}>
                <input class="input" data-testid="ask-free-text" value={askText} autoFocus={pendingAsk.options.length === 0}
                  placeholder={pendingAsk.options.length ? 'Or type your own answer' : 'Type your answer'}
                  onInput={(e) => setAskText((e.target as HTMLInputElement).value)} />
                <div class="dialog-actions">
                  <button type="button" class="btn" data-testid="ask-dismiss" onClick={() => dismissAskUser(pendingAsk.id)}>Dismiss</button>
                  <button type="submit" class="btn primary" data-testid="ask-submit" disabled={!askText.trim()}>Answer</button>
                </div>
              </form>
            )}
            {!pendingAsk.allowFreeText && (
              <div class="dialog-actions">
                <button type="button" class="btn" data-testid="ask-dismiss" onClick={() => dismissAskUser(pendingAsk.id)}>Dismiss</button>
              </div>
            )}
          </div>
        </>
      )}
      {models && (
        <ModelSheet current={model} onClose={() => setModels(false)} onPick={(pid, m) => { if (conv) setConversationModel(pid, m); }} />
      )}
      {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} name={name} onName={onName} />}
    </div>
  );
}
