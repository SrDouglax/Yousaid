import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { embedder } from './embedder.js';
import { vectorStore } from './vector-store.js';
import { SearchResult } from '../types.js';

export interface Point3D {
  id: string;
  videoId: string;
  videoTitle: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
  x: number;
  y: number;
  z: number;
  /** 0 = vídeo mais antigo do canal, 1 = mais recente (pela ordem de publicação) */
  recency?: number;
  /** Data relativa da publicação ("2d ago") */
  timeAgo?: string;
}

export interface Space3DData {
  count: number;
  mins?: number[];
  ranges?: number[];
  points: Point3D[];
}

export interface Match3D extends SearchResult {
  x: number;
  y: number;
  z: number;
  distance3D: number;
}

/** Nuvem da busca: [id, peso 0–1] dos pontos mais relevantes (não só os primeiros resultados) */
export type SearchCloud = Array<[string, number]>;

export const CLOUD_SIZE = 400;

/** Relevância relativa: o mais parecido vale 1, o último da nuvem ~0, com curva que realça o topo */
export function cloudWeights(scored: Array<{ id: string; score: number }>): SearchCloud {
  if (scored.length === 0) return [];
  const top = scored[0].score;
  const floor = scored[scored.length - 1].score;
  const span = Math.max(1e-6, top - floor);
  return scored.map(({ id, score }) => [id, Number(Math.pow(Math.max(0, (score - floor) / span), 1.5).toFixed(3))]);
}

export interface Search3DResult {
  cloud: SearchCloud;
  query: string;
  query3D: [number, number, number];
  centroid3D: [number, number, number];
  embedLatencyMs: number;
  searchLatencyMs: number;
  totalPoints: number;
  matches: Match3D[];
  spatialMatches: Match3D[];
}

interface RecencyInfo {
  recency: number;
  timeAgo?: string;
  /** Título atual (metadata.json), que pode ser mais novo que o gravado nos trechos */
  videoTitle?: string;
}

class Rag3DService {
  private recencyCache = new Map<string, { mtimeMs: number; byVideo: Map<string, RecencyInfo> }>();

  /** Posição de cada vídeo na ordem de publicação do canal (metadata.json vem do mais novo ao mais antigo) */
  private async getRecency(channelHandle: string): Promise<Map<string, RecencyInfo>> {
    const clean = this.getCleanHandle(channelHandle);
    const metaPath = path.join(config.dataDir, 'channels', clean, 'metadata.json');
    try {
      const { mtimeMs } = await fs.stat(metaPath);
      const cached = this.recencyCache.get(clean);
      if (cached && cached.mtimeMs === mtimeMs) return cached.byVideo;
      const videos: Array<{ id: string; title?: string; timeAgoText?: string }> =
        JSON.parse(await fs.readFile(metaPath, 'utf-8')).videos ?? [];
      const last = Math.max(1, videos.length - 1);
      const byVideo = new Map(
        videos.map((v, i) => [v.id, { recency: 1 - i / last, timeAgo: v.timeAgoText, videoTitle: v.title }])
      );
      this.recencyCache.set(clean, { mtimeMs, byVideo });
      return byVideo;
    } catch {
      return new Map();
    }
  }

  /** Acrescenta recência e data relativa a cada ponto (trecho ou vídeo) */
  async withRecency<T extends { videoId: string }>(channelHandle: string, points: T[]): Promise<Array<T & Partial<RecencyInfo>>> {
    const byVideo = await this.getRecency(channelHandle);
    return points.map((p) => {
      const info = byVideo.get(p.videoId);
      if (!info) return p;
      return {
        ...p,
        recency: Number(info.recency.toFixed(4)),
        timeAgo: info.timeAgo,
        ...(info.videoTitle ? { videoTitle: info.videoTitle } : {})
      };
    });
  }

  private cache = new Map<string, { data: Space3DData; mtimeMs: number }>();
  private pointsMap = new Map<string, Map<string, Point3D>>();

  private getCleanHandle(handle: string): string {
    return handle.replace(/^@/, '');
  }

  clearCache() {
    this.cache.clear();
    this.pointsMap.clear();
  }

  /**
   * Projeta os blocos recém-indexados no espaço 3D (UMAP no py-embedder)
   * e invalida o cache.
   */
  async syncSpace(channelHandle: string): Promise<{ added: number; projected?: number; skipped?: string }> {
    const res = await fetch('http://127.0.0.1:8000/space/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: channelHandle })
    });
    if (!res.ok) throw new Error(`sync HTTP ${res.status}`);
    const result = (await res.json()) as { added: number; projected?: number; skipped?: string };
    if (result.added > 0) this.clearCache();
    return result;
  }

  async get3DSpace(channelHandle: string, forceReload = false): Promise<Space3DData> {
    const clean = this.getCleanHandle(channelHandle);
    const filePath = path.join(config.dataDir, 'channels', clean, 'vector_space_3d.json');
    const exists = () => fs.access(filePath).then(() => true, () => false);
    if (!(await exists())) {
      // Canal novo: o py-embedder treina o UMAP na primeira chamada
      await this.syncSpace(channelHandle).catch(() => null);
      if (!(await exists())) return { count: 0, points: [] };
    }

    // Reaproveita o cache enquanto o arquivo não mudar (a sincronização o reescreve)
    const { mtimeMs } = await fs.stat(filePath);
    const cached = this.cache.get(clean);
    if (!forceReload && cached && cached.mtimeMs === mtimeMs) return cached.data;

    const data: Space3DData = JSON.parse(await fs.readFile(filePath, 'utf-8'));
    this.cache.set(clean, { data, mtimeMs });
    this.pointsMap.set(clean, new Map(data.points.map((p) => [p.id, p])));
    return data;
  }

  async projectVectorTo3D(channelHandle: string, vector: number[]): Promise<[number, number, number]> {
    try {
      const res = await fetch('http://127.0.0.1:8000/project-3d', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: channelHandle, vector })
      });
      if (res.ok) {
        const data = (await res.json()) as { x: number; y: number; z: number };
        if (typeof data.x === 'number') return [data.x, data.y, data.z];
      }
    } catch {}
    return [0, 0, 0];
  }

  async search3D(
    channelHandle: string,
    query: string,
    topK = 8
  ): Promise<Search3DResult> {
    const space = await this.get3DSpace(channelHandle);
    const pointLookup = this.pointsMap.get(this.getCleanHandle(channelHandle)) || new Map<string, Point3D>();

    const startEmbed = performance.now();
    const queryVector = await embedder.embedQuery(query);
    const embedLatencyMs = Math.round(performance.now() - startEmbed);

    const query3D = await this.projectVectorTo3D(channelHandle, queryVector);

    const startSearch = performance.now();
    // Uma busca só: as primeiras viram os resultados; as ~400 formam a nuvem da busca no espaço
    const rawMatches = await vectorStore.search(channelHandle, queryVector, CLOUD_SIZE, query);
    const searchLatencyMs = Math.round(performance.now() - startSearch);

    const matches: Match3D[] = [];

    for (const m of rawMatches) {
      const p = pointLookup.get(m.id);
      if (!p) continue;

      const dx = p.x - query3D[0];
      const dy = p.y - query3D[1];
      const dz = p.z - query3D[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

      matches.push({
        ...m,
        x: p.x,
        y: p.y,
        z: p.z,
        distance3D: Number(dist.toFixed(2))
      });

      if (matches.length >= topK) break;
    }

    let sumX = 0, sumY = 0, sumZ = 0;
    matches.forEach((m) => {
      sumX += m.x;
      sumY += m.y;
      sumZ += m.z;
    });
    const matchCount = matches.length || 1;
    const centroid3D: [number, number, number] = [
      Number((sumX / matchCount).toFixed(2)),
      Number((sumY / matchCount).toFixed(2)),
      Number((sumZ / matchCount).toFixed(2))
    ];

    const spatialSorted = space.points.map((p) => {
      const dx = p.x - query3D[0];
      const dy = p.y - query3D[1];
      const dz = p.z - query3D[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      return {
        id: p.id,
        channelHandle,
        videoId: p.videoId,
        videoTitle: p.videoTitle,
        publishedAt: '',
        startSeconds: p.startSeconds,
        endSeconds: p.endSeconds,
        text: p.text,
        url: `https://youtu.be/${p.videoId}?t=${p.startSeconds}`,
        score: Math.max(0, 1 - dist / 120),
        x: p.x,
        y: p.y,
        z: p.z,
        distance3D: Number(dist.toFixed(2))
      };
    }).sort((a, b) => a.distance3D - b.distance3D);

    const spatialMatches = spatialSorted.slice(0, topK);

    return {
      cloud: cloudWeights(rawMatches.filter((m) => pointLookup.has(m.id))),
      query,
      query3D,
      centroid3D,
      embedLatencyMs,
      searchLatencyMs,
      totalPoints: space.count,
      matches,
      spatialMatches
    };
  }
}

export const rag3DService = new Rag3DService();
