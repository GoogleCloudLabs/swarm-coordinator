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

// AGENT_UNIT: Syntax-highlighted diff line code element preserving exact text content and leading diff marker.
import { Fragment, useMemo } from 'react';
import { detectLanguage, tokenizeLine, type SyntaxLanguage, type SyntaxToken } from '../lib/syntax_highlight';

export interface HighlightedCodeProps {
  path: string;
  text: string;
  language?: SyntaxLanguage;
}

export function HighlightedCode({ path, text, language }: HighlightedCodeProps) {
  const lang = language ?? detectLanguage(path);
  const tokens = useMemo<SyntaxToken[]>(() => {
    const hasMarker = text.length > 0 && (text[0] === '+' || text[0] === '-' || text[0] === ' ');
    const lead = hasMarker ? text[0] : '';
    const body = hasMarker ? text.slice(1) : text;
    const raw = tokenizeLine(body, lang);
    if (!lead) return raw;
    if (raw.length === 0) return [{ kind: 'plain', text: lead }];
    if (raw[0].kind === 'plain') return [{ kind: 'plain', text: lead + raw[0].text }, ...raw.slice(1)];
    return [{ kind: 'plain', text: lead }, ...raw];
  }, [text, lang]);

  return (
    <code className="mono diff-code" data-syntax-lang={lang}>
      {tokens.map((tok, idx) =>
        tok.kind === 'plain' ? (
          <Fragment key={idx}>{tok.text}</Fragment>
        ) : (
          <span key={idx} className={`syn-${tok.kind}`}>{tok.text}</span>
        ),
      )}
    </code>
  );
}
