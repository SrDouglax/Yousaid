import { getSpeech } from './catalog.js';
import { getCachedDetails } from './video-info.js';
import { getBaseModel, getChannelModel, type NgramModel } from './ngram.js';

/** Autocompletar: próximas palavras (n-gramas do canal + português falado geral) e nomes do canal */

export interface CompletionSuggestion {
  continuation: string;
  /** Texto a colar no fim do digitado */
  append: string;
  score: number;
}

export interface NameSuggestion {
  name: string;
  videos: number;
  append?: string;
}

export interface CompletionResult {
  suggestions: CompletionSuggestion[];
  names: NameSuggestion[];
  /** A palavra pela metade é um nome ("do f"): os nomes vêm antes */
  nameFirst?: boolean;
}

const MAX_SUGGESTIONS = 5;
const MAX_PHRASE_WORDS = 3;
const MIN_PARTIAL = 3;

const strip = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const words = (list: string) => new Set(list.split(' '));

const NAME_CONTEXT = words('do da dos das de o a com e pro pra pelo pela sobre ao');
const MAX_NAMES = 5;
// Palavras que sozinhas não dizem nada: a sugestão continua até chegar numa palavra de conteúdo
const FUNCTION_WORDS = words(
  'a o as os um uma uns umas de do da dos das em no na nos nas num numa que e é eh pra pro para por pelo pela com sem se me te lhe eu ele ela eles elas voce vc isso esse essa este esta aquele aquela meu minha seu sua nosso nossa mais muito muita tao ja nao sim tipo ne entao assim ai la aqui'
);


interface Row {
  videoId: string;
  norm: string;
}


interface Speech {
  rows: Row[];
}

const normalized = new WeakMap<object, Speech>();
async function speech(channelHandle: string): Promise<Speech> {
  const byVideo = await getSpeech(channelHandle);
  let cached = normalized.get(byVideo);
  if (!cached) {
    const rows: Row[] = [];
    for (const [videoId, list] of byVideo) {
      for (const c of list) rows.push({ videoId, norm: strip(c.text) });
    }
    cached = { rows };
    normalized.set(byVideo, cached);
  }
  return cached;
}

export async function autocomplete(channelHandle: string, query: string): Promise<CompletionResult> {
  if (!query.trim()) {
    channelNames(channelHandle).catch(() => {});
    getChannelModel(channelHandle).catch(() => {});
    getBaseModel().catch(() => {});
    return { suggestions: [], names: [] };
  }
  const typing = query.match(/(?:^|\s)(\S+)$/)?.[1] ?? '';
  const before = strip(query.slice(0, query.length - typing.length)).trim().split(/\s+/).pop() ?? '';
  const nameFirst = typing.length > 0 && NAME_CONTEXT.has(before);
  const [suggestions, names] = await Promise.all([
    nameFirst && typing.length < MIN_PARTIAL ? [] : nextWords(channelHandle, query),
    nameFirst ? matchNames(channelHandle, typing) : []
  ]);
  return { suggestions, names, nameFirst: nameFirst && names.length > 0 };
}

async function nextWords(channelHandle: string, query: string): Promise<CompletionSuggestion[]> {
  const typed = strip(query)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const partial = /\s$/.test(query) ? '' : typed.pop() ?? '';
  if (!typed.length && partial.length < 2) return [];
  const [channel, base] = await Promise.all([getChannelModel(channelHandle), getBaseModel()]);

  // Como o teclado que aprende o jeito da pessoa: palavra bem mais comum no canal que no geral sobe um pouco
  const typical = (w: string) => {
    const ratio = (channel.frequency(w) + 1e-7) / (base.frequency(w) + 1e-7);
    return Math.min(3, Math.max(0.5, ratio ** 0.3));
  };
  const mix = (context: string[]) => {
    const c = channel.predict(context);
    const b = base.predict(context);
    // Quem reconhece um contexto mais longo pesa mais
    const weight = Math.min(0.85, Math.max(0.35, 0.6 + 0.1 * (c.matched - b.matched)));
    return {
      score: (w: string) => (weight * c.probability(w) + (1 - weight) * b.probability(w)) * typical(w),
      candidates: [...new Set([...c.candidates, ...b.candidates])]
    };
  };

  const first = mix(typed);
  const pool = partial
    ? [...new Set([...first.candidates.filter((w) => w.startsWith(partial)), ...channel.withPrefix(partial), ...base.withPrefix(partial)])].filter(
        (w) => w !== partial
      )
    : first.candidates;
  const ranked = pool
    .map((w) => ({ w, score: first.score(w) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SUGGESTIONS * 3);

  const phrases = new Map<string, { words: string[]; score: number }>();
  for (const { w, score } of ranked) {
    const phrase = [w];
    while (phrase.length < MAX_PHRASE_WORDS && FUNCTION_WORDS.has(phrase[phrase.length - 1])) {
      const next = mix([...typed, ...phrase]);
      const best = next.candidates.map((c) => ({ c, s: next.score(c) })).sort((a, b) => b.s - a.s)[0];
      if (!best) break;
      phrase.push(best.c);
    }
    if (FUNCTION_WORDS.has(phrase[phrase.length - 1]) && phrase.length > 1) continue;
    const key = phrase.join(' ');
    if (!phrases.has(key)) phrases.set(key, { words: phrase, score });
    if (phrases.size >= MAX_SUGGESTIONS) break;
  }

  const known = await channelNames(channelHandle).catch(() => [] as ChannelName[]);
  const proper = new Map(known.filter((n) => !n.key.includes(' ')).map((n) => [n.key, n.name]));
  const shown = (m: NgramModel, w: string) => proper.get(w) ?? (m.id(w) !== undefined ? m.display(w) : base.display(w));
  return [...phrases.values()].map(({ words: phrase, score }) => {
    const text = phrase.map((w) => shown(channel, w));
    const append = partial ? text[0].slice(partial.length) + (text.length > 1 ? ' ' + text.slice(1).join(' ') : '') : text.join(' ');
    return {
      continuation: text.join(' '),
      append: partial || /\s$/.test(query) ? append : ' ' + append,
      score
    };
  });
}

interface ChannelName {
  name: string;
  key: string;
  videos: number;
  score?: number;
}

const CONNECTORS = words('de da do dos das van der');
const NOT_NAMES = words('ah oh eh ei ai ui opa ne ta ok sim nao cara mano gente tipo olha bom entao obrigado obrigada tchau oi ola valeu parabens beleza');
const SIMILAR = 0.2;
const MIN_SPOKEN_ONLY = 12;
const NAME_RE = /\p{Lu}[\p{Ll}\p{M}]+(?:[ ](?:(?:de|da|do|dos|das|van|der)[ ])?\p{Lu}[\p{Ll}\p{M}]+)*/gu;

/**
 * Nomes do canal: sequências com maiúscula nas descrições e nas falas com caixa. Palavra solta no começo de
 * frase não conta ("Não", "Esse"), e palavra solta só vale se quase sempre aparece com maiúscula.
 */
function collectNames(texts: Map<string, Array<{ text: string; described: boolean }>>): ChannelName[] {
  const videosByKey = new Map<string, Set<string>>();
  const described = new Set<string>();
  const forms = new Map<string, Map<string, number>>();
  const upper = new Map<string, number>();
  const lower = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  for (const [videoId, list] of texts) {
    for (const { text: raw, described: fromDescription } of list) {
      const text = raw.replace(/\[[^\]]*\]/g, ' ');
      for (const w of text.match(/(?<![\p{L}\p{M}])\p{Ll}[\p{Ll}\p{M}]+/gu) ?? []) bump(lower, strip(w));
      for (const line of text.split('\n')) {
        for (const m of line.matchAll(NAME_RE)) {
          const multi = m[0].includes(' ');
          const sentenceStart = /(^\s*|[.!?]\s+)$/.test(line.slice(0, m.index));
          if (!multi && sentenceStart) continue;
          const key = strip(m[0]);
          if (fromDescription) described.add(key);
          for (const w of key.split(' ')) bump(upper, w);
          if (!videosByKey.has(key)) videosByKey.set(key, new Set());
          videosByKey.get(key)!.add(videoId);
          if (!forms.has(key)) forms.set(key, new Map());
          bump(forms.get(key)!, m[0]);
        }
      }
    }
  }

  const names: ChannelName[] = [];
  for (const [key, videos] of videosByKey) {
    // Nome composto que só a legenda traz costuma ser duas palavras soltas com maiúscula ("Felipe Será")
    const minVideos = key.includes(' ') && !described.has(key) ? MIN_SPOKEN_ONLY : 3;
    if (videos.size < minVideos || key.length < 3) continue;
    const parts = key.split(' ').filter((w) => !CONNECTORS.has(w));
    if (new Set(parts).size < parts.length) continue;
    if (parts.some((w) => NOT_NAMES.has(w) || (parts.length > 1 && w.length < 3))) continue;
    const capitalized = (w: string) => (upper.get(w) ?? 0) / ((upper.get(w) ?? 0) + (lower.get(w) ?? 0));
    if (!parts.every((w) => capitalized(w) >= (parts.length > 1 ? 0.3 : 0.6))) continue;
    const name = [...forms.get(key)!].sort((a, b) => b[1] - a[1])[0][0];
    names.push({ name, key, videos: videos.size });
  }
  return names;
}

/** Em quantos vídeos cada nome é falado (a fala pode vir toda em minúscula) */
function spokenVideos(rows: Row[], keys: Set<string>, maxWords: number): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const row of rows) {
    const tokens = row.norm.match(/[\p{L}\p{N}]+/gu) ?? [];
    for (let i = 0; i < tokens.length; i++) {
      let gram = '';
      for (let n = 0; n < maxWords && i + n < tokens.length; n++) {
        gram = n ? `${gram} ${tokens[i + n]}` : tokens[i];
        if (!keys.has(gram)) continue;
        if (!found.has(gram)) found.set(gram, new Set());
        found.get(gram)!.add(row.videoId);
      }
    }
  }
  return found;
}

const isCased = (text: string) => {
  const all = text.match(/[\p{L}]+/gu) ?? [];
  return all.length > 0 && all.filter((w) => /^\p{Lu}/u.test(w)).length / all.length >= 0.06;
};

const nameCache = new WeakMap<object, Promise<ChannelName[]>>();
async function channelNames(channelHandle: string): Promise<ChannelName[]> {
  const byVideo = await getSpeech(channelHandle);
  let names = nameCache.get(byVideo);
  if (!names) {
    names = getCachedDetails(channelHandle)
      .catch(() => ({}) as Record<string, { description?: string }>)
      .then((details) => {
        const texts = new Map<string, Array<{ text: string; described: boolean }>>();
        for (const [videoId, list] of byVideo) {
          // Legenda quase toda em minúscula não diz nada sobre nomes
          texts.set(videoId, list.map((c) => ({ text: c.text, described: false })).filter((t) => isCased(t.text)));
        }
        for (const [videoId, d] of Object.entries(details)) {
          if (d.description) texts.set(videoId, [...(texts.get(videoId) ?? []), { text: d.description.normalize('NFC'), described: true }]);
        }
        return Promise.all([collectNames(texts), speech(channelHandle)]);
      })
      .then(([names, { rows }]) => {
        const keys = new Set(names.flatMap((n) => [n.key, n.key.split(' ')[0]]));
        const spoken = spokenVideos(rows, keys, Math.max(...names.map((n) => n.key.split(' ').length), 1));
        const said = (key: string) => spoken.get(key)?.size ?? 0;
        const multi = names.filter((n) => n.key.includes(' '));
        return (
          names
            // "Fundos" sozinho é só pedaço de "Porta dos Fundos"
            .filter((n) => n.key.includes(' ') || !multi.some((m) => m.key.endsWith(` ${n.key}`) && m.videos >= n.videos))
            // Nome completo quase não é falado inteiro ("o Fábio"); nome só dos créditos da descrição pesa pouco
            .map((n) => ({ ...n, score: said(n.key) + (n.key.includes(' ') ? 0.5 * said(n.key.split(' ')[0]) : 0) + 0.05 * n.videos }))
            .sort((a, b) => b.score! - a.score!)
        ).reduce(mergeVariants, [] as ChannelName[]);
      });
    nameCache.set(byVideo, names);
  }
  return names;
}

async function matchNames(channelHandle: string, typing: string): Promise<NameSuggestion[]> {
  const prefix = strip(typing);
  const names = await channelNames(channelHandle);
  const starts = names.filter((n) => n.key.startsWith(prefix));
  const inside = names.filter((n) => !n.key.startsWith(prefix) && n.key.split(' ').some((w) => w.startsWith(prefix)));
  return [...starts, ...inside].slice(0, MAX_NAMES).map((n) => ({
    name: n.name,
    videos: n.videos,
    ...(n.key.startsWith(prefix) && n.name.length === n.key.length ? { append: n.name.slice(typing.length) } : {})
  }));
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** Grafias da legenda para o mesmo nome ("Felipe Áviles" / "Felipe Ávila") viram um só, com a grafia mais forte */
function mergeVariants(kept: ChannelName[], name: ChannelName): ChannelName[] {
  const twin = kept.find(
    (k) =>
      k.key.includes(' ') === name.key.includes(' ') &&
      k.key[0] === name.key[0] &&
      Math.abs(k.key.length - name.key.length) <= 3 &&
      editDistance(k.key, name.key) / Math.max(k.key.length, name.key.length) <= SIMILAR
  );
  if (twin) twin.videos += name.videos;
  else kept.push({ ...name });
  return kept;
}
