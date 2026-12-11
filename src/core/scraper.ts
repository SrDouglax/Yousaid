import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { Innertube } from 'youtubei.js';
import { YoutubeTranscript } from 'youtube-transcript';
import { VideoMetadata, RawTranscriptSegment, VideoTranscriptData, TranscriptSource } from '../types.js';
import { config } from '../config.js';

export interface TranscribeProgress {
  durationSec: number | null;
  processedSec: number;
  newSegments: RawTranscriptSegment[];
}

export interface VideoDetails {
  title: string;
  description: string;
  durationSeconds: number;
  viewCount: number | null;
  publishDate: string | null;
  category: string | null;
}

import { isRateLimit } from './youtube-gate.js';
export { isRateLimit };

/** O YouTube limitou os pedidos deste IP (429 / "confirme que não é um robô"): é temporário */
export class RateLimitError extends Error {}

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

/**
 * Transcrições ficam em <id>.json.gz (texto comprime ~6×). Arquivos .json antigos continuam legíveis.
 */
export async function readTranscriptFile(dir: string, videoId: string): Promise<VideoTranscriptData | null> {
  try {
    return JSON.parse((await gunzip(await fs.readFile(path.join(dir, `${videoId}.json.gz`)))).toString('utf-8'));
  } catch {
    try {
      return JSON.parse(await fs.readFile(path.join(dir, `${videoId}.json`), 'utf-8'));
    } catch {
      return null;
    }
  }
}

/** IDs dos vídeos com transcrição salva na pasta (nos dois formatos) */
export async function listTranscriptIds(dir: string): Promise<string[]> {
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  return [...new Set(files.filter((f) => /\.json(\.gz)?$/.test(f)).map((f) => f.replace(/\.json(\.gz)?$/, '')))];
}

export interface ChannelSearchResult {
  channelId: string;
  title: string;
  handle: string | null;
  avatar: string | null;
  subscribers: string | null;
  description: string;
}

export interface ChannelProfile {
  avatar: string | null;
  subscribers: string | null;
  /** "1,3 mil vídeos" */
  videos?: string | null;
  handle?: string | null;
  title?: string;
  description: string;
  fetchedAt: string;
}

export class YouTubeScraper {
  private yt: Innertube | null = null;

  async init(): Promise<Innertube> {
    if (!this.yt) {
      // Em português: sem isso o YouTube devolve títulos traduzidos automaticamente para o inglês
      this.yt = await Innertube.create({ lang: 'pt', location: 'BR' });
    }
    return this.yt;
  }

  async resolveChannelId(handleOrUrl: string): Promise<{ channelId: string; title: string }> {
    const yt = await this.init();
    const cleanHandle = handleOrUrl.startsWith('@')
      ? handleOrUrl
      : `@${handleOrUrl.replace(/^https?:\/\/(www\.)?youtube\.com\//, '')}`;
    const url = `https://www.youtube.com/${cleanHandle}`;

    const resolved = await yt.resolveURL(url);
    const browseId = (resolved.payload as any)?.browseId;
    if (!browseId) {
      throw new Error(`Não foi possível resolver o ID do canal para: ${handleOrUrl}`);
    }

    const channel = await yt.getChannel(browseId);
    const title =
      (channel.header as any)?.author?.name ||
      (channel.metadata as any)?.title ||
      cleanHandle;

    return { channelId: browseId, title };
  }

  /** Busca canais no YouTube pelo nome (para indexar um canal sem saber o @ exato) */
  async searchChannels(query: string): Promise<ChannelSearchResult[]> {
    const yt = await this.init();
    const results: any = await yt.search(query, { type: 'channel' });
    return ((results.channels ?? results.results ?? []) as any[])
      .filter((c) => c.type === 'Channel' && c.author?.id)
      .slice(0, 12)
      .map((c) => {
        // O YouTube troca os campos de lugar: o @ às vezes vem em subscriber_count e os inscritos em video_count
        const texts = [c.subscriber_count, c.video_count, c.short_byline, c.long_byline]
          .map((t) => String(t?.toString?.() ?? '').trim())
          .filter(Boolean);
        const fromUrl = String(c.author.url ?? '').match(/\/(@[^/?#]+)/)?.[1];
        const handle = fromUrl ?? texts.find((t) => t.startsWith('@')) ?? null;
        const thumb: string | undefined = [...(c.author.thumbnails ?? [])].sort((a: any, b: any) => a.width - b.width)[0]?.url;
        return {
          channelId: String(c.author.id),
          title: String(c.author.name ?? ''),
          handle: handle ? decodeURIComponent(handle) : null,
          avatar: thumb ? (thumb.startsWith('//') ? `https:${thumb}` : thumb) : null,
          subscribers: texts.find((t) => /inscrit|subscri/i.test(t)) ?? null,
          description: String(c.description_snippet?.toString?.() ?? '')
            .replace(/^N\/A$/, '')
            .slice(0, 160)
        };
      });
  }

  /** Foto, inscritos e descrição do canal (para o seletor de canais) */
  async getChannelProfile(channelId: string): Promise<ChannelProfile> {
    const yt = await this.init();
    const channel = await yt.getChannel(channelId);
    const header = channel.header as any;
    const avatars: Array<{ url: string; width: number }> =
      header?.content?.image?.avatar?.image ?? (channel.metadata as any)?.avatar ?? [];
    // A menor com pelo menos 72 px: nítida em telas densas e leve
    const avatar = [...avatars].sort((a, b) => a.width - b.width).find((a) => a.width >= 72) ?? avatars[0];
    const parts: string[] = (header?.content?.metadata?.metadata_rows ?? []).flatMap((row: any) =>
      (row.metadata_parts ?? []).map((p: any) => String(p.text?.text ?? ''))
    );
    return {
      avatar: avatar?.url ?? null,
      subscribers: parts.find((t) => /inscrit|subscri/i.test(t)) ?? null,
      videos: parts.find((t) => /v[ií]deo/i.test(t)) ?? null,
      handle: parts.find((t) => t.startsWith('@')) ?? null,
      title: String(header?.content?.title?.text?.toString?.() ?? (channel.metadata as any)?.title ?? ''),
      description: String((channel.metadata as any)?.description ?? '').slice(0, 600),
      fetchedAt: new Date().toISOString()
    };
  }

  /** "há 3 anos", "há 2 semanas" (ou "3y ago", "2w ago") → data aproximada */
  parseRelativeTime(text: string): string {
    if (!text) return new Date().toISOString();
    // Abreviações do YouTube em português ("há 2 sem.", "há 3 min") vêm antes das letras soltas do inglês:
    // senão o "s" de "sem." virava segundos
    const match = text.match(/(\d+)\s*(segundos?|seg|minutos?|min|horas?|dias?|semanas?|sem|m[eê]s|meses|anos?|mo|m|s|h|d|w|y)(?![a-zà-ú])/i);
    if (!match) return new Date().toISOString();
    const count = parseInt(match[1], 10);
    const raw = match[2].toLowerCase();
    const unit = /^seg/.test(raw)
      ? 's'
      : /^min/.test(raw)
        ? 'm'
        : /^hora/.test(raw)
          ? 'h'
          : /^dia/.test(raw)
            ? 'd'
            : /^sem/.test(raw)
              ? 'w'
              : /^m[eê]s|^meses/.test(raw)
                ? 'mo'
                : /^ano/.test(raw)
                  ? 'y'
                  : raw;
    const msMap: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
      w: 7 * 24 * 60 * 60 * 1000,
      mo: 30 * 24 * 60 * 60 * 1000,
      y: 365 * 24 * 60 * 60 * 1000
    };
    const offset = (msMap[unit] || 0) * count;
    return new Date(Date.now() - offset).toISOString();
  }

  /** Detalhes de um vídeo que a listagem do canal não traz (data exata, duração, descrição, views) */
  async getVideoDetails(videoId: string): Promise<VideoDetails> {
    const yt = await this.init();
    const info: any = await yt.getBasicInfo(videoId);
    const basic = info.basic_info ?? {};
    const microformat = info.page?.[0]?.microformat;
    return {
      title: basic.title ?? '',
      description: basic.short_description ?? '',
      durationSeconds: Number(basic.duration) || 0,
      viewCount: typeof basic.view_count === 'number' ? basic.view_count : null,
      publishDate: microformat?.publish_date ?? null,
      category: basic.category ?? null
    };
  }

  /**
   * Vídeos do canal (aba "Vídeos") e, com `includeLives`, as transmissões já encerradas (aba "Ao vivo"),
   * juntos do mais novo para o mais antigo. Lives acontecendo agora ou agendadas ficam de fora.
   */
  async fetchChannelVideos(channelId: string, limit = 0, options: { includeLives?: boolean } = {}): Promise<VideoMetadata[]> {
    const yt = await this.init();
    const channel = await yt.getChannel(channelId);
    const videos = await this.readTab(await channel.getVideos(), limit, false);
    if (!options.includeLives) return videos;
    const lives = await this.readTab(await channel.getLiveStreams().catch(() => null), limit, true);
    const seen = new Set(videos.map((v) => v.id));
    const merged = [...videos, ...lives.filter((v) => !seen.has(v.id))].sort(
      (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
    );
    return limit > 0 && limit < 9999 ? merged.slice(0, limit) : merged;
  }

  private async readTab(tab: any, limit: number, lives: boolean): Promise<VideoMetadata[]> {
    const results: VideoMetadata[] = [];
    const isUnlimited = limit <= 0 || limit >= 9999;

    while (tab && (isUnlimited || results.length < limit)) {
      for (const item of tab.videos ?? []) {
        const lockup = item as any;
        const id = lockup.content_id;
        const title =
          lockup.metadata?.title?.text || lockup.metadata?.title || 'Sem título';
        if (!id || typeof id !== 'string') continue;

        const parts = lockup.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts || [];
        // Vídeo só para membros vem sem visualizações: a única parte é a data
        const rows = lockup.metadata?.metadata?.metadata_rows || [];
        const membersOnly = rows.some((r: any) => (r.badges || []).some((b: any) => b.style === 'BADGE_MEMBERS_ONLY'));
        const viewsText = parts.length > 1 ? parts[0]?.text?.text || '' : '';
        // Live: "Transmitido há 2 dias" vira "há 2 dias", como nos vídeos
        const timeAgoText = ((parts.length > 1 ? parts[1] : parts[0])?.text?.text || '').replace(/^transmitid[oa]\s+/i, '');
        // Live no ar agora ou agendada ainda não tem data de encerramento (nem legenda)
        if (lives && !/\d/.test(timeAgoText)) continue;
        const publishedAt = this.parseRelativeTime(timeAgoText);

        results.push({
          id,
          title,
          description: viewsText ? `Views: ${viewsText} • Publicado: ${timeAgoText}` : '',
          durationSeconds: 0,
          publishedAt,
          url: `https://youtu.be/${id}`,
          viewsText,
          timeAgoText,
          ...(membersOnly ? { membersOnly: true } : {}),
          ...(lives ? { isLive: true } : {})
        });

        if (!isUnlimited && results.length >= limit) break;
      }

      if ((isUnlimited || results.length < limit) && tab.has_continuation) {
        tab = await tab.getContinuation();
      } else {
        break;
      }
    }

    return results;
  }

  async fetchTranscript(videoId: string): Promise<RawTranscriptSegment[]> {
    try {
      const items = await YoutubeTranscript.fetchTranscript(videoId, { lang: 'pt' });
      return items.map((it) => ({
        text: it.text,
        startMs: Math.round(it.offset),
        durationMs: Math.round(it.duration)
      }));
    } catch (err) {
      // Bloqueio não é "sem legenda": sobe o erro para a fila esperar e tentar de novo
      if (isRateLimit((err as Error).message)) throw new RateLimitError((err as Error).message);
      try {
        const items = await YoutubeTranscript.fetchTranscript(videoId);
        return items.map((it) => ({
          text: it.text,
          startMs: Math.round(it.offset),
          durationMs: Math.round(it.duration)
        }));
      } catch (err2) {
        if (isRateLimit((err2 as Error).message)) throw new RateLimitError((err2 as Error).message);
        return [];
      }
    }
  }

  /**
   * Fallback para vídeos sem legenda: o py-embedder baixa o áudio (yt-dlp) e transcreve com Whisper na GPU,
   * emitindo NDJSON bloco a bloco. `onProgress` recebe os trechos conforme ficam prontos.
   * Usa node:http porque o fetch nativo aborta respostas que demoram mais de 5 min (vídeos longos).
   */
  transcribeAudio(
    videoId: string,
    onProgress?: (update: TranscribeProgress) => void
  ): Promise<{ segments: RawTranscriptSegment[]; totalSeconds?: number; error?: string }> {
    const body = JSON.stringify({ videoId });
    const segments: RawTranscriptSegment[] = [];
    let durationSec: number | null = null;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: { totalSeconds?: number; error?: string }) => {
        if (settled) return;
        settled = true;
        resolve({ segments: result.error ? [] : segments, ...result });
      };

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let event: any;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.type === 'meta') {
          durationSec = event.durationSec;
          onProgress?.({ durationSec, processedSec: 0, newSegments: [] });
        } else if (event.type === 'segments') {
          segments.push(...event.segments);
          onProgress?.({ durationSec, processedSec: event.processedSec, newSegments: event.segments });
        } else if (event.type === 'done') {
          finish({ totalSeconds: event.totalSeconds });
        } else if (event.type === 'error') {
          finish({ error: event.error });
        }
      };

      const req = http.request(
        {
          host: '127.0.0.1',
          port: 8000,
          path: '/transcribe',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          timeout: 10 * 60 * 1000 // sem dados por 10 min = travou
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            finish({ error: `Transcritor respondeu HTTP ${res.statusCode}` });
            return;
          }
          let buffer = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            lines.forEach(handleLine);
          });
          res.on('end', () => {
            handleLine(buffer);
            finish({ error: 'Transcrição interrompida antes do fim' });
          });
          // O transcritor caiu no meio da resposta: sem isso a promessa nunca resolveria
          res.on('error', (err) => finish({ error: err.message }));
          res.on('close', () => finish({ error: 'Conexão com o transcritor caiu' }));
        }
      );
      req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
      req.on('error', (err) => finish({ error: err.message }));
      req.end(body);
    });
  }

  /** Pede ao py-embedder para ir baixando o áudio em segundo plano (não bloqueia) */
  prefetchAudio(videoId: string): void {
    fetch('http://127.0.0.1:8000/prefetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId })
    }).catch(() => {});
  }

  // Estático: audit.ts cria um scraper novo a cada chamada
  private static sourceCache = new Map<string, TranscriptSource>();

  /** Origem da transcrição em cache (memoizada: o arquivo é lido uma vez por vídeo) */
  async getTranscriptSource(channelHandle: string, videoId: string): Promise<TranscriptSource | null> {
    const key = `${channelHandle}:${videoId}`;
    const hit = YouTubeScraper.sourceCache.get(key);
    if (hit) return hit;
    const cached = await this.getCachedTranscript(channelHandle, videoId);
    if (!cached || cached.segments.length === 0) return null;
    const source = cached.source ?? 'captions';
    YouTubeScraper.sourceCache.set(key, source);
    return source;
  }

  async saveRawData(channelHandle: string, data: VideoTranscriptData): Promise<void> {
    const cleanHandle = channelHandle.replace(/^@/, '');
    const dir = path.join(config.dataDir, 'channels', cleanHandle, 'transcripts');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${data.videoId}.json.gz`), await gzip(JSON.stringify(data)));
    await fs.rm(path.join(dir, `${data.videoId}.json`), { force: true });
  }

  async getCachedTranscript(
    channelHandle: string,
    videoId: string
  ): Promise<VideoTranscriptData | null> {
    const dir = path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'transcripts');
    return readTranscriptFile(dir, videoId);
  }
}
