// Minimal, safe Markdown → HTML. All model text is HTML-escaped before any formatting is applied,
// and only http(s)/mailto links are produced, so model output cannot inject markup or scripts.
// Licensed under GPL-3.0.

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(raw: string): string | null {
  const url = raw.trim().replace(/&amp;/g, '&');
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
  return escapeHtml(url);
}

// --- TeX math → MathML (native browser typesetting, no KaTeX dependency) ---
// KaTeX-quality output for the TeX subset models actually emit: fractions,
// roots, scripts, Greek/symbols, big operators, delimiters, accents, text,
// fonts, binomials and matrix/cases/aligned environments. The parser only
// ever emits its own MathML tags with escaped text, so TeX input cannot
// inject markup, links, classes or styles (\href renders its label only).
// Unknown commands degrade to visible literal text instead of throwing.
const TEX_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  varpi: 'ϖ', rho: 'ρ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ',
  chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', partial: '∂', nabla: '∇', cdot: '·', cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  times: '×', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•', oplus: '⊕',
  otimes: '⊗', odot: '⊙', wedge: '∧', vee: '∨', neg: '¬', lnot: '¬', land: '∧', lor: '∨',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', cong: '≅',
  sim: '∼', simeq: '≃', propto: '∝', ll: '≪', gg: '≫', prec: '≺', succ: '≻', preceq: '≼', succeq: '≽',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃', nexists: '∄',
  rightarrow: '→', to: '→', leftarrow: '←', gets: '←', leftrightarrow: '↔', Rightarrow: '⇒',
  Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔', implies: '⇒', mapsto: '↦', uparrow: '↑', downarrow: '↓',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', oint: '∮', bigcup: '⋃', bigcap: '⋂',
  angle: '∠', perp: '⊥', parallel: '∥', mid: '∣', nmid: '∤', therefore: '∴', because: '∵',
  prime: '′', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', wp: '℘', Box: '□', Diamond: '◇',
  triangle: '△', square: '□', checkmark: '✓', dagger: '†', ddagger: '‡', S: '§', P: '¶',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  lbrace: '{', rbrace: '}', vert: '|', Vert: '‖', lvert: '|', rvert: '|', lVert: '‖', rVert: '‖',
  backslash: '∖', percent: '%', dollar: '$', amp: '&', hash: '#', underscore: '_',
};
const TEX_FUNCTIONS = new Set('sin cos tan sec csc cot arcsin arccos arctan sinh cosh tanh log ln exp lim limsup liminf min max sup inf det dim ker gcd lcm deg arg Pr mod bmod'.split(' '));
const TEX_FONTS: Record<string, string> = {
  mathrm: 'normal', mathbf: 'bold', mathit: 'italic', mathbb: 'double-struck',
  mathcal: 'script', mathfrak: 'fraktur', mathsf: 'sans-serif', mathtt: 'monospace',
  boldsymbol: 'bold-italic', textbf: 'bold', textit: 'italic', textrm: 'normal',
};
const TEX_ACCENTS: Record<string, string> = {
  hat: 'ˆ', widehat: 'ˆ', check: 'ˇ', tilde: '˜', widetilde: '˜', acute: '´', grave: '`',
  dot: '˙', ddot: '¨', bar: '¯', vec: '⃗', overline: '‾', underline: '‗', overbrace: '⏞', underbrace: '⏟',
};
const TEX_ENVS: Record<string, [string, string]> = {
  matrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], aligned: ['', ''], array: ['', ''],
  align: ['', ''], eqnarray: ['', ''], smallmatrix: ['', ''],
};

interface TexParser { s: string; i: number; depth: number }

function texGroup(p: TexParser): string {
  // Parse one argument: a {group}, a single command, or a single character.
  p.i += /^\s*/.exec(p.s.slice(p.i))![0].length;
  if (p.s[p.i] === '{') {
    p.i++;
    const inner = texSeq(p, '}');
    if (p.s[p.i] === '}') p.i++;
    return inner || '<mrow></mrow>';
  }
  return texAtom(p) || '<mrow></mrow>';
}

function texRawGroup(p: TexParser): string {
  p.i += /^\s*/.exec(p.s.slice(p.i))![0].length;
  if (p.s[p.i] !== '{') return p.s[p.i++] ?? '';
  p.i++;
  let depth = 1, out = '';
  while (p.i < p.s.length && depth > 0) {
    const c = p.s[p.i++];
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) break;
    else out += c;
  }
  return out;
}

function texEnv(p: TexParser, name: string): string {
  const [open, close] = TEX_ENVS[name] ?? ['', ''];
  if (name === 'array') texRawGroup(p); // column spec
  const rows: string[][] = [[]];
  let cell = '';
  const flushCell = () => { rows[rows.length - 1].push(cell || '<mrow></mrow>'); cell = ''; };
  while (p.i < p.s.length) {
    if (p.s.startsWith('\\end', p.i)) { p.i += 4; texRawGroup(p); break; }
    if (p.s.startsWith('\\\\', p.i)) { p.i += 2; flushCell(); rows.push([]); continue; }
    if (p.s[p.i] === '&') { p.i++; flushCell(); continue; }
    const before = p.i;
    cell += texScripted(p);
    if (p.i === before) p.i++; // never stall on stray input
  }
  flushCell();
  const body = rows.filter((r) => r.length > 1 || r[0] !== '<mrow></mrow>')
    .map((r) => `<mtr>${r.map((c) => `<mtd>${c}</mtd>`).join('')}</mtr>`).join('');
  const table = `<mtable${name === 'cases' ? ' columnalign="left"' : ''}>${body}</mtable>`;
  return `<mrow>${open ? `<mo stretchy="true">${escapeHtml(open)}</mo>` : ''}${table}${close ? `<mo stretchy="true">${escapeHtml(close)}</mo>` : ''}</mrow>`;
}

function texAtom(p: TexParser): string {
  if (p.i >= p.s.length || p.depth > 40) return '';
  const c = p.s[p.i];
  if (c === '{') return texGroup(p);
  if (c === '}' || c === '&' || c === '^' || c === '_') return '';
  if (c === '\\') {
    const m = /^\\([a-zA-Z]+|.)/.exec(p.s.slice(p.i));
    if (!m) { p.i++; return ''; }
    p.i += m[0].length;
    const cmd = m[1];
    if (cmd === ',' || cmd === ';' || cmd === ':') return '<mspace width="0.25em"/>';
    if (cmd === '!') return '<mspace width="-0.15em"/>';
    if (cmd === ' ') return '<mspace width="0.3em"/>';
    if (cmd === '\\') return '<mspace linebreak="newline"/>';
    if (cmd === 'quad') return '<mspace width="1em"/>';
    if (cmd === 'qquad') return '<mspace width="2em"/>';
    if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'limits' || cmd === 'nolimits' || cmd === 'nonumber' || cmd === 'label') {
      if (cmd === 'label') texRawGroup(p);
      return '';
    }
    if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
      const a = texGroup(p), b = texGroup(p);
      return `<mfrac${cmd === 'tfrac' ? ' bevelled="true"' : ''}>${a}${b}</mfrac>`;
    }
    if (cmd === 'binom' || cmd === 'dbinom') {
      const a = texGroup(p), b = texGroup(p);
      return `<mrow><mo stretchy="true">(</mo><mfrac linethickness="0">${a}${b}</mfrac><mo stretchy="true">)</mo></mrow>`;
    }
    if (cmd === 'sqrt') {
      p.i += /^\s*/.exec(p.s.slice(p.i))![0].length;
      let index = '';
      if (p.s[p.i] === '[') {
        const end = p.s.indexOf(']', p.i);
        if (end > p.i) { index = texSeq({ s: p.s.slice(p.i + 1, end), i: 0, depth: p.depth + 1 }, ''); p.i = end + 1; }
      }
      const body = texGroup(p);
      return index ? `<mroot>${body}${index}</mroot>` : `<msqrt>${body}</msqrt>`;
    }
    if (cmd === 'text' || cmd === 'mbox' || cmd === 'operatorname') {
      const raw = texRawGroup(p).replace(/\\([a-zA-Z]+)/g, '$1');
      return cmd === 'operatorname'
        ? `<mi mathvariant="normal">${escapeHtml(raw)}</mi>`
        : `<mtext>${escapeHtml(raw)}</mtext>`;
    }
    if (TEX_FONTS[cmd]) return `<mstyle mathvariant="${TEX_FONTS[cmd]}">${texGroup(p)}</mstyle>`;
    if (TEX_ACCENTS[cmd]) {
      const body = texGroup(p), accent = `<mo accent="true">${TEX_ACCENTS[cmd]}</mo>`;
      return cmd === 'underline' || cmd === 'underbrace'
        ? `<munder>${body}${accent}</munder>` : `<mover>${body}${accent}</mover>`;
    }
    if (cmd === 'overset' || cmd === 'underset' || cmd === 'stackrel') {
      const a = texGroup(p), b = texGroup(p);
      return cmd === 'underset' ? `<munder>${b}${a}</munder>` : `<mover>${b}${a}</mover>`;
    }
    if (cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'Bigg'
      || cmd === 'bigl' || cmd === 'bigr' || cmd === 'Bigl' || cmd === 'Bigr') {
      const d = /^\\([a-zA-Z]+|.)|^./.exec(p.s.slice(p.i))?.[0] ?? '';
      p.i += d.length;
      const ch = d.startsWith('\\') ? (TEX_SYMBOLS[d.slice(1)] ?? d.slice(1)) : d;
      return ch === '.' ? '' : `<mo stretchy="true" fence="true">${escapeHtml(ch)}</mo>`;
    }
    if (cmd === 'begin') {
      const name = texRawGroup(p).replace(/\*$/, '');
      p.depth++;
      const out = TEX_ENVS[name] ? texEnv(p, name) : texSeq(p, '');
      p.depth--;
      return out;
    }
    if (cmd === 'end') { texRawGroup(p); return ''; }
    if (cmd === 'href' || cmd === 'url') { // never emit model-supplied links from math
      const first = texRawGroup(p);
      return cmd === 'href' ? texGroup(p) : `<mtext>${escapeHtml(first)}</mtext>`;
    }
    if (cmd === 'color' || cmd === 'textcolor' || cmd === 'class' || cmd === 'id' || cmd === 'style') {
      texRawGroup(p);
      return cmd === 'color' ? '' : texGroup(p);
    }
    if (TEX_FUNCTIONS.has(cmd)) return `<mi mathvariant="normal">${cmd}</mi>`;
    if (TEX_SYMBOLS[cmd]) {
      const sym = TEX_SYMBOLS[cmd];
      const large = '∑∏∐∫∬∮⋃⋂'.includes(sym);
      return /[α-ωΑ-Ωℓℏℵ]/.test(sym) ? `<mi>${sym}</mi>`
        : `<mo${large ? ' largeop="true" movablelimits="true"' : ''}>${escapeHtml(sym)}</mo>`;
    }
    return `<mtext>\\${escapeHtml(cmd)}</mtext>`; // unknown: visible, inert
  }
  if (/[0-9]/.test(c)) {
    const m = /^[0-9]+(?:\.[0-9]+)?/.exec(p.s.slice(p.i))!;
    p.i += m[0].length;
    return `<mn>${m[0]}</mn>`;
  }
  p.i++;
  if (/[a-zA-Z]/.test(c)) return `<mi>${c}</mi>`;
  if ('+-=<>()[]|/!?:;,.'.includes(c)) return `<mo>${escapeHtml(c)}</mo>`;
  if (c === "'") return '<mo>′</mo>';
  if (c === '~') return '<mspace width="0.3em"/>';
  if (/\s/.test(c)) return '';
  return `<mo>${escapeHtml(c)}</mo>`;
}

function texScripted(p: TexParser): string {
  let base = texAtom(p);
  if (!base) return '';
  let sup = '', sub = '';
  for (;;) {
    const save = p.i;
    p.i += /^\s*/.exec(p.s.slice(p.i))![0].length;
    const c = p.s[p.i];
    if (c === '^' || c === '_') {
      p.i++;
      const arg = texGroup(p);
      if (c === '^') sup = arg; else sub = arg;
    } else if (c === "'") {
      let primes = '';
      while (p.s[p.i] === "'") { primes += '′'; p.i++; }
      sup = `<mo>${primes}</mo>`;
    } else { p.i = save; break; }
  }
  if (sup && sub) return `<msubsup>${base}${sub}${sup}</msubsup>`;
  if (sup) return `<msup>${base}${sup}</msup>`;
  if (sub) return `<msub>${base}${sub}</msub>`;
  return base;
}

function texSeq(p: TexParser, stop: string): string {
  let out = '';
  while (p.i < p.s.length && p.s[p.i] !== stop) {
    if (p.s.startsWith('\\end', p.i) && stop !== '}') break;
    const before = p.i;
    out += texScripted(p);
    if (p.i === before) p.i++; // stray ^ _ & } — skip, never stall
  }
  return out;
}

/** Render one TeX expression to safe MathML wrapped in .math (see header). */
export function renderMath(tex: string, display = false): string {
  const clean = tex.trim();
  const label = escapeHtml(clean.replace(/\\(?:href|url)\{[^}]*\}/g, ''));
  const style = "font-family:'STIX Two Math','Latin Modern Math','Cambria Math',serif";
  const inner = clean.length > 4000
    ? escapeHtml(clean)
    : `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${display ? 'block' : 'inline'}" aria-hidden="true"><mrow>${texSeq({ s: clean, i: 0, depth: 0 }, '')}</mrow></math>`;
  return display
    ? `<div class="math display" role="math" aria-label="${label}" style="${style}">${inner}</div>`
    : `<span class="math inline" role="math" aria-label="${label}" style="${style}">${inner}</span>`;
}

function inline(src: string): string {
  // Protect code spans first (math inside code stays literal), then math.
  const codes: string[] = [];
  const stash = (html: string) => { codes.push(html); return `\u0000${codes.length - 1}\u0000`; };
  let s = src.replace(/`([^`\n]+)`/g, (_, c) => stash(`<code>${escapeHtml(c)}</code>`));
  s = s.replace(/\\\$|\\\((.+?)\\\)/g, (_m, tex) => tex !== undefined ? stash(renderMath(tex)) : stash('$'));
  s = s.replace(/\$\$([^$\n]+)\$\$/g, (_, tex) => stash(renderMath(tex, true)));
  // Inline $…$: no space just inside the delimiters, so "$5 and $10" (prices)
  // is not swallowed as math.
  s = s.replace(/\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g, (_, tex) => stash(renderMath(tex)));
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, alt, href) => {
    const raw = href.replace(/&amp;/g, '&');
    const url = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(raw) ? escapeHtml(raw) : safeUrl(href);
    return url ? `<img class="md-img" src="${url}" alt="${alt}" loading="lazy">` : m;
  });
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text, href) => {
    const url = safeUrl(href);
    return url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>` : m;
  });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_m, pre, href) => {
    const url = safeUrl(href);
    return url ? `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${href}</a>` : _m;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>').replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flushPara();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence (or end while streaming)
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : '';
      out.push(`<pre${lang}><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    const displayOpen = line.match(/^\s*(\$\$|\\\[)/);
    if (displayOpen) {
      flushPara();
      const close = displayOpen[1] === '$$' ? '$$' : '\\]';
      const body: string[] = [];
      const rest = line.slice(displayOpen[0].length);
      const endAt = rest.indexOf(close);
      if (endAt >= 0) {
        body.push(rest.slice(0, endAt));
        i++;
      } else {
        if (rest.trim()) body.push(rest);
        i++;
        while (i < lines.length && !lines[i].includes(close)) body.push(lines[i++]);
        if (i < lines.length) { const tail = lines[i].split(close)[0]; if (tail.trim()) body.push(tail); i++; }
      }
      out.push(renderMath(body.join('\n'), true));
      continue;
    }
    // GFM table: header row + delimiter row of --- / :---: / ---:
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const splitRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const pipeAt = line.indexOf('|');
      const prefix = pipeAt > 0 ? line.slice(0, pipeAt).trim() : '';
      const head = splitRow(pipeAt > 0 ? line.slice(pipeAt) : line);
      const aligns = splitRow(lines[i + 1]).map((c) => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left');
      if (head.length === aligns.length && head.length > 0) {
        if (prefix) para.push(prefix);
        flushPara();
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
        const th = head.map((c, j) => `<th style="text-align:${aligns[j]}">${inline(c)}</th>`).join('');
        const trs = rows.map((r) => `<tr>${head.map((_, j) => `<td style="text-align:${aligns[j]}">${inline(r[j] ?? '')}</td>`).join('')}</tr>`).join('');
        out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara();
      const level = Math.min(h[1].length, 3);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flushPara();
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      flushPara();
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(q.join('\n'))}</blockquote>`);
      continue;
    }
    const li = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flushPara();
      const ordered = /\d/.test(li[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (!m || /\d/.test(m[1]) !== ordered) break;
        const task = m[2].match(/^\[( |x|X)\]\s+(.*)$/);
        items.push(task ? `<li class="task"><input type="checkbox" disabled${task[1].toLowerCase() === 'x' ? ' checked' : ''}> ${inline(task[2])}</li>` : `<li>${inline(m[2])}</li>`);
        i++;
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }
    para.push(line);
    i++;
  }
  flushPara();
  return out.join('');
}
