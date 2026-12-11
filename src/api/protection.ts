import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { isAdminRequest, localAdminAllowed } from './admin-access.js';

/**
 * Proteções para o servidor exposto na internet (ex.: Cloudflare Tunnel):
 * limite por IP, fila para o trabalho pesado, orçamento diário do Gemini, cache de respostas
 * e rotas de administração só para acesso local ou com ADMIN_TOKEN.
 */

const env = (name: string, fallback: number) => Number(process.env[name]) || fallback;

export const limits = {
  askPerMinute: env('LIMIT_ASK_PER_MINUTE', 6),
  askPerDay: env('LIMIT_ASK_PER_DAY', 60),
  searchPerMinute: env('LIMIT_SEARCH_PER_MINUTE', 30),
  apiPerMinute: env('LIMIT_API_PER_MINUTE', 240),
  queueConcurrency: env('QUEUE_CONCURRENCY', 2),
  queueMax: env('QUEUE_MAX', 10),
  geminiQuestionsPerDay: env('GEMINI_DAILY_QUESTIONS', 300),
  /** Uma pergunta no modo agente gasta várias chamadas à Gemini: conta como esta quantidade no orçamento */
  agentQuestionCost: env('AGENT_QUESTION_COST', 5),
  channelRequestsPerDay: env('LIMIT_CHANNEL_REQUESTS_PER_DAY', 2),
  agentPerDay: env('LIMIT_AGENT_PER_DAY', 10),
  /** Agentes rodando ao mesmo tempo (cada um leva minutos e várias chamadas à Gemini) */
  agentConcurrency: env('AGENT_CONCURRENCY', 3),
  questionMaxChars: 300,
  cacheTtlMs: env('ANSWER_CACHE_HOURS', 12) * 3600_000
};

// ---------------------------------------------------------------------------
// Quem está pedindo
// ---------------------------------------------------------------------------

/**
 * IP real do visitante. Pelo túnel da Cloudflare toda conexão chega de 127.0.0.1;
 * o IP de verdade vem no cabeçalho cf-connecting-ip, que a Cloudflare sempre sobrescreve.
 */
export function clientIp(request: FastifyRequest): string {
  const cf = request.headers['cf-connecting-ip'];
  return (typeof cf === 'string' && cf) || request.ip;
}

/**
 * Chave dos limites: IPv4 inteiro; IPv6 pelo bloco /64, porque cada casa recebe um bloco inteiro e pode
 * trocar de endereço dentro dele à vontade
 */
export function limitKey(request: FastifyRequest): string {
  const ip = clientIp(request);
  if (!ip.includes(':') || ip.startsWith('::ffff:')) return ip;
  const [head, tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g || '0', 16).toString(16))
    .join(':')}::/64`;
}

// ---------------------------------------------------------------------------
// Cloudflare Turnstile (desligado sem TURNSTILE_SECRET_KEY)
// ---------------------------------------------------------------------------

export const turnstileSiteKey = () => (process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY) || null;

/** Confere o token do desafio com a Cloudflare; o admin e o servidor sem chave passam direto */
export async function verifyTurnstile(request: FastifyRequest, token: unknown): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret || isAdmin(request)) return true;
  if (typeof token !== 'string' || !token || token.length > 4096) return false;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret, response: token, remoteip: clientIp(request) }),
      signal: AbortSignal.timeout(8000)
    });
    return Boolean(((await res.json()) as { success?: boolean }).success);
  } catch {
    return false;
  }
}

/**
 * Administração (ingestão, auditoria, telemetria). Duas formas de entrar, decididas em admin-access.ts.
 * Local, abrindo http://localhost:PORT direto na própria máquina (sem proxy no meio).
 * Remota, com ADMIN_TOKEN no cabeçalho Authorization (Bearer), em x-admin-token ou no cookie de /?admin=TOKEN.
 */
export function isAdmin(request: FastifyRequest): boolean {
  return isAdminRequest({
    ip: request.ip,
    headers: request.headers,
    adminToken: process.env.ADMIN_TOKEN,
    allowLocal: localAdminAllowed(process.env.ADMIN_LOCAL)
  });
}

/** Tentativas de /?admin=TOKEN por IP, para travar chute de token. Devolve os segundos de espera, ou 0 */
export function adminLoginAttempt(request: FastifyRequest): number {
  return limiters.adminLogin.hit(limitKey(request));
}

export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  if (!isAdmin(request)) {
    reply.status(403).send({ error: 'Disponível só para o administrador.' });
  }
}

// ---------------------------------------------------------------------------
// Limite por IP (janela deslizante em memória)
// ---------------------------------------------------------------------------

class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(private windowMs: number, private max: number) {
    setInterval(() => this.sweep(), Math.min(windowMs, 10 * 60_000)).unref();
  }

  /** Registra a tentativa; devolve em quantos segundos libera, ou 0 se está dentro do limite */
  hit(key: string): number {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return Math.ceil((this.windowMs - (now - list[0])) / 1000);
    }
    list.push(now);
    this.hits.set(key, list);
    return 0;
  }

  private sweep() {
    const now = Date.now();
    for (const [key, list] of this.hits) {
      if (list.every((t) => now - t >= this.windowMs)) this.hits.delete(key);
    }
  }
}

const MINUTE = 60_000;
const limiters = {
  askMinute: new RateLimiter(MINUTE, limits.askPerMinute),
  askDay: new RateLimiter(24 * 60 * MINUTE, limits.askPerDay),
  search: new RateLimiter(MINUTE, limits.searchPerMinute),
  api: new RateLimiter(MINUTE, limits.apiPerMinute),
  channelRequest: new RateLimiter(24 * 60 * MINUTE, limits.channelRequestsPerDay),
  agentDay: new RateLimiter(24 * 60 * MINUTE, limits.agentPerDay),
  adminLogin: new RateLimiter(MINUTE, 10)
};

const tooMany = (reply: FastifyReply, retryAfter: number, message: string) => {
  reply.header('Retry-After', String(retryAfter)).status(429).send({ error: message, retryAfter });
};

const waitText = (s: number) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`);

/** Perguntas ao Consultar (Gemini + GPU): limite por minuto e por dia */
export async function limitAsk(request: FastifyRequest, reply: FastifyReply) {
  if (isAdmin(request)) return;
  const ip = limitKey(request);
  const perMinute = limiters.askMinute.hit(ip);
  if (perMinute) return tooMany(reply, perMinute, `Muitas perguntas seguidas. Tente de novo em ${waitText(perMinute)}.`);
  const perDay = limiters.askDay.hit(ip);
  if (perDay) return tooMany(reply, perDay, `Limite diário de perguntas atingido. Volta a liberar em ${waitText(perDay)}.`);
}

/** Pedido de indexação de canal por visitante: devolve em quantos segundos libera, ou 0 se pode */
export function consumeChannelRequest(request: FastifyRequest): number {
  return isAdmin(request) ? 0 : limiters.channelRequest.hit(limitKey(request));
}

/** Pergunta no modo profundo por visitante: devolve em quantos segundos libera, ou 0 se pode */
export function consumeAgentQuestion(request: FastifyRequest): number {
  return isAdmin(request) ? 0 : limiters.agentDay.hit(limitKey(request));
}

let agentsRunning = 0;

/** Reserva uma vaga para um agente; devolve a função que a libera, ou null se está cheio */
export function acquireAgentSlot(request: FastifyRequest): (() => void) | null {
  if (!isAdmin(request) && agentsRunning >= limits.agentConcurrency) return null;
  agentsRunning++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    agentsRunning--;
  };
}

export const channelRequestWaitText = (s: number) => waitText(s);

/** Buscas no espaço 3D (usam a GPU, mas são rápidas) */
export async function limitSearch(request: FastifyRequest, reply: FastifyReply) {
  if (isAdmin(request)) return;
  const wait = limiters.search.hit(limitKey(request));
  if (wait) return tooMany(reply, wait, `Muitas buscas seguidas. Tente de novo em ${waitText(wait)}.`);
}

/** Limite geral para qualquer rota da API */
export async function limitApi(request: FastifyRequest, reply: FastifyReply) {
  if (!request.url.startsWith('/api/') || isAdmin(request)) return;
  const wait = limiters.api.hit(limitKey(request));
  if (wait) return tooMany(reply, wait, 'Muitas requisições. Aguarde um pouco.');
}

// ---------------------------------------------------------------------------
// Fila para o trabalho pesado
// ---------------------------------------------------------------------------

export class QueueFullError extends Error {
  statusCode = 503;
  constructor() {
    super('Muita gente usando agora. Tente de novo em instantes.');
  }
}

/** Até `concurrency` tarefas ao mesmo tempo; as demais esperam em fila de até `max` */
class WorkQueue {
  private running = 0;
  private waiting: Array<{ start: () => void; onPosition?: (position: number) => void }> = [];

  constructor(private concurrency: number, private max: number) {}

  async run<T>(task: () => Promise<T>, onPosition?: (position: number) => void): Promise<T> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.max) throw new QueueFullError();
      await new Promise<void>((start) => {
        this.waiting.push({ start, onPosition });
        onPosition?.(this.waiting.length);
      });
    }
    this.running += 1;
    try {
      return await task();
    } finally {
      this.running -= 1;
      const next = this.waiting.shift();
      this.waiting.forEach((w, i) => w.onPosition?.(i + 1));
      next?.start();
    }
  }
}

export const heavyQueue = new WorkQueue(limits.queueConcurrency, limits.queueMax);

// ---------------------------------------------------------------------------
// Orçamento diário do Gemini (gravado em disco para sobreviver a reinícios)
// ---------------------------------------------------------------------------

const usageFile = path.join(config.dataDir, 'usage.json');
// Dia no fuso local (o reset do orçamento é à meia-noite daqui, não em UTC)
const today = () => new Date().toLocaleDateString('sv-SE');

let usage: { day: string; questions: number } = (() => {
  try {
    return JSON.parse(fs.readFileSync(usageFile, 'utf-8'));
  } catch {
    return { day: today(), questions: 0 };
  }
})();

export function geminiBudget() {
  return { used: usage.day === today() ? usage.questions : 0, limit: limits.geminiQuestionsPerDay };
}

/** Conta uma pergunta com IA (`cost` perguntas); false quando o orçamento do dia acabou (a resposta sai sem IA) */
export function consumeGeminiBudget(cost = 1): boolean {
  if (usage.day !== today()) usage = { day: today(), questions: 0 };
  if (usage.questions + cost > limits.geminiQuestionsPerDay) return false;
  usage.questions += cost;
  fs.promises.writeFile(usageFile, JSON.stringify(usage)).catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Cache de respostas: a mesma pergunta no mesmo canal não gasta GPU nem Gemini de novo
// ---------------------------------------------------------------------------

const CACHE_MAX = 500;
const answerCache = new Map<string, { at: number; events: unknown[] }>();

export const cacheKey = (channel: string, question: string) =>
  `${channel.replace(/^@/, '').toLowerCase()}|${question
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()}`;

export function getCachedAnswer(key: string): unknown[] | null {
  const hit = answerCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > limits.cacheTtlMs) {
    answerCache.delete(key);
    return null;
  }
  return hit.events;
}

export function setCachedAnswer(key: string, events: unknown[]) {
  answerCache.delete(key);
  answerCache.set(key, { at: Date.now(), events });
  if (answerCache.size > CACHE_MAX) answerCache.delete(answerCache.keys().next().value!);
}
