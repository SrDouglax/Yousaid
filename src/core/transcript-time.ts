import path from 'node:path';
import { config } from '../config.js';
import { readTranscriptFile } from './scraper.js';
import type { RawTranscriptSegment } from '../types.js';

/**
 * Tempo fino dentro dos vídeos. Um trecho indexado junta ~1 min de fala; a transcrição bruta guarda cada frase
 * (~5 s) com o próprio início. Com ela o link aponta para a frase certa, não para o começo do trecho.
 */

// Poucas transcrições em memória: cada resposta usa as de ~8 vídeos
const CACHE_MAX = 64;
// Volta um pouco antes da palavra: o link cai no começo da frase falada, não no meio da sílaba
const LEAD_SECONDS = 1;
const cache = new Map<string, Promise<RawTranscriptSegment[]>>();

export function loadSegments(channelHandle: string, videoId: string): Promise<RawTranscriptSegment[]> {
  const key = `${channelHandle}:${videoId}`;
  let hit = cache.get(key);
  if (!hit) {
    const dir = path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'transcripts');
    hit = readTranscriptFile(dir, videoId).then((data) => data?.segments ?? []);
    cache.set(key, hit);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  } else {
    // Usado de novo: vai para o fim da fila de descarte
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

/**
 * Segundo em que o termo aparece pela primeira vez a partir de `fromSeconds`: acha a frase e estima a posição
 * da palavra dentro dela pela proporção de caracteres (a fala é mais ou menos uniforme numa frase de ~5 s).
 */
export function momentOf(
  segments: RawTranscriptSegment[],
  find: (text: string) => number,
  fromSeconds = 0
): number | null {
  for (const seg of segments) {
    if (seg.startMs + seg.durationMs < fromSeconds * 1000) continue;
    const at = find(seg.text);
    if (at < 0) continue;
    const fraction = seg.text.length ? at / seg.text.length : 0;
    return Math.max(0, Math.floor((seg.startMs + fraction * seg.durationMs) / 1000 - LEAD_SECONDS));
  }
  return null;
}

const clock = (seconds: number) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(Math.floor(seconds % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

/**
 * Fala do intervalo com uma marca de tempo antes de cada frase: "[7:07|427] e mesmo sendo o filho...".
 * O número depois da barra é o segundo para usar no link (?t=). Sem transcrição bruta, devolve null.
 */
export function annotate(segments: RawTranscriptSegment[], startSeconds: number, endSeconds: number): string | null {
  const inside = segments.filter((s) => s.startMs / 1000 >= startSeconds - 1 && s.startMs / 1000 < endSeconds);
  if (inside.length < 2) return null;
  return inside.map((s) => `[${clock(s.startMs / 1000)}|${Math.floor(s.startMs / 1000)}] ${s.text.trim()}`).join(' ');
}
