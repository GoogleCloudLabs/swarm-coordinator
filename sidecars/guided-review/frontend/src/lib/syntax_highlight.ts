// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// AGENT_UNIT: Zero-dependency syntax tokenizer for Go, Python, TS/JS, JSON, YAML, CSS, Markdown, Shell, and Swift.
export type SyntaxLanguage = 'go' | 'python' | 'ts' | 'json' | 'yaml' | 'css' | 'markdown' | 'shell' | 'swift' | 'plain';
export type TokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type' | 'key';
export interface SyntaxToken { kind: TokenKind; text: string; }

const EXT_MAP: Record<string, SyntaxLanguage> = {
  go: 'go', py: 'python', pyi: 'python', ts: 'ts', tsx: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts',
  json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', css: 'css', scss: 'css',
  md: 'markdown', mdx: 'markdown', markdown: 'markdown', sh: 'shell', bash: 'shell', zsh: 'shell', swift: 'swift',
};

const KEYWORDS: Record<Exclude<SyntaxLanguage, 'plain' | 'json' | 'markdown' | 'css'>, Set<string>> = {
  go: new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var', 'nil', 'true', 'false']),
  python: new Set(['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'if', 'import', 'in', 'is', 'lambda', 'None', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield']),
  ts: new Set(['as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'interface', 'let', 'new', 'null', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'static', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while']),
  yaml: new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off']),
  shell: new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac', 'function', 'return', 'export', 'local', 'readonly', 'set', 'exit', 'true', 'false']),
  swift: new Set(['actor', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'continue', 'default', 'defer', 'do', 'else', 'enum', 'extension', 'false', 'for', 'func', 'guard', 'if', 'import', 'in', 'init', 'let', 'nil', 'private', 'protocol', 'public', 'return', 'self', 'static', 'struct', 'switch', 'throw', 'throws', 'true', 'try', 'var', 'where', 'while']),
};

export function detectLanguage(path: string): SyntaxLanguage {
  const base = path.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile' || base === 'makefile') return 'shell';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? (EXT_MAP[base.slice(dot + 1)] ?? 'plain') : 'plain';
}

function pushToken(out: SyntaxToken[], kind: TokenKind, text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ kind, text });
}

function tokenizeMarkdown(code: string): SyntaxToken[] {
  if (/^\s*#{1,6}\s/.test(code)) return [{ kind: 'keyword', text: code }];
  if (/^\s*```/.test(code)) return [{ kind: 'comment', text: code }];
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code[i] === '`') {
      const end = code.indexOf('`', i + 1);
      if (end > i) { pushToken(out, 'string', code.slice(i, end + 1)); i = end + 1; continue; }
    }
    pushToken(out, 'plain', code[i]);
    i += 1;
  }
  return out;
}

function tokenizeCss(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2);
      const slice = end >= 0 ? code.slice(i, end + 2) : code.slice(i);
      pushToken(out, 'comment', slice);
      i += slice.length;
    } else if (code[i] === '"' || code[i] === "'") {
      const q = code[i];
      let j = i + 1;
      while (j < code.length && code[j] !== q) j += code[j] === '\\' ? 2 : 1;
      pushToken(out, 'string', code.slice(i, Math.min(code.length, j + 1)));
      i = Math.min(code.length, j + 1);
    } else if (code[i] === '@' || code[i] === '.' || code[i] === '#') {
      const m = /^[@.#][-\w]+/.exec(code.slice(i));
      if (m) { pushToken(out, code[i] === '@' ? 'keyword' : 'type', m[0]); i += m[0].length; continue; }
      pushToken(out, 'plain', code[i]); i += 1;
    } else {
      const prop = /^(--?[a-zA-Z][-\w]*|[a-zA-Z][-\w]*)(?=\s*:)/.exec(code.slice(i));
      const num = /^-?\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg)?/.exec(code.slice(i));
      if (prop) { pushToken(out, 'key', prop[0]); i += prop[0].length; }
      else if (num) { pushToken(out, 'number', num[0]); i += num[0].length; }
      else { pushToken(out, 'plain', code[i]); i += 1; }
    }
  }
  return out;
}

export function tokenizeLine(code: string, lang: SyntaxLanguage): SyntaxToken[] {
  if (!code || lang === 'plain') return code ? [{ kind: 'plain', text: code }] : [];
  if (lang === 'markdown') return tokenizeMarkdown(code);
  if (lang === 'css') return tokenizeCss(code);

  const out: SyntaxToken[] = [];
  const lineComment = lang === 'python' || lang === 'yaml' || lang === 'shell' ? '#' : lang === 'json' ? '' : '//';
  const kw = lang === 'json' ? null : KEYWORDS[lang];
  let i = 0;

  while (i < code.length) {
    if (lineComment && code.startsWith(lineComment, i)) {
      pushToken(out, 'comment', code.slice(i));
      break;
    }
    if ((lang === 'go' || lang === 'ts' || lang === 'swift') && code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2);
      const slice = end >= 0 ? code.slice(i, end + 2) : code.slice(i);
      pushToken(out, 'comment', slice);
      i += slice.length;
      continue;
    }
    const ch = code[i];
    if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'ts' || lang === 'go' || lang === 'shell'))) {
      let j = i + 1;
      while (j < code.length && code[j] !== ch) j += code[j] === '\\' && ch !== '`' ? 2 : 1;
      const end = Math.min(code.length, j + 1);
      const slice = code.slice(i, end);
      const isJsonKey = lang === 'json' && /^\s*:/.test(code.slice(end));
      pushToken(out, isJsonKey ? 'key' : 'string', slice);
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(code[i - 1]))) {
      const m = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/.exec(code.slice(i));
      if (m) { pushToken(out, 'number', m[0]); i += m[0].length; continue; }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$-]*/.exec(code.slice(i));
      const word = m ? m[0] : ch;
      const nextSlice = code.slice(i + word.length);
      if (lang === 'yaml' && /^\s*:/.test(nextSlice)) pushToken(out, 'key', word);
      else if (lang === 'json' && (word === 'true' || word === 'false' || word === 'null')) pushToken(out, 'keyword', word);
      else if (kw?.has(word)) pushToken(out, 'keyword', word);
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && (lang === 'go' || lang === 'ts' || lang === 'swift' || lang === 'python')) pushToken(out, 'type', word);
      else pushToken(out, 'plain', word);
      i += word.length;
      continue;
    }
    pushToken(out, 'plain', ch);
    i += 1;
  }
  return out;
}
