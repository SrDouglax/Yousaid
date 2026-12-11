import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { YouTubeScraper, type ChannelProfile } from './scraper.js';
import { vectorStore } from './vector-store.js';
import { throughYouTubeGate, youtubeCooldownUntil } from './youtube-gate.js';

/** Buscas feitas por quem está na tela não esperam a pausa: avisam na hora */
function assertYouTubeAvailable() {
  const until = youtubeCooldownUntil();
  if (until) {
    const at = new Date(until).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    throw new Error(`O YouTube limitou os pedidos deste IP. Tente de novo depois das ${at}.`);
  }
}

export interface ChannelEntry {
  handle: string;
  title: string;
  videos: number;
  chunks: number;
  avatar: string | null;
  subscribers: string | null;
}

// A lista de canais é relida no máximo a cada 30 s: contar trechos de milhares de canais a cada abertura seria caro
const LIST_TTL_MS = 30_000;
const PROFILE_FILE = 'channel.json';
const PROFILE_CONCURRENCY = 2;

const root = () => path.join(config.dataDir, 'channels');
const fold = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

let cached: { at: number; list: Promise<ChannelEntry[]> } | null = null;

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Foto e inscritos: buscados no YouTube uma vez por canal, em segundo plano
// ---------------------------------------------------------------------------

const scraper = new YouTubeScraper();
const profileQueue: string[] = [];
const queued = new Set<string>();
let workers = 0;

function queueProfile(dir: string) {
  if (queued.has(dir)) return;
  queued.add(dir);
  profileQueue.push(dir);
  while (workers < PROFILE_CONCURRENCY && profileQueue.length) {
    workers += 1;
    (async () => {
      for (let next = profileQueue.shift(); next; next = profileQueue.shift()) {
        try {
          const meta = await readJson<{ channelId?: string }>(path.join(root(), next, 'metadata.json'));
          const channelId = meta?.channelId ?? (await throughYouTubeGate(() => scraper.resolveChannelId(`@${next}`))).channelId;
          const profile = await throughYouTubeGate(() => scraper.getChannelProfile(channelId));
          await fs.writeFile(path.join(root(), next, PROFILE_FILE), JSON.stringify(profile), 'utf-8');
          cached = null; // a próxima listagem já traz a foto
        } catch {
          // Sem foto: o seletor mostra a inicial do nome
        }
      }
      workers -= 1;
    })();
  }
}

async function loadList(): Promise<ChannelEntry[]> {
  const dirs = await fs.readdir(root(), { withFileTypes: true }).catch(() => []);
  const list = await Promise.all(
    dirs
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const handle = `@${d.name}`;
        const [meta, profile, chunks] = await Promise.all([
          readJson<{ channelTitle?: string; videos?: unknown[] }>(path.join(root(), d.name, 'metadata.json')),
          readJson<ChannelProfile>(path.join(root(), d.name, PROFILE_FILE)),
          vectorStore.getIndexedCount(handle).catch(() => 0)
        ]);
        if (!profile) queueProfile(d.name);
        return {
          handle,
          title: meta?.channelTitle || handle,
          videos: meta?.videos?.length ?? 0,
          chunks,
          avatar: profile?.avatar ?? null,
          subscribers: profile?.subscribers ?? null
        };
      })
  );
  return list.sort((a, b) => b.chunks - a.chunks || a.title.localeCompare(b.title));
}

/** Força reler a lista na próxima consulta (canal novo ou reindexado) */
export function invalidateChannelList() {
  cached = null;
}

export function listChannels(): Promise<ChannelEntry[]> {
  if (!cached || Date.now() - cached.at > LIST_TTL_MS) {
    const list = loadList();
    cached = { at: Date.now(), list };
    list.catch(() => (cached = null));
  }
  return cached.list;
}

/** Busca (nome ou @handle, sem acento) e paginação; os totais contam o acervo inteiro */
export async function searchChannels(query: string, offset: number, limit: number, onlyIndexed = false) {
  const everything = await listChannels();
  // Visitantes só escolhem entre canais que já têm trechos (os outros não respondem nada)
  const all = onlyIndexed ? everything.filter((c) => c.chunks > 0) : everything;
  const q = fold(query.trim().replace(/^@/, ''));
  const matches = q
    ? all
        .map((c) => {
          const title = fold(c.title);
          const handle = fold(c.handle.slice(1));
          // Começo do nome/handle vem antes de "contém"
          const rank = title.startsWith(q) || handle.startsWith(q) ? 0 : title.includes(q) || handle.includes(q) ? 1 : -1;
          return { c, rank };
        })
        .filter((m) => m.rank >= 0)
        .sort((a, b) => a.rank - b.rank)
        .map((m) => m.c)
    : all;
  const page = matches.slice(offset, offset + limit);
  return {
    channels: page,
    total: matches.length,
    nextOffset: offset + page.length < matches.length ? offset + page.length : null,
    library: {
      chunks: everything.reduce((sum, c) => sum + c.chunks, 0),
      channels: everything.filter((c) => c.chunks > 0).length
    }
  };
}

/** Canais do YouTube para indexar, marcando os que já estão no acervo */
export async function searchYouTubeChannels(query: string) {
  assertYouTubeAvailable();
  const [results, local] = await Promise.all([scraper.searchChannels(query), listChannels()]);
  const indexed = new Set(local.map((c) => fold(c.handle)));
  return results.map((r) => ({ ...r, indexed: r.handle ? indexed.has(fold(r.handle)) : false }));
}

/** Detalhes de um canal do YouTube antes de indexar (uma consulta ao YouTube) */
export async function getYouTubeChannelDetails(idOrHandle: string) {
  assertYouTubeAvailable();
  // Aceita o ID (UC…) vindo da busca ou um @ digitado/colado
  const channelId = idOrHandle.startsWith('@') ? (await scraper.resolveChannelId(idOrHandle)).channelId : idOrHandle;
  const [profile, local] = await Promise.all([scraper.getChannelProfile(channelId), listChannels()]);
  const indexed = profile.handle ? local.some((c) => fold(c.handle) === fold(profile.handle!)) : false;
  // Foto maior que a da lista (a URL do YouTube aceita o tamanho no sufixo "=sNN")
  const avatar = profile.avatar?.replace(/=s\d+-/, '=s176-') ?? null;
  return { ...profile, avatar, channelId, indexed };
}
