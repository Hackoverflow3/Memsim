// Text embeddings for the simulated vector stores.
//
//   semantic  all-MiniLM-L6-v2 (384 dims) run locally through transformers.js.
//             Matches by meaning: "deadline" ~ "must be completed by". The
//             model (~23 MB) downloads once on first use and is cached; no
//             API key. This is the default.
//   lexical   the hashing trick over words and word pairs. Instant and fully
//             deterministic, but only matches shared words. Used by the
//             offline tests.
//
// Every embedder has the same shape: { name, embed(texts) -> Promise<number[][]> }
// with unit-length vectors, so cosine similarity is a dot product.

export const LEXICAL_DIM = 1024;

const STOP = new Set(('a an the and or but if of to in on at by for with from as is are was were be been being ' +
  'it its this that these those i me my we our you your he she they them his her their what which who ' +
  'do does did have has had will would should can could just so than then there here about into over ' +
  'also very really please thanks hi hello ok okay yes no not').split(' '));

/** Lowercased content words with light stemming. */
export function tokens(text) {
  return text.toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y'
      : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** Lexical embedding of one text (synchronous). */
export function embedLexical(text) {
  const vec = new Array(LEXICAL_DIM).fill(0);
  const add = (feature, weight) => { const h = fnv1a(feature); vec[h % LEXICAL_DIM] += (h & 0x80000000 ? -1 : 1) * weight; };
  const words = tokens(text);
  words.forEach((w, i) => {
    add(w, 1);
    if (i > 0) add(`${words[i - 1]} ${w}`, 0.5);
  });
  const norm = Math.hypot(...vec) || 1;
  return vec.map((x) => x / norm);
}

export function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export const lexicalEmbedder = {
  name: 'lexical',
  async embed(texts) { return texts.map(embedLexical); },
};

const SEMANTIC_MODEL = 'Xenova/all-MiniLM-L6-v2';
let extractor; // loaded once per process

export const semanticEmbedder = {
  name: 'all-MiniLM-L6-v2',
  async embed(texts) {
    if (!texts.length) return [];
    extractor ??= import('@huggingface/transformers')
      .then(({ pipeline }) => pipeline('feature-extraction', SEMANTIC_MODEL, { dtype: 'fp32' }));
    const out = await (await extractor)(texts, { pooling: 'mean', normalize: true });
    return out.tolist();
  },
};

/** 'semantic' (default) or 'lexical'. */
export function getEmbedder(name = 'semantic') {
  if (name === 'lexical') return lexicalEmbedder;
  if (name === 'semantic') return semanticEmbedder;
  throw new Error(`Unknown embedder: ${name}`);
}
