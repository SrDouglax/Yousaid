import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

/**
 * Preços por modelo com vigência: cada modelo tem uma lista de faixas, e vale a de data mais recente
 * que não passa do dia da execução. Assim um reajuste entra como uma faixa nova sem mudar o custo
 * do que já passou. Valores em US$ por 1 milhão de tokens; pensamento é cobrado como saída.
 *
 * data/pricing.json:
 * { "models": { "gemini-x-flash": [ { "from": "2026-01-01", "input": 0.3, "output": 2.5, "cachedInput": 0.03 } ] } }
 */

export interface PriceBand {
  from: string;
  input: number;
  output: number;
  cachedInput?: number;
}

export interface TokenUsage {
  model: string;
  input: number;
  output: number;
  thinking: number;
  cached: number;
}

const PRICING_FILE = path.join(config.dataDir, 'pricing.json');
let cache: { mtimeMs: number; models: Record<string, PriceBand[]> } | null = null;

export async function loadPricing(): Promise<Record<string, PriceBand[]>> {
  try {
    const { mtimeMs } = await fs.stat(PRICING_FILE);
    if (cache?.mtimeMs !== mtimeMs) {
      const parsed = JSON.parse(await fs.readFile(PRICING_FILE, 'utf-8'));
      const models: Record<string, PriceBand[]> = {};
      for (const [model, bands] of Object.entries(parsed.models ?? {})) {
        models[model] = (bands as PriceBand[]).slice().sort((a, b) => a.from.localeCompare(b.from));
      }
      cache = { mtimeMs, models };
    }
    return cache.models;
  } catch {
    return {};
  }
}

/** Faixa em vigor no dia; o nome pode ter sufixo de versão (ex.: "-preview-06-17") além do cadastrado */
export function priceAt(models: Record<string, PriceBand[]>, model: string, at: string): PriceBand | null {
  const key =
    model in models
      ? model
      : Object.keys(models)
          .filter((k) => model.startsWith(k))
          .sort((a, b) => b.length - a.length)[0];
  if (!key) return null;
  const day = at.slice(0, 10);
  let band: PriceBand | null = null;
  for (const b of models[key]) if (b.from <= day) band = b;
  return band;
}

/** Custo em US$ separado em entrada (com o cache) e saída (com o pensamento); null sem preço para a data */
export function costOf(models: Record<string, PriceBand[]>, usage: TokenUsage, at: string): { input: number; output: number } | null {
  const band = priceAt(models, usage.model, at);
  if (!band) return null;
  const cachedRate = band.cachedInput ?? band.input;
  const fresh = Math.max(0, usage.input - usage.cached);
  return {
    input: (fresh * band.input + usage.cached * cachedRate) / 1_000_000,
    output: ((usage.output + usage.thinking) * band.output) / 1_000_000
  };
}
