// Image generation tool (OpenAI-compatible /images/generations). GPL-3.0.
import type { ToolDef } from '../types';

export const IMAGE_GEN_TOOL: ToolDef = {
  name: 'generate_image',
  description: 'Generate an image from a text prompt. Returns markdown embedding the image; include it verbatim in your reply.',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Detailed image prompt' },
      size: { type: 'string', enum: ['1024x1024', '1024x1536', '1536x1024'], description: 'Image size' },
    },
    required: ['prompt'],
  },
};

export async function generateImage(opts: {
  baseUrl: string; apiKey: string; model: string; prompt: string; size?: string;
  signal?: AbortSignal; fetchFn?: typeof fetch;
}): Promise<string> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = /\/images\/generations$/.test(base) ? base : `${base}/images/generations`;
  const res = await (opts.fetchFn ?? fetch)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
    body: JSON.stringify({ model: opts.model, prompt: opts.prompt, size: opts.size ?? '1024x1024', n: 1 }),
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`Image generation failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  const item = data?.data?.[0];
  if (item?.b64_json) return `![${opts.prompt.slice(0, 80)}](data:image/png;base64,${item.b64_json})`;
  if (item?.url) return `![${opts.prompt.slice(0, 80)}](${item.url})`;
  throw new Error('Image provider returned no image.');
}
