import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { YouTubeScraper, readTranscriptFile, type VideoDetails } from './scraper.js';
import { vectorStore } from './vector-store.js';
import { throughYouTubeGate } from './youtube-gate.js';
import type { TranscriptSource } from '../types.js';

export interface VideoInfo extends Partial<VideoDetails> {
  videoId: string;
  title: string;
  timeAgoText?: string;
  viewsText?: string;
  /** Posição na ordem de publicação do canal (1 = mais recente) e total de vídeos */
  position: number | null;
  channelVideos: number;
  indexedChunks: number;
  source: TranscriptSource | null;
}

export interface DetailsProgress {
  running: boolean;
  done: number;
  total: number;
}

const scraper = new YouTubeScraper();
const inFlight = new Map<string, Promise<VideoDetails | null>>();
const FETCH_CONCURRENCY = 4;

const channelDir = (channelHandle: string) => path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''));

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/**
 * Cache em memória de video-info.json por canal, gravado com atraso curto:
 * buscas em paralelo não sobrescrevem umas às outras (antes cada uma relia e regravava o arquivo)
 */
class DetailsCache {
  private data = new Map<string, Record<string, VideoDetails>>();
  private loading = new Map<string, Promise<Record<string, VideoDetails>>>();
  private flushTimers = new Map<string, NodeJS.Timeout>();

  private file(channelHandle: string) {
    return path.join(channelDir(channelHandle), 'video-info.json');
  }

  async get(channelHandle: string): Promise<Record<string, VideoDetails>> {
    const cached = this.data.get(channelHandle);
    if (cached) return cached;
    if (!this.loading.has(channelHandle)) {
      this.loading.set(
        channelHandle,
        readJson<Record<string, VideoDetails>>(this.file(channelHandle)).then((loaded) => {
          const record = loaded ?? {};
          this.data.set(channelHandle, record);
          return record;
        })
      );
    }
    return this.loading.get(channelHandle)!;
  }

  async set(channelHandle: string, videoId: string, details: VideoDetails) {
    const record = await this.get(channelHandle);
    record[videoId] = details;
    clearTimeout(this.flushTimers.get(channelHandle));
    this.flushTimers.set(
      channelHandle,
      setTimeout(() => {
        const tmp = `${this.file(channelHandle)}.tmp`;
        fs.writeFile(tmp, JSON.stringify(record), 'utf-8')
          .then(() => fs.rename(tmp, this.file(channelHandle)))
          .catch(() => {});
      }, 1500)
    );
  }
}

const detailsCache = new DetailsCache();

/** Detalhes do YouTube com cache em disco (video-info.json): cada vídeo é buscado uma vez */
async function getDetails(channelHandle: string, videoId: string): Promise<VideoDetails | null> {
  const cached = (await detailsCache.get(channelHandle))[videoId];
  if (cached) return cached;

  const key = `${channelHandle}:${videoId}`;
  if (!inFlight.has(key)) {
    const task = throughYouTubeGate(() => scraper.getVideoDetails(videoId))
      .then(async (details) => {
        await detailsCache.set(channelHandle, videoId, details);
        return details;
      })
      .catch(() => null)
      .finally(() => inFlight.delete(key));
    inFlight.set(key, task);
  }
  return inFlight.get(key)!;
}

/** Detalhes já salvos de todos os vídeos do canal (sem buscar no YouTube) */
export function getCachedDetails(channelHandle: string): Promise<Record<string, VideoDetails>> {
  return detailsCache.get(channelHandle);
}

const progress = new Map<string, DetailsProgress>();

/**
 * Busca em segundo plano os detalhes (data exata, duração, views) de todos os vídeos do canal que ainda
 * não estão no cache. As estatísticas ao longo do tempo dependem da data exata.
 */
export async function ensureAllVideoDetails(channelHandle: string): Promise<DetailsProgress> {
  const current = progress.get(channelHandle);
  if (current?.running) return current;

  const meta = await readJson<{ videos?: Array<{ id: string }> }>(path.join(channelDir(channelHandle), 'metadata.json'));
  const ids = (meta?.videos ?? []).map((v) => v.id);
  const cache = await detailsCache.get(channelHandle);
  const missing = ids.filter((id) => !cache[id]);
  const state: DetailsProgress = { running: missing.length > 0, done: ids.length - missing.length, total: ids.length };
  progress.set(channelHandle, state);
  if (missing.length === 0) return state;

  const queue = [...missing];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      await getDetails(channelHandle, id);
      state.done += 1;
    }
  };
  Promise.all(Array.from({ length: FETCH_CONCURRENCY }, worker)).finally(() => {
    state.running = false;
  });
  return state;
}

export async function getVideoInfo(channelHandle: string, videoId: string): Promise<VideoInfo> {
  const dir = channelDir(channelHandle);
  const [meta, transcript, chunks, details] = await Promise.all([
    readJson<{ videos?: Array<{ id: string; title: string; timeAgoText?: string; viewsText?: string }> }>(
      path.join(dir, 'metadata.json')
    ),
    readTranscriptFile(path.join(dir, 'transcripts'), videoId) as Promise<{ source?: TranscriptSource } | null>,
    vectorStore.getVideoChunks(channelHandle, videoId),
    getDetails(channelHandle, videoId)
  ]);
  const videos = meta?.videos ?? [];
  const index = videos.findIndex((v) => v.id === videoId);
  const listed = index >= 0 ? videos[index] : undefined;

  return {
    ...(details ?? {}),
    videoId,
    title: details?.title || listed?.title || chunks[0]?.videoTitle || videoId,
    timeAgoText: listed?.timeAgoText,
    viewsText: listed?.viewsText,
    position: index >= 0 ? index + 1 : null,
    channelVideos: videos.length,
    indexedChunks: chunks.length,
    source: transcript ? transcript.source ?? 'captions' : null
  };
}
