import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';
import type { TokenUsage } from './pricing.js';

/**
 * Registro de cada execução (pergunta normal, modo profundo, tarefas de fundo com IA): quem, quando, quanto
 * tempo e os tokens de cada chamada à Gemini. O custo é calculado na leitura, com a tabela de preços.
 * Um arquivo JSONL por dia em data/runs.
 */

export interface RunRecord {
  id: string;
  at: string;
  kind: 'question' | 'background';
  mode?: 'normal' | 'profundo';
  channel?: string;
  question?: string;
  /** Hash do IP (ou do bloco IPv6): agrupa por pessoa sem guardar o endereço */
  who?: string;
  admin?: boolean;
  latencyMs: number;
  cached?: boolean;
  error?: string;
  tools?: number;
  /** Snapshot salvo pela tela com a resposta completa (abre com ?id=) */
  snapshot?: string;
  calls: TokenUsage[];
}

const RUNS_DIR = path.join(config.dataDir, 'runs');
const storage = new AsyncLocalStorage<RunRecord>();
let salt: Promise<string> | null = null;

const getSalt = () =>
  (salt ??= (async () => {
    const file = path.join(config.dataDir, '.runs-salt');
    try {
      return (await fs.readFile(file, 'utf-8')).trim();
    } catch {
      const fresh = crypto.randomBytes(16).toString('hex');
      await fs.writeFile(file, fresh, 'utf-8');
      return fresh;
    }
  })());

export async function hashWho(key: string): Promise<string> {
  return crypto.createHash('sha256').update(`${await getSalt()}:${key}`).digest('hex').slice(0, 12);
}

export function newRun(fields: Omit<RunRecord, 'id' | 'at' | 'latencyMs' | 'calls'>): RunRecord {
  return { id: crypto.randomBytes(6).toString('hex'), at: new Date().toISOString(), latencyMs: 0, calls: [], ...fields };
}

/** Executa `task` com `run` como execução atual: as chamadas à Gemini dentro dela são somadas a ela */
export function withRun<T>(run: RunRecord, task: () => Promise<T>): Promise<T> {
  return storage.run(run, task);
}

let writes: Promise<unknown> = Promise.resolve();

export function saveRun(run: RunRecord) {
  run.latencyMs = Date.now() - Date.parse(run.at);
  const file = path.join(RUNS_DIR, `${localDay(new Date(run.at))}.jsonl`);
  writes = writes
    .then(async () => {
      await fs.mkdir(RUNS_DIR, { recursive: true });
      await fs.appendFile(file, `${JSON.stringify(run)}\n`, 'utf-8');
    })
    .catch(() => {});
}

interface UsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
}

function record(model: string, usage: UsageMetadata | undefined) {
  if (!usage) return;
  const call: TokenUsage = {
    model,
    input: (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0),
    output: usage.candidatesTokenCount ?? 0,
    thinking: usage.thoughtsTokenCount ?? 0,
    cached: usage.cachedContentTokenCount ?? 0
  };
  const run = storage.getStore();
  if (run) {
    run.calls.push(call);
    return;
  }
  // Chamada fora de uma execução (ex.: sugestões do canal): vira uma execução de fundo própria
  const background = newRun({ kind: 'background' });
  background.calls.push(call);
  saveRun(background);
}

/** Conta os tokens de uma resposta inteira */
export function meter<T extends { usageMetadata?: UsageMetadata }>(model: string, response: T): T {
  record(model, response.usageMetadata);
  return response;
}

/** Repassa um stream e conta os tokens ao final (o último pedaço traz o total) */
export async function* meterStream<T extends { usageMetadata?: UsageMetadata }>(model: string, stream: AsyncIterable<T>): AsyncGenerator<T> {
  let usage: UsageMetadata | undefined;
  try {
    for await (const chunk of stream) {
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      yield chunk;
    }
  } finally {
    record(model, usage);
  }
}

/** Dia no fuso do servidor (o "hoje" da tela é o daqui, não o de UTC) */
const localDay = (date: Date) => date.toLocaleDateString('sv-SE');

/** Execuções dos últimos `days` dias locais, contando hoje */
export async function readRuns(days: number): Promise<RunRecord[]> {
  const now = Date.now();
  const wanted = new Set(Array.from({ length: days }, (_, d) => localDay(new Date(now - d * 86400_000))));
  // Arquivos antigos eram nomeados pelo dia em UTC: lê um dia a mais de cada lado e filtra pela hora de cada execução
  const files = new Set<string>();
  for (let d = -1; d <= days; d++) {
    const at = new Date(now - d * 86400_000);
    files.add(localDay(at));
    files.add(at.toISOString().slice(0, 10));
  }
  const runs: RunRecord[] = [];
  const seen = new Set<string>();
  for (const day of [...files].sort()) {
    const text = await fs.readFile(path.join(RUNS_DIR, `${day}.jsonl`), 'utf-8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const run: RunRecord = JSON.parse(line);
        if (seen.has(run.id) || !wanted.has(localDay(new Date(run.at)))) continue;
        seen.add(run.id);
        runs.push(run);
      } catch {
        // linha cortada
      }
    }
  }
  return runs.sort((a, b) => a.at.localeCompare(b.at));
}
