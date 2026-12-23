import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

// Per spec §5: OpenAI's GPT models use o200k_base;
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
  if (modelId.startsWith('gpt-')) return 'o200k_base';
  // Claude and unknown models.
  return 'cl100k_base';
}

const RANKS: Record<Encoding, { pat_str: string; bpe_ranks: string }> = { o200k_base: o200kBase, cl100k_base: cl100kBase };

const counterCache = new Map<Encoding, TokenCounter>();

function getCounter(encoding: Encoding): TokenCounter {
  let counter = counterCache.get(encoding);
  if (!counter) {
    counter = new TokenCounter(RANKS[encoding]);
    counterCache.set(encoding, counter);
  }
  return counter;
}

/**
 * Counts the tokens of js-tiktoken's encodings, always the same number as its `encode()`.
 *
 * `encode()` looks through all remaining pairs of a piece for each merge, which is
 * quadratic: 10,000 equal letters take 5 s, 10,000 emoji a minute, and nothing else runs
 * meanwhile. The text comes from the client. Here the pairs wait in a heap. (svc-047-01)
 *
 * Bytes are kept as strings with one character per byte. Special tokens such as
 * `<|endoftext|>` are ordinary text in a prompt, and count as that. (svc-047-06)
 */
class TokenCounter {
  private readonly pattern: RegExp;
  private readonly ranks = new Map<string, number>();
  private readonly longestToken: number;

  constructor({ pat_str, bpe_ranks }: { pat_str: string; bpe_ranks: string }) {
    this.pattern = new RegExp(pat_str, 'gu');
    let longest = 0;
    // Each line: `! <rank of the first token> <token in base64> <token> …`
    for (const line of bpe_ranks.split('\n')) {
      if (!line) continue;
      const [, first, ...tokens] = line.split(' ');
      tokens.forEach((token, i) => {
        const bytes = Buffer.from(token, 'base64').toString('latin1');
        this.ranks.set(bytes, Number(first) + i);
        longest = Math.max(longest, bytes.length);
      });
    }
    this.longestToken = longest;
  }

  count(text: string): number {
    let tokens = 0;
    for (const [piece] of text.matchAll(this.pattern)) {
      const bytes = Buffer.from(piece, 'utf8').toString('latin1');
      tokens += this.ranks.has(bytes) ? 1 : this.mergedParts(bytes);
    }
    return tokens;
  }

  /** How many parts are left when always the pair with the lowest rank, the first of equals, is merged. */
  private mergedParts(bytes: string): number {
    const length = bytes.length;
    // The part that starts at i ends at end[i]; the one before it starts at previous[i].
    const end = new Uint32Array(length + 1);
    const previous = new Int32Array(length + 1);
    // Rank of the part at i merged with the next one, or -1. A heap entry with another rank is out of date.
    const pairRank = new Int32Array(length).fill(-1);
    const heap = new MinHeap();
    let parts = length;

    const rankPair = (start: number): void => {
      const next = end[start];
      const rank = next < length && end[next] - start <= this.longestToken ? this.ranks.get(bytes.slice(start, end[next])) : undefined;
      pairRank[start] = rank ?? -1;
      // One number that orders by rank, then by place. Exact: ranks are below 2^18.
      if (rank !== undefined) heap.push(rank * PLACES + start);
    };

    for (let i = 0; i <= length; i++) {
      end[i] = i + 1;
      previous[i] = i - 1;
    }
    for (let i = 0; i < length; i++) rankPair(i);

    for (let entry = heap.pop(); entry !== undefined; entry = heap.pop()) {
      const start = entry % PLACES;
      if (pairRank[start] !== (entry - start) / PLACES) continue;
      const merged = end[start];
      end[start] = end[merged];
      previous[end[start]] = start;
      pairRank[merged] = -1;
      parts--;
      rankPair(start);
      if (start > 0) rankPair(previous[start]);
    }
    return parts;
  }
}

/** More than a text can have bytes. */
const PLACES = 2 ** 32;

class MinHeap {
  private readonly items: number[] = [];

  push(value: number): void {
    const { items } = this;
    let i = items.length;
    items.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent] <= value) break;
      items[i] = items[parent];
      i = parent;
    }
    items[i] = value;
  }

  pop(): number | undefined {
    const { items } = this;
    const top = items[0];
    const last = items.pop();
    if (last === undefined || items.length === 0) return top;
    let i = 0;
    for (let child = 1; child < items.length; child = 2 * i + 1) {
      if (child + 1 < items.length && items[child + 1] < items[child]) child++;
      if (items[child] >= last) break;
      items[i] = items[child];
      i = child;
    }
    items[i] = last;
    return top;
  }
}

/**
 * Characters that one estimate counts exactly. Far above what the prompts of a flow
 * hold; a request of 1 MB that is made to merge takes most of a second without it, and
 * a fifth of one with it.
 */
export const MAX_COUNTED_CHARS = 200_000;

/** Below this, the start of a text says too little about the rest of it. */
const MIN_SAMPLE_CHARS = 1_000;

/**
 * Counts the texts of one estimate: exactly up to `MAX_COUNTED_CHARS` in all, and from
 * there on by the ratio of the part of the text that was still counted.
 */
export class TokenBudget {
  private charsLeft = MAX_COUNTED_CHARS;

  countTokens(text: string, modelId: string): number {
    if (text.length > this.charsLeft && this.charsLeft < MIN_SAMPLE_CHARS) return Math.ceil(charsToTokens(text.length, modelId));
    const counted = text.slice(0, this.charsLeft);
    this.charsLeft -= counted.length;
    const tokens = countTokens(counted, modelId);
    return counted.length === text.length ? tokens : Math.ceil((tokens * text.length) / counted.length);
  }
}

/** Takes time in proportion to the text, which has to be bounded: see `TokenBudget`. */
export function countTokens(text: string, modelId: string): number {
  if (text.length === 0) return 0;
  return getCounter(resolveEncoding(modelId)).count(text);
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
