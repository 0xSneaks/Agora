// Prompts library, skills, RAG, image generation and language settings. GPL-3.0.
import { useRef, useState } from 'preact/hooks';
import { allPrompts, isCorsProxyEnabled, LOCALES, parseSkillMarkdown, t } from '../core/library';
import { newId } from '../core/providers/http';
import { allProviders, settingsStore, updateSettings, type Settings } from '../core/settings';
import { useStore } from '../core/store';
import { toast } from './toast';

export function PromptsSection() {
  const settings = useStore(settingsStore);
  const lang = settings.language;
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  return (
    <div data-testid="prompts-section">
      <label class="field"><span>{t(lang, 'activePrompt')} (variables: {'{{date}} {{time}} {{model}}'})</span>
        <select class="select" data-testid="active-prompt" value={settings.activePromptId ?? ''}
          onChange={(e) => updateSettings({ activePromptId: (e.target as HTMLSelectElement).value || undefined })}>
          <option value="">{t(lang, 'customPrompt')}</option>
          {allPrompts(settings.prompts).map((p) => <option key={p.id} value={p.id}>{p.name}{p.builtin ? '' : ` · ${t(lang, 'yours')}`}</option>)}
        </select>
      </label>
      {settings.prompts.map((p) => (
        <div class="row" key={p.id}>
          <span class="grow">{p.name}</span>
          <button class="btn" onClick={() => updateSettings((s) => ({ prompts: s.prompts.filter((x) => x.id !== p.id) }))}>{t(lang, 'delete')}</button>
        </div>
      ))}
      <input class="input" placeholder={t(lang, 'newPromptName')} data-testid="prompt-name" value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      <textarea class="textarea" placeholder={t(lang, 'promptBody')} data-testid="prompt-body" value={body} style={{ marginTop: 8 }}
        onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} />
      <div class="btn-row" style={{ marginTop: 8 }}>
        <button class="btn primary" data-testid="prompt-add" disabled={!name.trim() || !body.trim()}
          onClick={() => {
            updateSettings((s) => ({ prompts: [...s.prompts, { id: newId('prompt-'), name: name.trim(), body }] }));
            setName(''); setBody(''); toast(t(lang, 'promptSaved'));
          }}>{t(lang, 'addPrompt')}</button>
      </div>
    </div>
  );
}

export function SkillsSection() {
  const settings = useStore(settingsStore);
  const lang = settings.language;
  const input = useRef<HTMLInputElement>(null);
  return (
    <div data-testid="skills-section">
      <p class="subtle">{t(lang, 'skillsIntro')}</p>
      {settings.skills.map((k) => (
        <label class="check" key={k.id}>
          <input type="checkbox" checked={k.enabled}
            onChange={(e) => updateSettings((s) => ({ skills: s.skills.map((x) => x.id === k.id ? { ...x, enabled: (e.target as HTMLInputElement).checked } : x) }))} />
          <span><b>{k.name}</b>{k.description ? ` — ${k.description}` : ''}</span>
          <button class="btn" onClick={() => updateSettings((s) => ({ skills: s.skills.filter((x) => x.id !== k.id) }))}>{t(lang, 'delete')}</button>
        </label>
      ))}
      <button class="btn" data-testid="skill-import" onClick={() => input.current?.click()}>{t(lang, 'importSkill')}</button>
      <input ref={input} type="file" accept=".md,text/markdown,text/plain" style={{ display: 'none' }} data-testid="skill-file"
        onChange={async (e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          (e.target as HTMLInputElement).value = '';
          if (!f) return;
          const parsed = parseSkillMarkdown(await f.text(), f.name.replace(/\.md$/i, ''));
          await updateSettings((s) => ({ skills: [...s.skills, { ...parsed, id: newId('skill-'), enabled: true }] }));
          toast(t(lang, 'skillInstalled', { name: parsed.name }));
        }} />
    </div>
  );
}

export function LibraryToolsSection() {
  const settings = useStore(settingsStore);
  const lang = settings.language;
  // corsProxyEnabled is not in the Settings type yet (settings.ts is owned
  // by another lane): read defensively, write through a cast. The value
  // persists because updateSettings/loadSettings spread the whole object.
  const corsProxyEnabled = isCorsProxyEnabled(settings);
  return (
    <div data-testid="library-tools">
      <label class="check">
        <input type="checkbox" data-testid="rag-toggle" checked={settings.ragEnabled}
          onChange={(e) => updateSettings({ ragEnabled: (e.target as HTMLInputElement).checked })} />
        <span>{t(lang, 'searchPastChats')}</span>
      </label>
      <label class="check">
        <input type="checkbox" data-testid="imagegen-toggle" checked={settings.imageGenEnabled}
          onChange={(e) => updateSettings({ imageGenEnabled: (e.target as HTMLInputElement).checked })} />
        <span>{t(lang, 'imageGen')}</span>
      </label>
      {settings.imageGenEnabled && (
        <>
          <label class="field"><span>{t(lang, 'imageProvider')}</span>
            <select class="select" data-testid="imagegen-provider" value={settings.imageGenProviderId ?? ''}
              onChange={(e) => updateSettings({ imageGenProviderId: (e.target as HTMLSelectElement).value || undefined })}>
              <option value="">{t(lang, 'defaultProvider')}</option>
              {allProviders(settings).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <label class="field"><span>{t(lang, 'imageModel')}</span>
            <input class="input" data-testid="imagegen-model" placeholder="gpt-image-1" value={settings.imageGenModel ?? ''}
              onChange={(e) => updateSettings({ imageGenModel: (e.target as HTMLInputElement).value.trim() || undefined })} />
          </label>
        </>
      )}
      <label class="check">
        <input type="checkbox" data-testid="cors-proxy-toggle" checked={corsProxyEnabled}
          onChange={(e) => updateSettings({ corsProxyEnabled: (e.target as HTMLInputElement).checked } as Partial<Settings>)} />
        <span>{t(lang, 'corsProxy')}</span>
      </label>
      <p class="subtle">{t(lang, 'corsProxyHelp')}</p>
      <label class="field"><span>{t(lang, 'language')}</span>
        <select class="select" data-testid="language-select" value={settings.language}
          onChange={(e) => updateSettings({ language: (e.target as HTMLSelectElement).value })}>
          {LOCALES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </label>
    </div>
  );
}
