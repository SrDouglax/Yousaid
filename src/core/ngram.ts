import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { listTranscriptIds, readTranscriptFile } from './scraper.js';

/**
 * Modelo de próxima palavra no estilo do teclado do celular: n-gramas de até 4 palavras com recuo
 * (Witten-Bell), contados na hora sobre o texto guardado como sequência de ids com índice de posições.
 */

const MAX_CONTEXT = 3;
const MAX_SCAN = 400_000;
const BASE_TOKENS = 6_000_000;
const QUESTION_REPEAT = 6;
const MAX_CHANNEL_MODELS = 3;

const strip = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const TOKEN_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*|[.!?]+/gu;

class Builder {
  vocab = new Map<string, number>([['<s>', 0]]);
  words = ['<s>'];
  surfaces = new Map<number, Map<string, number>>();
  tokens: number[] = [0];

  add(text: string) {
    for (const m of text.replace(/\[[^\]]*\]/g, ' ').matchAll(TOKEN_RE)) {
      if (/^[.!?]/.test(m[0])) {
        this.boundary();
        continue;
      }
      const original = m[0].toLowerCase().normalize('NFC');
      const key = strip(original);
      let id = this.vocab.get(key);
      if (id === undefined) {
        id = this.words.length;
        this.vocab.set(key, id);
        this.words.push(key);
      }
      if (original !== key) {
        const forms = this.surfaces.get(id) ?? new Map<string, number>();
        forms.set(original, (forms.get(original) ?? 0) + 1);
        this.surfaces.set(id, forms);
      }
      this.tokens.push(id);
    }
  }

  boundary() {
    if (this.tokens[this.tokens.length - 1] !== 0) this.tokens.push(0);
  }

  build(): NgramModel {
    this.boundary();
    return new NgramModel(this);
  }
}

export class NgramModel {
  readonly words: string[];
  private vocab: Map<string, number>;
  private surface: string[];
  private tokens: Int32Array;
  private counts: Int32Array;
  private starts: Int32Array;
  private positions: Int32Array;
  private sortedWords: number[];
  readonly total: number;

  constructor(b: Builder) {
    this.words = b.words;
    this.vocab = b.vocab;
    this.tokens = Int32Array.from(b.tokens);
    this.counts = new Int32Array(this.words.length);
    for (const t of this.tokens) this.counts[t]++;
    this.surface = b.words.map((w, id) => {
      const forms = b.surfaces.get(id);
      if (!forms) return w;
      let best = w;
      let bestCount = this.counts[id];
      for (const n of forms.values()) bestCount -= n;
      for (const [form, n] of forms) if (n > bestCount) [best, bestCount] = [form, n];
      return best;
    });
    this.counts[0] = 0;
    this.total = this.tokens.length;
    this.starts = new Int32Array(this.words.length + 1);
    for (let i = 0; i < this.words.length; i++) this.starts[i + 1] = this.starts[i] + (i === 0 ? 0 : this.counts[i]);
    this.positions = new Int32Array(this.starts[this.words.length]);
    const fill = this.starts.slice();
    this.tokens.forEach((t, p) => {
      if (t) this.positions[fill[t]++] = p;
    });
    this.sortedWords = this.words.map((_, i) => i).slice(1).sort((a, b) => (this.words[a] < this.words[b] ? -1 : 1));
  }

  frequency(word: string): number {
    const id = this.vocab.get(word);
    return id === undefined ? 0 : this.counts[id] / this.total;
  }

  id(word: string): number | undefined {
    return this.vocab.get(word);
  }

  display(word: string): string {
    const id = this.vocab.get(word);
    return id === undefined ? word : this.surface[id];
  }

  /** Palavras do vocabulário que começam com o prefixo, das mais frequentes às menos */
  withPrefix(prefix: string, limit = 50): string[] {
    let lo = 0;
    let hi = this.sortedWords.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.words[this.sortedWords[mid]] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const found: number[] = [];
    for (let i = lo; i < this.sortedWords.length && this.words[this.sortedWords[i]].startsWith(prefix); i++) found.push(this.sortedWords[i]);
    return found
      .sort((a, b) => this.counts[b] - this.counts[a])
      .slice(0, limit)
      .map((id) => this.words[id]);
  }

  /**
   * Probabilidade de cada palavra seguinte, interpolando do contexto mais longo ao mais curto; `matched` é o
   * tamanho do maior contexto que o modelo já viu
   */
  predict(context: string[]): { probability: (word: string) => number; candidates: string[]; matched: number } {
    const ctx = context.slice(-MAX_CONTEXT).map((w) => this.vocab.get(w) ?? -1);
    // Contexto que termina numa palavra desconhecida: só a frequência geral serve
    if (ctx[ctx.length - 1] < 0) ctx.length = 0;
    const byOrder: Array<Map<number, number>> = ctx.map(() => new Map());
    if (ctx.length) {
      const last = ctx[ctx.length - 1];
      const end = Math.min(this.starts[last + 1], this.starts[last] + MAX_SCAN);
      for (let i = this.starts[last]; i < end; i++) {
        const p = this.positions[i];
        const next = this.tokens[p + 1];
        if (!next) continue;
        let m = 0;
        while (m + 1 < ctx.length && this.tokens[p - m - 1] === ctx[ctx.length - m - 2]) m++;
        for (let o = 0; o <= m; o++) byOrder[o].set(next, (byOrder[o].get(next) ?? 0) + 1);
      }
    }
    const matched = byOrder.filter((counts) => counts.size > 0).length;
    const levels = byOrder.map((counts) => {
      let sum = 0;
      for (const n of counts.values()) sum += n;
      return { counts, sum, types: counts.size };
    });

    const probability = (word: string) => {
      const id = this.vocab.get(word);
      if (id === undefined) return 0;
      let p = this.counts[id] / this.total;
      for (const { counts, sum, types } of levels) {
        if (!sum) continue;
        p = ((counts.get(id) ?? 0) + types * p) / (sum + types);
      }
      return p;
    };
    const candidates = new Set<string>();
    for (const { counts } of levels) {
      for (const [id] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 40)) candidates.add(this.words[id]);
    }
    return { probability, candidates: [...candidates], matched };
  }
}

const transcriptsDir = (channel: string) => path.join(config.dataDir, 'channels', channel.replace(/^@/, ''), 'transcripts');

async function addChannel(builder: Builder, channel: string, maxTokens?: number) {
  const ids = await listTranscriptIds(transcriptsDir(channel));
  const startTokens = builder.tokens.length;
  // Na amostra do modelo base, vídeos espalhados pelo canal em vez dos primeiros da lista
  const order = maxTokens ? ids.map((id, i) => ({ id, k: (i * 7919) % ids.length })).sort((a, b) => a.k - b.k).map((x) => x.id) : ids;
  for (let i = 0; i < order.length; i += 16) {
    const batch = await Promise.all(order.slice(i, i + 16).map((id) => readTranscriptFile(transcriptsDir(channel), id)));
    for (const t of batch) {
      if (!t?.segments?.length) continue;
      for (const s of t.segments) builder.add(s.text);
      builder.boundary();
    }
    if (maxTokens && builder.tokens.length - startTokens >= maxTokens) break;
  }
}

async function questions(): Promise<string[]> {
  const found: string[] = [];
  const snapshots = path.join(config.dataDir, 'snapshots');
  for (const file of await fs.readdir(snapshots).catch(() => [] as string[])) {
    try {
      const query = JSON.parse(await fs.readFile(path.join(snapshots, file), 'utf-8')).query;
      if (typeof query === 'string') found.push(query);
    } catch {
      // snapshot corrompido
    }
  }
  const channels = path.join(config.dataDir, 'channels');
  for (const channel of await fs.readdir(channels).catch(() => [] as string[])) {
    try {
      const saved = JSON.parse(await fs.readFile(path.join(channels, channel, 'suggestions.json'), 'utf-8'));
      if (Array.isArray(saved.questions)) found.push(...saved.questions.filter((q: unknown) => typeof q === 'string'));
    } catch {
      // canal sem sugestões
    }
  }
  return found;
}

let baseModel: Promise<NgramModel> | null = null;

/** Português falado de todos os canais (amostra) mais as perguntas já feitas: dá a estrutura das frases */
export function getBaseModel(): Promise<NgramModel> {
  baseModel ??= (async () => {
    const builder = new Builder();
    const channels = await fs.readdir(path.join(config.dataDir, 'channels')).catch(() => [] as string[]);
    const perChannel = Math.ceil(BASE_TOKENS / Math.max(1, channels.length));
    for (const channel of channels) await addChannel(builder, channel, perChannel);
    for (const q of await questions()) {
      for (let i = 0; i < QUESTION_REPEAT; i++) {
        builder.add(q);
        builder.boundary();
      }
    }
    return builder.build();
  })().catch((err) => {
    baseModel = null;
    throw err;
  });
  return baseModel;
}

const channelModels = new Map<string, { count: number; model: Promise<NgramModel> }>();

/** Fala do canal inteira */
export async function getChannelModel(channel: string): Promise<NgramModel> {
  const count = (await listTranscriptIds(transcriptsDir(channel))).length;
  const hit = channelModels.get(channel);
  if (hit && hit.count === count) {
    channelModels.delete(channel);
    channelModels.set(channel, hit);
    return hit.model;
  }
  const model = (async () => {
    const builder = new Builder();
    await addChannel(builder, channel);
    return builder.build();
  })();
  channelModels.set(channel, { count, model });
  model.catch(() => channelModels.delete(channel));
  while (channelModels.size > MAX_CHANNEL_MODELS) channelModels.delete(channelModels.keys().next().value!);
  return model;
}
