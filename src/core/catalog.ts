import path from 'node:path';
import fs from 'node:fs/promises';
import { config } from '../config.js';
import { getCachedDetails } from './video-info.js';
import { vectorStore } from './vector-store.js';
import { loadSegments, momentOf } from './transcript-time.js';

/**
 * Catálogo do canal para perguntas sobre o conjunto de vídeos ("quantos vídeos sobre X", "o primeiro vídeo
 * sobre X", "o mais visto", "em que ano mais falaram de X"). A IA chama estas consultas como ferramentas.
 */

export type Where = 'titulo' | 'descricao' | 'fala';
export type SortBy = 'recentes' | 'antigos' | 'views' | 'duracao' | 'mencoes';

interface CatalogVideo {
  id: string;
  title: string;
  description: string;
  url: string;
  date: string | null;
  when: string;
  views: number | null;
  durationSec: number | null;
}

const MAX_LIST = 100;
const DEFAULT_LIST = 30;

const stripAccents = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Casa o termo no começo de uma palavra, sem acento: "invencivel" acha "Invencível" mas não "Reinvenção".
 * Com `whole`, só a palavra inteira (hífen conta como parte da palavra): "pica" não acha "picada" nem "Pica-Pau".
 */
function matcher(terms: string[], whole = false): ((text: string | undefined) => boolean) | null {
  const find = finder(terms, whole);
  return find && ((text) => Boolean(text) && find(text!) >= 0);
}

/** Posição (em caracteres) da primeira ocorrência de algum termo no texto, ou -1 */
function finder(terms: string[], whole = false): ((text: string) => number) | null {
  const edge = whole ? '\\p{L}\\p{N}-' : '\\p{L}\\p{N}';
  const patterns = [...new Set(terms.map((t) => stripAccents(t.trim())).filter((t) => t.length > 1))].map(
    (t) => new RegExp(`(?<![${edge}])${escapeRegex(t)}${whole ? `(?![${edge}])` : ''}`, 'u')
  );
  if (!patterns.length) return null;
  // Tirar acento não muda o número de caracteres (cada letra acentuada vira uma letra): a posição vale no original
  return (text) => {
    const plain = stripAccents(text);
    const hits = patterns.map((re) => plain.search(re)).filter((i) => i >= 0);
    return hits.length ? Math.min(...hits) : -1;
  };
}

/** "1,3 mi visualizações", "410,9 mil", "656" → número */
function parseViews(text: string | undefined): number | null {
  const m = text?.replace(/\./g, '').match(/([\d,]+)\s*(mil|mi|bi)?/i);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  const mult = { mil: 1e3, mi: 1e6, bi: 1e9 }[(m[2] ?? '').toLowerCase() as 'mil' | 'mi' | 'bi'] ?? 1;
  return Number.isFinite(n) ? Math.round(n * mult) : null;
}

async function loadVideos(channelHandle: string): Promise<CatalogVideo[]> {
  const clean = channelHandle.replace(/^@/, '');
  let videos: any[] = [];
  try {
    const meta = JSON.parse(await fs.readFile(path.join(config.dataDir, 'channels', clean, 'metadata.json'), 'utf-8'));
    videos = Array.isArray(meta.videos) ? meta.videos : [];
  } catch {
    return [];
  }
  const details = await getCachedDetails(channelHandle).catch(() => ({}) as Record<string, any>);
  return videos.map((v) => {
    const d = details[v.id] ?? {};
    const duration = Number(d.durationSeconds || v.durationSeconds) || null;
    return {
      id: v.id,
      title: d.title || v.title,
      description: d.description || v.description || '',
      url: v.url || `https://youtu.be/${v.id}`,
      date: d.publishDate || v.publishedAt || null,
      when: v.timeAgoText || '',
      views: Number(d.viewCount) || parseViews(v.viewsText),
      durationSec: duration
    };
  });
}

// Falas de todos os trechos do canal, em memória; relidas quando o número de trechos muda
const speechCache = new Map<string, { count: number; byVideo: Map<string, Array<{ text: string; start: number }>> }>();

async function loadSpeech(channelHandle: string) {
  const count = await vectorStore.getIndexedCount(channelHandle);
  const cached = speechCache.get(channelHandle);
  if (cached && cached.count === count) return cached.byVideo;
  const rows = await vectorStore.getAllChunkTexts(channelHandle);
  const byVideo = new Map<string, Array<{ text: string; start: number }>>();
  for (const r of rows) {
    const list = byVideo.get(r.videoId) ?? [];
    list.push({ text: r.text, start: r.startSeconds });
    byVideo.set(r.videoId, list);
  }
  for (const list of byVideo.values()) list.sort((a, b) => a.start - b.start);
  speechCache.set(channelHandle, { count, byVideo });
  return byVideo;
}

/** Falas de todos os trechos do canal, por vídeo (em memória; usada também pelo autocompletar) */
export const getSpeech = (channelHandle: string) => loadSpeech(channelHandle);

const inRange = (v: CatalogVideo, since?: string, until?: string) => {
  if (!since && !until) return true;
  if (!v.date) return false;
  const day = v.date.slice(0, 10);
  return (!since || day >= since) && (!until || day <= until);
};

function sortVideos<T extends CatalogVideo & { mentions?: number }>(videos: T[], sortBy: SortBy = 'recentes'): T[] {
  const time = (v: CatalogVideo) => (v.date ? Date.parse(v.date) : 0);
  const key: Record<SortBy, (v: T) => number> = {
    recentes: (v) => -time(v),
    antigos: (v) => time(v) || Number.MAX_SAFE_INTEGER,
    views: (v) => -(v.views ?? -1),
    duracao: (v) => -(v.durationSec ?? -1),
    mencoes: (v) => -(v.mentions ?? 0)
  };
  return [...videos].sort((a, b) => key[sortBy](a) - key[sortBy](b));
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const describe = (v: CatalogVideo & { where?: Where[]; mentions?: number; firstMention?: number; context?: string }) => ({
  titulo: v.title,
  url: v.firstMention !== undefined ? `https://youtu.be/${v.id}?t=${v.firstMention}` : v.url,
  ...(v.firstMention !== undefined ? { momento_da_primeira_mencao: clock(v.firstMention) } : {}),
  data: v.date?.slice(0, 10) ?? null,
  publicado: v.when || undefined,
  views: v.views,
  duracao_min: v.durationSec ? Math.round(v.durationSec / 60) : null,
  ...(v.where ? { onde: v.where } : {}),
  ...(v.mentions !== undefined ? { trechos_da_fala_que_citam: v.mentions } : {}),
  ...(v.context ? { contexto: v.context } : {})
});

const CONTEXT_BEFORE = 160;
const CONTEXT_AFTER = 260;

/** Texto em volta de onde o termo aparece (a posição vale no original: tirar acento não muda o tamanho) */
function around(text: string, at: number): string {
  const start = Math.max(0, at - CONTEXT_BEFORE);
  const end = Math.min(text.length, at + CONTEXT_AFTER);
  // Sem links e @perfis: a IA tendia a tirar nomes deles ("@g.totoro" virava "Gabriel Totoro")
  const clean = text
    .slice(start, end)
    .replace(/https?:\/\/\S+|www\.\S+/gi, '')
    .replace(/[@#][\p{L}\p{N}_.]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `${start > 0 ? '…' : ''}${clean}${end < text.length ? '…' : ''}`;
}

export interface SearchArgs {
  termos: string[];
  palavra_inteira?: boolean;
  onde?: Where[];
  desde?: string;
  ate?: string;
  ordenar?: SortBy;
  limite?: number;
}

/** Vídeos que citam algum dos termos no título, na descrição e/ou na fala */
export async function searchVideos(channelHandle: string, args: SearchArgs) {
  const find = finder(args.termos ?? [], args.palavra_inteira);
  const match = matcher(args.termos ?? [], args.palavra_inteira);
  if (!find || !match) return { erro: 'Informe pelo menos um termo.' };
  const where = new Set<Where>(args.onde?.length ? args.onde : ['titulo', 'descricao', 'fala']);
  const [videos, speech] = await Promise.all([loadVideos(channelHandle), where.has('fala') ? loadSpeech(channelHandle) : null]);

  const found = videos.filter((v) => inRange(v, args.desde, args.ate)).flatMap((v) => {
    const hits: Where[] = [];
    if (where.has('titulo') && match(v.title)) hits.push('titulo');
    if (where.has('descricao') && match(v.description)) hits.push('descricao');
    let mentions: number | undefined;
    let firstMention: number | undefined;
    let context: string | undefined;
    if (speech) {
      const said = (speech.get(v.id) ?? []).filter((c) => match(c.text));
      mentions = said.length;
      if (said.length) {
        hits.push('fala');
        firstMention = Math.floor(said[0].start);
        context = around(said[0].text, find(said[0].text));
      }
    }
    // O contexto mais útil vem da descrição (ex.: a lista de apresentadores), depois da fala
    if (hits.includes('descricao')) context = around(v.description, find(v.description));
    return hits.length ? [{ ...v, where: hits, mentions, firstMention, context }] : [];
  });

  const limit = Math.min(MAX_LIST, args.limite ?? DEFAULT_LIST);
  const count = (w: Where) => found.filter((v) => v.where.includes(w)).length;
  return {
    termos: args.termos,
    total_de_videos_no_canal: videos.length,
    videos_encontrados: found.length,
    por_onde: {
      ...(where.has('titulo') ? { titulo: count('titulo') } : {}),
      ...(where.has('descricao') ? { descricao: count('descricao') } : {}),
      ...(where.has('fala') ? { fala: count('fala') } : {})
    },
    ...(speech ? { videos_com_fala_transcrita: speech.size } : {}),
    mostrando: Math.min(limit, found.length),
    videos: (await Promise.all(sortVideos(found, args.ordenar).slice(0, limit).map((v) => refineMention(channelHandle, v, find)))).map(describe)
  };
}

/** Troca o início do trecho (~1 min de fala) pelo segundo em que a palavra é dita, pela transcrição bruta */
async function refineMention<T extends CatalogVideo & { firstMention?: number }>(channelHandle: string, v: T, find: (text: string) => number): Promise<T> {
  if (v.firstMention === undefined) return v;
  const segments = await loadSegments(channelHandle, v.id).catch(() => []);
  const moment = momentOf(segments, find, Math.max(0, v.firstMention - 5));
  return moment === null ? v : { ...v, firstMention: moment };
}

export interface ListArgs {
  desde?: string;
  ate?: string;
  ordenar?: SortBy;
  limite?: number;
}

/** Todos os vídeos do canal, com filtro de data e ordenação (mais visto, mais longo, primeiro, último...) */
export async function listVideos(channelHandle: string, args: ListArgs) {
  const videos = (await loadVideos(channelHandle)).filter((v) => inRange(v, args.desde, args.ate));
  const limit = Math.min(MAX_LIST, args.limite ?? DEFAULT_LIST);
  return {
    videos_no_periodo: videos.length,
    mostrando: Math.min(limit, videos.length),
    videos: sortVideos(videos, args.ordenar === 'mencoes' ? 'recentes' : args.ordenar).slice(0, limit).map(describe)
  };
}

export interface PeriodArgs {
  termos?: string[];
  onde?: Where[];
  agrupar?: 'ano' | 'mes';
}

/** Quantos vídeos (e, com termos, quantos citam o assunto) por ano ou por mês */
export async function countByPeriod(channelHandle: string, args: PeriodArgs) {
  const byMonth = args.agrupar === 'mes';
  const [videos, matchedIds] = await Promise.all([
    loadVideos(channelHandle),
    args.termos?.length ? searchVideosIds(channelHandle, args.termos, args.onde).then((ids) => new Set(ids)) : new Set<string>()
  ]);
  const groups = new Map<string, { videos: number; citam: number }>();
  for (const v of videos) {
    const key = v.date ? v.date.slice(0, byMonth ? 7 : 4) : 'sem data';
    const g = groups.get(key) ?? { videos: 0, citam: 0 };
    g.videos += 1;
    if (matchedIds.has(v.id)) g.citam += 1;
    groups.set(key, g);
  }
  return {
    agrupado_por: byMonth ? 'mês' : 'ano',
    ...(args.termos?.length ? { termos: args.termos } : {}),
    periodos: [...groups]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([periodo, g]) => ({ periodo, videos: g.videos, ...(args.termos?.length ? { videos_que_citam: g.citam } : {}) }))
  };
}

async function searchVideosIds(channelHandle: string, terms: string[], onde?: Where[]): Promise<string[]> {
  const match = matcher(terms);
  if (!match) return [];
  const where = new Set<Where>(onde?.length ? onde : ['titulo', 'descricao', 'fala']);
  const [videos, speech] = await Promise.all([loadVideos(channelHandle), where.has('fala') ? loadSpeech(channelHandle) : null]);
  return videos
    .filter(
      (v) =>
        (where.has('titulo') && match(v.title)) ||
        (where.has('descricao') && match(v.description)) ||
        Boolean(speech?.get(v.id)?.some((c) => match(c.text)))
    )
    .map((v) => v.id);
}

/** Ferramentas no formato de function calling da Gemini */
export const CATALOG_TOOLS = [
  {
    name: 'buscar_videos',
    description:
      'Procura em TODOS os vídeos do canal os que citam um assunto no título, na descrição e/ou na fala (transcrição). ' +
      'Devolve o total exato e a lista (com data, views, duração, onde citou e quantos trechos da fala citam). ' +
      'As falas vêm de legenda automática: passe o termo com variações de grafia, plural, apelidos e o nome em inglês quando fizer sentido.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        termos: { type: 'array', items: { type: 'string' }, description: 'Termos do assunto (qualquer um casa). Sem palavras genéricas como "vídeo".' },
        palavra_inteira: {
          type: 'boolean',
          description:
            'true para achar só a palavra exata (ex.: "pica" sem contar "picada" nem "Pica-Pau"). Padrão false: também acha palavras que começam com o termo (plural, derivadas).'
        },
        onde: {
          type: 'array',
          items: { type: 'string', enum: ['titulo', 'descricao', 'fala'] },
          description: 'Onde procurar. Padrão: os três. Use só "titulo" para vídeos dedicados ao assunto.'
        },
        desde: { type: 'string', description: 'Data inicial AAAA-MM-DD (opcional)' },
        ate: { type: 'string', description: 'Data final AAAA-MM-DD (opcional)' },
        ordenar: { type: 'string', enum: ['recentes', 'antigos', 'views', 'duracao', 'mencoes'], description: 'Padrão: recentes' },
        limite: { type: 'integer', description: `Quantos vídeos listar (padrão ${DEFAULT_LIST}, máximo ${MAX_LIST}). O total vem sempre completo.` }
      },
      required: ['termos']
    }
  },
  {
    name: 'listar_videos',
    description:
      'Lista os vídeos do canal com filtro de data e ordenação, sem assunto: o mais visto, o mais longo, o primeiro, o último, quantos vídeos num período.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        desde: { type: 'string', description: 'Data inicial AAAA-MM-DD (opcional)' },
        ate: { type: 'string', description: 'Data final AAAA-MM-DD (opcional)' },
        ordenar: { type: 'string', enum: ['recentes', 'antigos', 'views', 'duracao'], description: 'Padrão: recentes' },
        limite: { type: 'integer', description: `Padrão ${DEFAULT_LIST}, máximo ${MAX_LIST}` }
      }
    }
  },
  {
    name: 'contar_por_periodo',
    description:
      'Quantos vídeos o canal publicou por ano ou por mês e, com termos, quantos deles citam o assunto. Serve para "em que ano mais falaram de X" ou "quando começaram a falar de X".',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        termos: { type: 'array', items: { type: 'string' }, description: 'Opcional: termos do assunto' },
        onde: { type: 'array', items: { type: 'string', enum: ['titulo', 'descricao', 'fala'] } },
        agrupar: { type: 'string', enum: ['ano', 'mes'], description: 'Padrão: ano' }
      }
    }
  }
];

export async function runCatalogTool(channelHandle: string, name: string, args: Record<string, any>): Promise<unknown> {
  if (name === 'buscar_videos') return searchVideos(channelHandle, args as SearchArgs);
  if (name === 'listar_videos') return listVideos(channelHandle, args as ListArgs);
  if (name === 'contar_por_periodo') return countByPeriod(channelHandle, args as PeriodArgs);
  return { erro: `Ferramenta desconhecida: ${name}` };
}
