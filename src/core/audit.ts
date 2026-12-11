import path from 'node:path';
import fs from 'node:fs/promises';
import { vectorStore } from './vector-store.js';
import { YouTubeScraper } from './scraper.js';
import { config } from '../config.js';
import { invalidateChannelList } from './channel-catalog.js';
import { throughYouTubeGate } from './youtube-gate.js';
import { VideoMetadata, TranscriptSource } from '../types.js';

export interface VideoAuditStatus {
  videoId: string;
  title: string;
  url: string;
  status: 'indexed' | 'pending' | 'no_subtitles' | 'members_only';
  source?: TranscriptSource;
  chunksCount: number;
  /** Live encerrada: só entra com legenda do YouTube (sem Whisper) */
  isLive?: boolean;
}

/** Opções de indexação de cada canal (data/channels/<canal>/settings.json) */
export interface ChannelSettings {
  /** Também indexa as lives encerradas (aba "Ao vivo"), só com legenda do YouTube */
  includeLives?: boolean;
  /** Pedido por visitante: só vídeos com legenda do YouTube, sem Whisper */
  captionsOnly?: boolean;
}

const settingsPath = (channelHandle: string) =>
  path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'settings.json');

export async function readChannelSettings(channelHandle: string): Promise<ChannelSettings> {
  try {
    return JSON.parse(await fs.readFile(settingsPath(channelHandle), 'utf-8'));
  } catch {
    return {};
  }
}

export async function writeChannelSettings(channelHandle: string, changes: ChannelSettings): Promise<ChannelSettings> {
  const next = { ...(await readChannelSettings(channelHandle)), ...changes };
  await fs.mkdir(path.dirname(settingsPath(channelHandle)), { recursive: true });
  await fs.writeFile(settingsPath(channelHandle), JSON.stringify(next, null, 2), 'utf-8');
  return next;
}

const captionlessPath = (channelHandle: string) =>
  path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'captionless.json');
const captionlessWrites = new Map<string, Promise<unknown>>();

/**
 * Vídeos sem legenda do YouTube que ficaram de fora de um pedido só com legendas. Continuam pendentes para
 * o administrador (o Whisper resolve), mas não contam como "falta indexar" para o visitante.
 */
export async function readCaptionless(channelHandle: string): Promise<Set<string>> {
  try {
    return new Set(JSON.parse(await fs.readFile(captionlessPath(channelHandle), 'utf-8')));
  } catch {
    return new Set();
  }
}

export function addCaptionless(channelHandle: string, videoId: string): Promise<unknown> {
  const run = (captionlessWrites.get(channelHandle) ?? Promise.resolve()).then(async () => {
    const ids = await readCaptionless(channelHandle);
    if (ids.has(videoId)) return;
    ids.add(videoId);
    await fs.writeFile(captionlessPath(channelHandle), JSON.stringify([...ids]), 'utf-8');
  });
  captionlessWrites.set(channelHandle, run.catch(() => {}));
  return run;
}

export interface ChannelAuditReport {
  channelHandle: string;
  channelTitle: string;
  totalDiscovered: number;
  totalIndexed: number;
  totalPending: number;
  totalNoSubtitles: number;
  totalChunks: number;
  videos: VideoAuditStatus[];
  /** Lista de vídeos ainda sendo lida no YouTube (canal recém-adicionado) */
  listing?: boolean;
}

// Uma busca da lista de vídeos por canal de cada vez: a interface consulta a cada 5 s e um canal
// novo leva vários segundos para listar; sem isso cada consulta abria outra busca no YouTube
const listFetches = new Map<string, Promise<{ channelTitle: string; videos: VideoMetadata[] }>>();

function fetchChannelList(channelHandle: string, metadataPath: string, maxVideos: number) {
  let task = listFetches.get(channelHandle);
  if (!task) {
    task = (async () => {
      const scraper = new YouTubeScraper();
      const resolved = await throughYouTubeGate(() => scraper.resolveChannelId(channelHandle));
      const { includeLives } = await readChannelSettings(channelHandle);
      const videos = await throughYouTubeGate(() => scraper.fetchChannelVideos(resolved.channelId, maxVideos, { includeLives }));
      await fs.writeFile(
        metadataPath,
        JSON.stringify({ channelTitle: resolved.title, channelId: resolved.channelId, videos }, null, 2),
        'utf-8'
      );
      invalidateChannelList(); // o seletor de canais já mostra o canal novo com nome e foto
      return { channelTitle: resolved.title, videos };
    })().finally(() => listFetches.delete(channelHandle));
    listFetches.set(channelHandle, task);
  }
  return task;
}

export async function auditChannel(
  channelHandle: string,
  options: { refreshChannelList?: boolean; maxVideos?: number; wait?: boolean } = {}
): Promise<ChannelAuditReport> {
  const cleanHandle = channelHandle.replace(/^@/, '');
  const channelDir = path.join(config.dataDir, 'channels', cleanHandle);
  await fs.mkdir(channelDir, { recursive: true });

  const metadataPath = path.join(channelDir, 'metadata.json');
  const scraper = new YouTubeScraper();

  let channelTitle = cleanHandle;
  let allVideos: VideoMetadata[] = [];

  if (!options.refreshChannelList) {
    try {
      const cached = await fs.readFile(metadataPath, 'utf-8');
      const parsed = JSON.parse(cached);
      channelTitle = parsed.channelTitle || cleanHandle;
      allVideos = parsed.videos || [];
    } catch {
      allVideos = [];
    }
  }

  // Sem esperar (interface): canal novo cuja lista ainda está sendo lida responde na hora, vazio.
  // Esperar prendia uma conexão do navegador por pedido e travava a tela até terminar.
  if (allVideos.length === 0 && options.wait === false) {
    fetchChannelList(channelHandle, metadataPath, options.maxVideos ?? 0).catch(() => {});
    return {
      channelHandle,
      channelTitle,
      totalDiscovered: 0,
      totalIndexed: 0,
      totalPending: 0,
      totalNoSubtitles: 0,
      totalChunks: 0,
      videos: [],
      listing: true
    };
  }

  if (allVideos.length === 0 || options.refreshChannelList) {
    const fetched = await fetchChannelList(channelHandle, metadataPath, options.maxVideos ?? 0);
    channelTitle = fetched.channelTitle;
    allVideos = fetched.videos;
  }

  const indexedStats = await vectorStore.getIndexedVideoStats(channelHandle);
  const totalChunks = await vectorStore.getIndexedCount(channelHandle);

  const statuses: VideoAuditStatus[] = [];
  let totalIndexed = 0;
  let totalPending = 0;
  let totalNoSubtitles = 0;

  for (const video of allVideos) {
    const stats = indexedStats.get(video.id);

    if (stats && stats.count > 0) {
      statuses.push({
        videoId: video.id,
        title: video.title,
        url: video.url,
        status: 'indexed',
        chunksCount: stats.count,
        ...(video.isLive ? { isLive: true } : {}),
        source: (await scraper.getTranscriptSource(channelHandle, video.id)) ?? undefined
      });
      totalIndexed++;
    } else if (video.membersOnly) {
      statuses.push({ videoId: video.id, title: video.title, url: video.url, status: 'members_only', chunksCount: 0 });
      totalNoSubtitles++;
    } else {
      const cachedTranscript = await scraper.getCachedTranscript(channelHandle, video.id);
      if (cachedTranscript?.unavailable === 'members_only') {
        statuses.push({ videoId: video.id, title: video.title, url: video.url, status: 'members_only', chunksCount: 0 });
        totalNoSubtitles++;
      } else if (cachedTranscript && cachedTranscript.segments.length === 0) {
        statuses.push({
          videoId: video.id,
          title: video.title,
          url: video.url,
          status: 'no_subtitles',
          chunksCount: 0
        });
        totalNoSubtitles++;
      } else {
        statuses.push({
          videoId: video.id,
          title: video.title,
          url: video.url,
          status: 'pending',
          chunksCount: 0,
          ...(video.isLive ? { isLive: true } : {})
        });
        totalPending++;
      }
    }
  }

  return {
    channelHandle,
    channelTitle,
    totalDiscovered: allVideos.length,
    totalIndexed,
    totalPending,
    totalNoSubtitles,
    totalChunks,
    videos: statuses
  };
}
