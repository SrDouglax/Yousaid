import path from 'node:path';
import fs from 'node:fs/promises';
import * as lancedb from '@lancedb/lancedb';
import { KnowledgeChunk, SearchResult } from '../types.js';
import { config } from '../config.js';

export interface VectorRecord {
  id: string;
  vector: number[];
  text: string;
  videoId: string;
  videoTitle: string;
  channelHandle: string;
  startSeconds: number;
  endSeconds: number;
  url: string;
  publishedAt: string;
  [key: string]: unknown;
}

interface VideoMeta {
  title?: string;
  publishedAt: string;
  viewsText?: string;
  timeAgoText?: string;
  channelIndex?: number;
  durationSeconds?: number;
}

const TABLE = 'knowledge';
const VIDEO_TABLE = 'videos';
// Bônus máximo (em pontos de cosseno) para trechos que contêm as palavras da pergunta
const FTS_BONUS = 0.08;
// Bônus máximo para trechos que contêm a frase da pergunta em sequência (citação quase literal)
const PHRASE_BONUS = 0.3;
const PHRASE_MIN_WORDS = 4;

const words = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Maior sequência de palavras seguidas da pergunta que aparece igual no trecho */
function longestSharedRun(query: string[], text: string[]): number {
  let best = 0;
  let prev = new Array<number>(text.length + 1).fill(0);
  for (let i = 1; i <= query.length; i++) {
    const cur = new Array<number>(text.length + 1).fill(0);
    for (let j = 1; j <= text.length; j++) {
      if (query[i - 1] === text[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}
const SEARCH_COLUMNS = ['id', 'text', 'videoId', 'videoTitle', 'channelHandle', 'startSeconds', 'endSeconds', 'url', 'publishedAt'];

const cleanHandle = (handle: string) => handle.replace(/^@/, '');
const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;

export class VectorStore {
  private dbMap = new Map<string, lancedb.Connection>();
  private metaCache = new Map<string, { mtimeMs: number; videos: Map<string, VideoMeta> }>();
  private ftsReady = new Map<string, Promise<boolean>>();

  private async getConnection(channelHandle: string): Promise<lancedb.Connection> {
    const clean = cleanHandle(channelHandle);
    const existing = this.dbMap.get(clean);
    if (existing) return existing;

    const dbDir = path.join(config.dataDir, 'channels', clean, 'lancedb');
    await fs.mkdir(dbDir, { recursive: true });

    const db = await lancedb.connect(dbDir);
    this.dbMap.set(clean, db);
    return db;
  }

  private async openTable(channelHandle: string): Promise<lancedb.Table | null> {
    const db = await this.getConnection(channelHandle);
    if (!(await db.tableNames()).includes(TABLE)) return null;
    return db.openTable(TABLE);
  }

  /** Metadados dos vídeos (data, views, posição no canal), relidos só quando o metadata.json muda */
  private async getVideoMeta(channelHandle: string): Promise<Map<string, VideoMeta>> {
    const clean = cleanHandle(channelHandle);
    const metaPath = path.join(config.dataDir, 'channels', clean, 'metadata.json');
    try {
      const { mtimeMs } = await fs.stat(metaPath);
      const cached = this.metaCache.get(clean);
      if (cached && cached.mtimeMs === mtimeMs) return cached.videos;

      const parsed = JSON.parse(await fs.readFile(metaPath, 'utf-8'));
      const videos = new Map<string, VideoMeta>();
      if (Array.isArray(parsed.videos)) {
        parsed.videos.forEach((v: any, idx: number) => {
          videos.set(v.id, {
            title: v.title,
            publishedAt: v.publishedAt,
            viewsText: v.viewsText,
            timeAgoText: v.timeAgoText,
            channelIndex: v.channelIndex !== undefined ? v.channelIndex : idx,
            durationSeconds: v.durationSeconds
          });
        });
      }
      this.metaCache.set(clean, { mtimeMs, videos });
      return videos;
    } catch {
      return new Map();
    }
  }

  /** Índice de texto (BM25) para a busca por palavra exata; criado uma vez por canal */
  private ensureFtsIndex(channelHandle: string, table: lancedb.Table): Promise<boolean> {
    const clean = cleanHandle(channelHandle);
    let ready = this.ftsReady.get(clean);
    if (!ready) {
      ready = (async () => {
        const indices = await table.listIndices();
        if (indices.some((idx) => idx.indexType === 'FTS' && idx.columns.includes('text'))) return true;
        await table.createIndex('text', {
          config: lancedb.Index.fts({
            language: 'Portuguese',
            stem: true,
            removeStopWords: true,
            asciiFolding: true,
            lowercase: true,
            withPosition: false
          })
        });
        return true;
      })().catch(() => {
        this.ftsReady.delete(clean);
        return false;
      });
      this.ftsReady.set(clean, ready);
    }
    return ready;
  }

  private toSearchResult(row: any, meta: Map<string, VideoMeta>, score: number): SearchResult {
    const vMeta = meta.get(row.videoId);
    return {
      id: row.id,
      text: row.text,
      videoId: row.videoId,
      videoTitle: vMeta?.title || row.videoTitle,
      channelHandle: row.channelHandle,
      startSeconds: Number(row.startSeconds),
      endSeconds: Number(row.endSeconds),
      url: row.url,
      publishedAt: vMeta?.publishedAt || row.publishedAt,
      viewsText: vMeta?.viewsText,
      timeAgoText: vMeta?.timeAgoText,
      channelIndex: vMeta?.channelIndex,
      durationSeconds: vMeta?.durationSeconds,
      score
    };
  }

  async saveChunks(channelHandle: string, chunks: KnowledgeChunk[], vectors: number[][]): Promise<void> {
    if (chunks.length === 0) return;

    const db = await this.getConnection(channelHandle);
    const records: VectorRecord[] = chunks.map((c, i) => ({
      id: c.id,
      vector: vectors[i],
      text: c.text,
      videoId: c.videoId,
      videoTitle: c.videoTitle,
      channelHandle: c.channelHandle,
      startSeconds: c.startSeconds,
      endSeconds: c.endSeconds,
      url: c.url,
      publishedAt: c.publishedAt
    }));

    if ((await db.tableNames()).includes(TABLE)) {
      const table = await db.openTable(TABLE);
      await table.add(records);
    } else {
      await db.createTable(TABLE, records);
    }
  }

  /** Busca vetorial com várias versões da pergunta: cada trecho fica com o melhor cosseno entre elas */
  private async vectorRows(
    table: lancedb.Table,
    vectors: number[][],
    limit: number,
    where?: string
  ): Promise<Map<string, { row: any; score: number }>> {
    const lists = await Promise.all(
      vectors.map((v) => {
        let q = table.vectorSearch(v).distanceType('cosine');
        if (where) q = q.where(where);
        return q.select(SEARCH_COLUMNS).limit(limit).toArray();
      })
    );
    const best = new Map<string, { row: any; score: number }>();
    for (const rows of lists) {
      for (const r of rows as any[]) {
        const score = 1 - Number(r._distance ?? 0);
        const entry = best.get(r.id);
        if (!entry || score > entry.score) best.set(r.id, { row: r, score });
      }
    }
    return best;
  }

  /**
   * Busca híbrida: similaridade de significado (vetor) + palavra exata (BM25).
   * `vectors` pode trazer várias versões da pergunta; `text` é o texto para a busca por palavra.
   */
  async search(
    channelHandle: string,
    vectors: number[] | number[][],
    limit = 5,
    text?: string
  ): Promise<SearchResult[]> {
    const table = await this.openTable(channelHandle);
    if (!table) return [];
    const list = (Array.isArray(vectors[0]) ? vectors : [vectors]) as number[][];

    const ftsPromise = text?.trim()
      ? this.ensureFtsIndex(channelHandle, table).then((ok) =>
          ok
            ? table
                .query()
                .fullTextSearch(text)
                .select([...SEARCH_COLUMNS, '_score'])
                .limit(limit)
                .toArray()
                .catch(() => [])
            : []
        )
      : Promise.resolve([]);

    const [merged, ftsRows, meta] = await Promise.all([
      this.vectorRows(table, list, limit),
      ftsPromise,
      this.getVideoMeta(channelHandle)
    ]);

    // Achados só pela palavra exata não têm distância: partem do pior cosseno achado.
    // Quem contém as palavras da pergunta ganha um bônus proporcional à posição no BM25.
    const scores = [...merged.values()].map((e) => e.score);
    const floor = scores.length ? Math.min(...scores) : 0.5;
    ftsRows.forEach((r: any, rank: number) => {
      const bonus = FTS_BONUS * (1 - rank / ftsRows.length);
      const entry = merged.get(r.id);
      if (entry) entry.score += bonus;
      else merged.set(r.id, { row: r, score: floor + bonus });
    });

    // Frase buscada quase literal: BM25 e vetor tratam as palavras soltas, e num trecho longo
    // a frase pesa pouco; aqui quem tem várias palavras seguidas da pergunta sobe bastante
    const queryWords = text ? words(text) : [];
    if (queryWords.length >= PHRASE_MIN_WORDS) {
      for (const entry of merged.values()) {
        const run = longestSharedRun(queryWords, words(String(entry.row.text ?? '')));
        if (run >= PHRASE_MIN_WORDS) entry.score += PHRASE_BONUS * Math.min(1, run / Math.min(queryWords.length, 12));
      }
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, score }) => this.toSearchResult(row, meta, Number(score.toFixed(4))));
  }

  /** Melhores trechos de cada vídeo informado (até `perVideo`), pelos vetores da pergunta */
  async searchWithinVideos(
    channelHandle: string,
    vectors: number[] | number[][],
    videoIds: string[],
    perVideo = 1
  ): Promise<Map<string, SearchResult[]>> {
    const best = new Map<string, SearchResult[]>();
    const table = await this.openTable(channelHandle);
    if (!table || videoIds.length === 0) return best;
    const list = (Array.isArray(vectors[0]) ? vectors : [vectors]) as number[][];

    const [rows, meta] = await Promise.all([
      this.vectorRows(table, list, videoIds.length * 6, `videoId IN (${videoIds.map(sqlString).join(', ')})`),
      this.getVideoMeta(channelHandle)
    ]);
    for (const { row, score } of [...rows.values()].sort((a, b) => b.score - a.score)) {
      const picked = best.get(row.videoId) ?? [];
      if (picked.length >= perVideo) continue;
      picked.push(this.toSearchResult(row, meta, Number(score.toFixed(4))));
      best.set(row.videoId, picked);
    }
    return best;
  }

  /** Vetores de título + descrição por vídeo (tabela `videos`): acha o vídeo certo mesmo quando a fala é vaga */
  async getVideoIndexTexts(channelHandle: string): Promise<Map<string, string>> {
    const db = await this.getConnection(channelHandle);
    if (!(await db.tableNames()).includes(VIDEO_TABLE)) return new Map();
    const rows = await (await db.openTable(VIDEO_TABLE)).query().select(['id', 'text']).toArray();
    return new Map(rows.map((r: any) => [String(r.id), String(r.text)]));
  }

  async upsertVideoVectors(channelHandle: string, rows: Array<{ id: string; text: string; vector: number[] }>) {
    if (rows.length === 0) return;
    const db = await this.getConnection(channelHandle);
    if (!(await db.tableNames()).includes(VIDEO_TABLE)) {
      await db.createTable(VIDEO_TABLE, rows);
      return;
    }
    const table = await db.openTable(VIDEO_TABLE);
    await table.delete(`id IN (${rows.map((r) => sqlString(r.id)).join(', ')})`);
    await table.add(rows);
  }

  async searchVideos(channelHandle: string, vectors: number[][], limit: number): Promise<Array<{ videoId: string; score: number }>> {
    const db = await this.getConnection(channelHandle);
    if (!(await db.tableNames()).includes(VIDEO_TABLE)) return [];
    const table = await db.openTable(VIDEO_TABLE);
    const lists = await Promise.all(
      vectors.map((v) => table.vectorSearch(v).distanceType('cosine').select(['id']).limit(limit).toArray())
    );
    const best = new Map<string, number>();
    for (const rows of lists) {
      for (const r of rows as any[]) {
        const score = 1 - Number(r._distance ?? 0);
        best.set(String(r.id), Math.max(best.get(String(r.id)) ?? 0, score));
      }
    }
    return [...best.entries()]
      .map(([videoId, score]) => ({ videoId, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Junta os fragmentos criados a cada vídeo gravado, atualiza o índice de texto
   * e apaga versões antigas. Sem isso a busca fica mais lenta a cada vídeo indexado.
   */
  async optimize(channelHandle: string): Promise<void> {
    const table = await this.openTable(channelHandle);
    if (!table) return;
    await this.ensureFtsIndex(channelHandle, table);
    await table.optimize({ cleanupOlderThan: new Date(Date.now() - 60_000) });
  }

  async getIndexedCount(channelHandle: string): Promise<number> {
    try {
      const table = await this.openTable(channelHandle);
      return table ? await table.countRows() : 0;
    } catch {
      return 0;
    }
  }

  async getIndexedVideoStats(channelHandle: string): Promise<Map<string, { title: string; count: number }>> {
    const stats = new Map<string, { title: string; count: number }>();
    try {
      const table = await this.openTable(channelHandle);
      if (!table) return stats;
      const [rows, meta] = await Promise.all([
        table.query().select(['videoId', 'videoTitle']).toArray(),
        this.getVideoMeta(channelHandle)
      ]);

      for (const row of rows) {
        const id = String(row.videoId);
        const existing = stats.get(id);
        if (existing) existing.count += 1;
        else stats.set(id, { title: meta.get(id)?.title || String(row.videoTitle), count: 1 });
      }
      return stats;
    } catch {
      return stats;
    }
  }

  /** Fala de todos os trechos do canal (sem vetores), para contagens no catálogo */
  async getAllChunkTexts(channelHandle: string): Promise<Array<{ videoId: string; text: string; startSeconds: number }>> {
    try {
      const table = await this.openTable(channelHandle);
      if (!table) return [];
      const rows = await table.query().select(['videoId', 'text', 'startSeconds']).toArray();
      return rows.map((r: any) => ({ videoId: String(r.videoId), text: String(r.text), startSeconds: Number(r.startSeconds) }));
    } catch {
      return [];
    }
  }

  async getVideoChunks(channelHandle: string, videoId: string): Promise<KnowledgeChunk[]> {
    try {
      const table = await this.openTable(channelHandle);
      if (!table) return [];
      const [rows, meta] = await Promise.all([
        table.query().where(`videoId = ${sqlString(videoId)}`).select(SEARCH_COLUMNS).toArray(),
        this.getVideoMeta(channelHandle)
      ]);
      const title = meta.get(videoId)?.title;

      return rows
        .map((r: any) => ({
          id: r.id,
          text: r.text,
          videoId: r.videoId,
          videoTitle: title || r.videoTitle,
          channelHandle: r.channelHandle,
          startSeconds: Number(r.startSeconds),
          endSeconds: Number(r.endSeconds),
          url: r.url,
          publishedAt: r.publishedAt
        }))
        .sort((a, b) => a.startSeconds - b.startSeconds);
    } catch {
      return [];
    }
  }
}

export const vectorStore = new VectorStore();
