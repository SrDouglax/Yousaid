import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { config } from '../config.js';
import { vectorStore } from './vector-store.js';
import { meter } from './runs.js';

export interface ChannelSuggestions {
  /** Perguntas completas para a tela Consultar */
  questions: string[];
  /** Temas curtos (2–3 palavras) para os atalhos do espaço 3D */
  topics: string[];
  videoCount: number;
  generatedAt: string;
}

const MAX_TITLES = 150;
// Regenera quando o canal ganha muitos vídeos novos desde a última geração
const REGEN_GROWTH = 1.25;
const REGEN_MIN_NEW = 15;

const inFlight = new Map<string, Promise<ChannelSuggestions | null>>();

function cachePath(channelHandle: string) {
  return path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'suggestions.json');
}

async function generate(channelHandle: string, titles: string[], videoCount: number): Promise<ChannelSuggestions | null> {
  if (!config.geminiApiKey || titles.length === 0) return null;
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const prompt = `Estes são títulos de vídeos do canal do YouTube ${channelHandle}:

${titles.map((t) => `- ${t}`).join('\n')}

Crie sugestões para quem vai pesquisar o que foi dito nesses vídeos:
- "questions": 4 perguntas curtas e naturais em português (até 8 palavras), variadas, sobre temas recorrentes do canal, que as falas dos vídeos consigam responder.
- "topics": 4 temas curtos em português (2 a 3 palavras) que representem assuntos distintos do canal.

Responda só com JSON: {"questions": [...], "topics": [...]}`;

  const response = meter(config.lightModel, await ai.models.generateContent({
    model: config.lightModel,
    contents: prompt,
    config: { responseMimeType: 'application/json' }
  }));
  const parsed = JSON.parse(response.text ?? '{}');
  const clean = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 4);

  return {
    questions: clean(parsed.questions),
    topics: clean(parsed.topics),
    videoCount,
    generatedAt: new Date().toISOString()
  };
}

/** Sugestões do canal geradas pelo Gemini a partir dos títulos indexados, com cache em disco */
export async function getChannelSuggestions(channelHandle: string): Promise<ChannelSuggestions | null> {
  const stats = await vectorStore.getIndexedVideoStats(channelHandle);
  const videoCount = stats.size;

  let cached: ChannelSuggestions | null = null;
  try {
    cached = JSON.parse(await fs.readFile(cachePath(channelHandle), 'utf-8'));
  } catch {}

  const stale =
    !cached ||
    (videoCount >= cached.videoCount * REGEN_GROWTH && videoCount - cached.videoCount >= REGEN_MIN_NEW);
  if (!stale) return cached;

  const key = channelHandle;
  if (!inFlight.has(key)) {
    // Amostra espalhada pelo canal inteiro, não só os primeiros vídeos
    const all = [...stats.values()].map((s) => s.title);
    const step = Math.max(1, all.length / MAX_TITLES);
    const titles = Array.from({ length: Math.min(all.length, MAX_TITLES) }, (_, i) => all[Math.floor(i * step)]);
    const task = generate(channelHandle, titles, videoCount)
      .then(async (result) => {
        if (result && result.questions.length > 0) {
          await fs.writeFile(cachePath(channelHandle), JSON.stringify(result, null, 2), 'utf-8');
          return result;
        }
        return cached;
      })
      .catch(() => cached)
      .finally(() => inFlight.delete(key));
    inFlight.set(key, task);
  }
  return inFlight.get(key)!;
}
