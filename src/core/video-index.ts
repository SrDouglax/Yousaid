import path from 'node:path';
import fs from 'node:fs/promises';
import { config } from '../config.js';
import { embedder } from './embedder.js';
import { vectorStore } from './vector-store.js';
import { getCachedDetails } from './video-info.js';

// Revalida o índice de vídeos (vídeos novos, descrições recém-baixadas) no máximo a cada 5 min
const RECHECK_MS = 5 * 60_000;
const EMBED_BATCH = 64;

const building = new Map<string, Promise<void>>();
const checkedAt = new Map<string, number>();

// Descrição por parágrafos: cada um com um teto próprio e um número máximo deles, para um bloco grande
// (patrocínio, lista de capítulos) não gastar o espaço e esconder o resto (ex.: a lista de apresentadores)
const DESCRIPTION_CHARS = 800;
const PARAGRAPH_CHARS = 180;
const MAX_PARAGRAPHS = 10;

/**
 * Descrição sem links, @perfis, hashtags e linhas de patrocínio: sobra o que fala do vídeo. Tira só o @perfil
 * e o link da linha, não a linha inteira: "Totoro - @g.totoro" (lista de apresentadores) vira "Totoro".
 * Parágrafos (separados por linha em branco) viram linhas; as linhas de um parágrafo se juntam com "; ".
 */
export function cleanDescription(description: string | undefined, maxChars = DESCRIPTION_CHARS): string {
  if (!description) return '';
  const paragraphs = description
    .split(/\n\s*\n/)
    .map((paragraph) =>
      paragraph
        .split('\n')
        .filter((line) => !/cupom|parceria|contato|patroc[ií]n|desconto|%\s*off|instagram|tiktok/i.test(line))
        .map((line) =>
          line
            .replace(/https?:\/\/\S+|www\.\S+/gi, '')
            .replace(/[@#][\p{L}\p{N}_.]+/gu, '')
            .replace(/[\s\-–—|:•]+$/u, '')
            .trim()
        )
        .filter((line) => /\p{L}{3}/u.test(line))
        .join('; ')
    )
    .filter(Boolean)
    // Corta por caractere (não por unidade UTF-16) para não partir emojis ao meio
    .map((p) => (Array.from(p).length > PARAGRAPH_CHARS ? Array.from(p).slice(0, PARAGRAPH_CHARS).join('').trim() + '…' : p))
    .slice(0, MAX_PARAGRAPHS);
  const out: string[] = [];
  let used = 0;
  for (const p of paragraphs) {
    const size = Array.from(p).length;
    if (used + size > maxChars) break;
    out.push(p);
    used += size + 1;
  }
  return out.join('\n');
}

async function build(channelHandle: string): Promise<void> {
  const clean = channelHandle.replace(/^@/, '');
  let videos: Array<{ id: string; title: string }> = [];
  try {
    const meta = JSON.parse(await fs.readFile(path.join(config.dataDir, 'channels', clean, 'metadata.json'), 'utf-8'));
    videos = Array.isArray(meta.videos) ? meta.videos : [];
  } catch {
    return;
  }
  const [details, existing] = await Promise.all([getCachedDetails(channelHandle), vectorStore.getVideoIndexTexts(channelHandle)]);

  const todo = videos
    .map((v) => {
      const d = details[v.id];
      const text = [d?.title || v.title, cleanDescription(d?.description)].filter(Boolean).join('\n');
      return { id: v.id, text };
    })
    .filter((v) => v.text && existing.get(v.id) !== v.text);

  for (let i = 0; i < todo.length; i += EMBED_BATCH) {
    const batch = todo.slice(i, i + EMBED_BATCH);
    const vectors = await embedder.embedBatch(batch.map((b) => b.text));
    await vectorStore.upsertVideoVectors(
      channelHandle,
      batch.map((b, j) => ({ ...b, vector: vectors[j] }))
    );
  }
}

function ensureVideoIndex(channelHandle: string): Promise<void> {
  const running = building.get(channelHandle);
  if (running) return running;
  if (Date.now() - (checkedAt.get(channelHandle) ?? 0) < RECHECK_MS) return Promise.resolve();

  const task = build(channelHandle)
    .catch(() => {})
    .finally(() => {
      checkedAt.set(channelHandle, Date.now());
      building.delete(channelHandle);
    });
  building.set(channelHandle, task);
  return task;
}

/** Vídeos cujo título + descrição mais se parecem com a pergunta */
export async function searchVideoIndex(
  channelHandle: string,
  vectors: number[][],
  limit: number
): Promise<Array<{ videoId: string; score: number }>> {
  await ensureVideoIndex(channelHandle);
  return vectorStore.searchVideos(channelHandle, vectors, limit).catch(() => []);
}
