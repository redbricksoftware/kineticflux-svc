import { getEncoding, type Tiktoken, type TiktokenEncoding } from 'js-tiktoken';

// Per spec §5: gpt-4o+/gpt-5/o-series use o200k_base; older OpenAI uses cl100k_base;
// Anthropic uses cl100k_base as a proxy (Claude 4 BPE is custom but close enough for
// estimation — ~5-15% off vs. ~25% with chars/4).
//
// Evaluated 2026-05-21 and rejected: @anthropic-ai/tokenizer v0.0.4 (Claude 2 BPE,
// last published 2023) and Anthropic's count_tokens API. The local package would
// add ~1.4 MB (tiktoken WASM + claude.json) for a marginal accuracy gain on
// Claude 4 (still not exact). count_tokens would inject 50–300 ms per literal
// per estimate and a hard Anthropic-uptime dependency on a hot UI path. Spec
// 2026-05-10-cost-estimator-accuracy-design.md §5.3 explicitly leaves this
// revisitable if Anthropic ships an official Claude 4 tokenizer.
type Encoding = 'o200k_base' | 'cl100k_base';

export const CHARS_PER_TOKEN_BY_ENCODING: Record<Encoding, number> = {
  o200k_base: 3.7,
  cl100k_base: 4.0,
};

export function resolveEncoding(modelId: string): Encoding {
  if (modelId.startsWith('gpt-5')) return 'o200k_base';
  if (modelId.startsWith('gpt-4o')) return 'o200k_base';
  if (modelId.startsWith('gpt-4.1')) return 'o200k_base';
  if (modelId === 'o3' || modelId.startsWith('o3-')) return 'o200k_base';
  if (modelId === 'o4-mini' || modelId.startsWith('o4-')) return 'o200k_base';
  if (modelId === 'o1' || modelId.startsWith('o1-')) return 'o200k_base';
  // Older GPT (gpt-3.5-*, plain gpt-4 / gpt-4-turbo / etc.) and Claude → cl100k_base.
  // Unknown models also default to cl100k_base.
  return 'cl100k_base';
}

const encoderCache = new Map<Encoding, Tiktoken>();

function getEncoder(encoding: Encoding): Tiktoken {
  let enc = encoderCache.get(encoding);
  if (!enc) {
    enc = getEncoding(encoding);
    encoderCache.set(encoding, enc);
  }
  return enc;
}

export function countTokens(text: string, modelId: string): number {
  if (text.length === 0) return 0;
  const encoder = getEncoder(resolveEncoding(modelId));
  return encoder.encode(text).length;
}

/**
 * Convert a sample-derived char count to an estimated token count using the
 * encoding-aware chars/token ratio. Used at the propagation boundary in
 * cost-estimator.service.ts where we have only sample sizes (chars), not
 * the actual upstream text. Less accurate than direct tokenization, but
 * encoding-aware which is meaningfully better than uniform chars/4.
 */
export function charsToTokens(charCount: number, modelId: string): number {
  if (charCount <= 0) return 0;
  const encoding = resolveEncoding(modelId);
  return charCount / CHARS_PER_TOKEN_BY_ENCODING[encoding];
}
