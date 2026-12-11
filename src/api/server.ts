import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import { ragService } from '../core/rag.js';
import { agentService } from '../core/agent.js';
import { autocomplete } from '../core/autocomplete.js';
import { vectorStore } from '../core/vector-store.js';
import { ingestEngine } from '../core/ingest-engine.js';
import { config } from '../config.js';
import { adminLogin, MIN_ADMIN_TOKEN_LENGTH, usableAdminToken } from './admin-access.js';
import { auditChannel, readCaptionless, readChannelSettings, writeChannelSettings } from '../core/audit.js';
import { loadSegments } from '../core/transcript-time.js';
import { getSystemTelemetry } from '../core/telemetry.js';
import { rag3DService } from '../core/rag-3d.js';
import { getChannelSuggestions } from '../core/suggestions.js';
import { ensureAllVideoDetails, getVideoInfo } from '../core/video-info.js';
import { getYouTubeChannelDetails, searchChannels, searchYouTubeChannels } from '../core/channel-catalog.js';
import { getAutoIndexStatus, runAutoIndex, startAutoIndexScheduler, updateAutoIndex } from '../core/auto-index.js';
import {
  cacheKey,
  acquireAgentSlot,
  channelRequestWaitText,
  consumeAgentQuestion,
  consumeChannelRequest,
  consumeGeminiBudget,
  geminiBudget,
  getCachedAnswer,
  heavyQueue,
  isAdmin,
  limitApi,
  adminLoginAttempt,
  limitAsk,
  limitKey,
  limits,
  limitSearch,
  requireAdmin,
  setCachedAnswer,
  turnstileSiteKey,
  verifyTurnstile
} from './protection.js';
import { hashWho, newRun, readRuns, saveRun, withRun } from '../core/runs.js';
import { costOf, loadPricing } from '../core/pricing.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fastify = Fastify({ logger: true, bodyLimit: 256 * 1024 });

/** Texto obrigatório e com tamanho máximo; responde 400 se não for */
function textParam(value: unknown, name: string, maxChars: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw Object.assign(new Error(`O parâmetro "${name}" é obrigatório.`), { statusCode: 400 });
  if (text.length > maxChars) {
    throw Object.assign(new Error(`O parâmetro "${name}" passa de ${maxChars} caracteres.`), { statusCode: 400 });
  }
  return text;
}

const clampTopK = (value: unknown, fallback = 8) => Math.min(20, Math.max(1, Number(value) || fallback));

/** Canal da requisição; sem ele usa DEFAULT_CHANNEL do .env e, sem os dois, responde 400 */
function channelParam(value: unknown): string {
  const channel = (typeof value === 'string' && value.trim()) || config.defaultChannel;
  if (!channel) {
    throw Object.assign(new Error('O parâmetro "channel" é obrigatório.'), { statusCode: 400 });
  }
  return channel;
}

await fastify.register(cors, { origin: true });
// Respostas grandes (espaço 3D: dezenas de MB de JSON) vão comprimidas; streams SSE ficam de fora
await fastify.register(compress, {
  global: true,
  threshold: 2048,
  encodings: ['br', 'gzip'],
  // Qualidade 11 (padrão) leva segundos num JSON de 20 MB; a 5 comprime quase igual e é rápida
  brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }
});
fastify.addHook('onRequest', limitApi);

// Remote admin. Open /?admin=<ADMIN_TOKEN> once to get a cookie (and /?admin=logout to drop it)
fastify.addHook('onRequest', async (request, reply) => {
  if (request.method !== 'GET' || !request.url.includes('admin=')) return;
  const login = adminLogin(request.url, request.headers, process.env.ADMIN_TOKEN);
  if (!login) return;
  const wait = adminLoginAttempt(request);
  if (wait > 0) return reply.header('Retry-After', String(wait)).status(429).send({ error: 'Muitas tentativas. Aguarde um pouco.' });
  if (login.setCookie) reply.header('Set-Cookie', login.setCookie);
  return reply.header('Cache-Control', 'no-store').redirect(login.location, 302);
});

// A interface esconde a administração (Acervo) de quem não é admin
fastify.get('/api/whoami', async (request) => {
  const admin = isAdmin(request);
  return { admin, features: { agent: Boolean(config.geminiApiKey) }, turnstileSiteKey: admin ? null : turnstileSiteKey() };
});

const clientDist = path.join(__dirname, '../../dist/client');
const clientWeb = path.join(__dirname, '../../src/web');
const publicDir = path.join(__dirname, '../../public');
const staticRoot = fs.existsSync(clientDist)
  ? clientDist
  : fs.existsSync(clientWeb)
  ? clientWeb
  : publicDir;

await fastify.register(fastifyStatic, {
  root: staticRoot,
  prefix: '/'
});

fastify.get('/api/status', async (request, reply) => {
  const query = request.query as { channel?: string };
  const channel = channelParam(query.channel);
  const count = await vectorStore.getIndexedCount(channel);
  let embedder = { status: 'offline', device: 'cpu (fallback)' };
  try {
    const res = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(800) });
    if (res.ok) {
      embedder = (await res.json()) as typeof embedder;
    }
  } catch {}
  return {
    channel,
    indexedCount: count,
    embedder
  };
});

// Canais que já têm dados locais (seletor de canal da interface): busca e páginas
fastify.get('/api/channels', async (request) => {
  const query = (request.query || {}) as { q?: string; offset?: string; limit?: string; indexed?: string };
  const q = typeof query.q === 'string' ? query.q.slice(0, 100) : '';
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 100));
  return searchChannels(q, offset, limit, query.indexed === '1');
});

// Busca de canais no YouTube para indexar ou pedir indexação
fastify.get('/api/youtube/channels', { preHandler: limitSearch }, async (request, reply) => {
  const query = (request.query || {}) as { q?: string };
  const q = textParam(query.q, 'q', 100);
  try {
    return { channels: await searchYouTubeChannels(q) };
  } catch (err) {
    request.log.error(err);
    reply.status(502);
    return { error: /limitou/.test((err as Error).message) ? (err as Error).message : 'Não foi possível buscar no YouTube agora.' };
  }
});

fastify.get('/api/youtube/channel', { preHandler: limitSearch }, async (request, reply) => {
  const query = (request.query || {}) as { id?: string };
  const id = textParam(query.id, 'id', 64);
  try {
    const details = await getYouTubeChannelDetails(id);
    return { ...details, pending: await pendingVideos(details) };
  } catch (err) {
    request.log.error(err);
    reply.status(502);
    return { error: /limitou/.test((err as Error).message) ? (err as Error).message : 'Não foi possível abrir o canal no YouTube agora.' };
  }
});

/**
 * Vídeos que um visitante ainda pode pedir num canal que já tem dados (lista em cache; null se ainda não foi
 * lida). Os sem legenda do YouTube não contam: pedido de visitante não passa pelo Whisper.
 */
async function pendingVideos(details: { handle?: string | null; indexed: boolean }): Promise<number | null> {
  if (!details.indexed || !details.handle) return null;
  const channel = channelParam(details.handle);
  const report = await auditChannel(channel, { wait: false }).catch(() => null);
  if (!report || report.listing) return null;
  const captionless = await readCaptionless(channel);
  return report.videos.filter((v) => v.status === 'pending' && !captionless.has(v.videoId)).length;
}

// Visitante pede um canal: entra no fim da fila, com prioridade baixa e só com legendas do YouTube
fastify.post('/api/channels/request', async (request, reply) => {
  const body = (request.body || {}) as { channel?: string; turnstile?: string };
  const id = textParam(body.channel, 'channel', 64);
  if (!(await verifyTurnstile(request, body.turnstile))) {
    reply.status(403);
    return { error: 'Não deu para confirmar que você é uma pessoa. Recarregue a página e tente de novo.' };
  }
  let details: Awaited<ReturnType<typeof getYouTubeChannelDetails>>;
  try {
    details = await getYouTubeChannelDetails(id);
  } catch (err) {
    request.log.error(err);
    reply.status(502);
    return { error: 'Não foi possível abrir o canal no YouTube agora.' };
  }
  if (!details.handle) {
    reply.status(400);
    return { error: 'Esse canal não tem @ no YouTube.' };
  }
  const channel = channelParam(details.handle);
  const open = ingestEngine.getQueue().jobs.find((j) => j.channelHandle === channel && (j.status === 'queued' || j.status === 'running'));
  if (open) return { status: 'queued', channel };
  // Canal parcial (indexação interrompida) também pode ser pedido; só o completo apenas abre
  if (details.indexed && (await pendingVideos(details)) === 0) return { status: 'indexed', channel };
  const wait = consumeChannelRequest(request);
  if (wait) {
    reply.header('Retry-After', String(wait)).status(429);
    return { error: `Você já pediu ${limits.channelRequestsPerDay} canais hoje. Libera de novo em ${channelRequestWaitText(wait)}.` };
  }
  if (!isAdmin(request) && !details.indexed) await writeChannelSettings(channel, { captionsOnly: true });
  ingestEngine.enqueue(channel, 0, false, { requested: !isAdmin(request) });
  return { status: 'added', channel };
});

fastify.get('/api/suggestions', async (request) => {
  const query = (request.query || {}) as { channel?: string };
  const suggestions = await getChannelSuggestions(channelParam(query.channel));
  return suggestions ?? { questions: [], topics: [] };
});

// Execuções com custo (calculado agora, com a tabela de preços em vigor no dia de cada uma)
fastify.get('/api/admin/runs', { preHandler: requireAdmin }, async (request) => {
  const query = (request.query || {}) as { days?: string };
  const days = Math.min(90, Math.max(1, Number(query.days) || 7));
  const [runs, pricing] = await Promise.all([readRuns(days), loadPricing()]);
  const unpriced = new Set<string>();
  const withCost = runs.map((run) => {
    let costIn: number | null = 0;
    let costOut: number | null = 0;
    const calls = run.calls.map((call) => {
      const c = costOf(pricing, call, run.at);
      if (c === null) unpriced.add(call.model);
      costIn = c === null || costIn === null ? null : costIn + c.input;
      costOut = c === null || costOut === null ? null : costOut + c.output;
      return { ...call, costIn: c?.input ?? null, costOut: c?.output ?? null, cost: c ? c.input + c.output : null };
    });
    // Só oferece a resposta se a tela chegou a salvá-la (pergunta cancelada não tem snapshot)
    const snapshot = run.snapshot && fs.existsSync(path.join(snapshotsDir, `${run.snapshot}.json`)) ? run.snapshot : undefined;
    return { ...run, snapshot, calls, costIn, costOut, cost: costIn === null || costOut === null ? null : costIn + costOut };
  });
  return { days, runs: withCost.reverse(), unpricedModels: [...unpriced], budget: geminiBudget() };
});

fastify.get('/api/system/telemetry', { preHandler: requireAdmin }, async (request, reply) => {
  const query = request.query as { channel?: string };
  const channel = channelParam(query.channel);
  return await getSystemTelemetry(channel);
});

fastify.get('/api/audit', { preHandler: requireAdmin }, async (request, reply) => {
  const query = request.query as { channel?: string; refresh?: string };
  const channel = channelParam(query.channel);
  const refresh = query.refresh === 'true';
  const report = await auditChannel(channel, { refreshChannelList: refresh, wait: refresh });
  return report;
});

fastify.get('/api/video/chunks', async (request, reply) => {
  const query = request.query as { channel?: string; videoId?: string };
  const channel = channelParam(query.channel);
  const videoId = query.videoId;
  if (!videoId) {
    reply.status(400);
    return { error: 'O parâmetro "videoId" é obrigatório.' };
  }

  const chunks = await vectorStore.getVideoChunks(channel, videoId);
  return {
    channel,
    videoId,
    totalChunks: chunks.length,
    chunks
  };
});

// Metadados de um vídeo para o painel de detalhes (título original, data, duração, descrição…)
fastify.get('/api/video/info', async (request, reply) => {
  const query = request.query as { channel?: string; videoId?: string };
  const channel = channelParam(query.channel);
  if (!query.videoId) {
    reply.status(400);
    return { error: 'O parâmetro "videoId" é obrigatório.' };
  }
  return getVideoInfo(channel, query.videoId);
});

// Estatísticas: calculadas no py-embedder (transcrições + vetores); aqui só repassa a query string
fastify.get('/api/stats/:kind', async (request, reply) => {
  const { kind } = request.params as { kind: string };
  if (!['overview', 'words', 'trending', 'term', 'topics-time', 'passing-topics'].includes(kind)) {
    reply.status(404);
    return { error: 'Estatística desconhecida.' };
  }
  const query = { ...(request.query as Record<string, string>) };
  query.channel = channelParam(query.channel);
  const res = await fetch(`http://127.0.0.1:8000/stats/${kind}?${new URLSearchParams(query)}`);
  reply.status(res.status);
  return res.json();
});

// Datas exatas de todos os vídeos (necessárias para as estatísticas no tempo): dispara a busca e informa o progresso
fastify.get('/api/stats-dates', async (request) => {
  const query = request.query as { channel?: string };
  return ensureAllVideoDetails(channelParam(query.channel));
});

fastify.get('/api/autocomplete', async (request) => {
  const query = (request.query || {}) as { channel?: string; q?: string };
  const q = typeof query.q === 'string' ? query.q.slice(0, limits.questionMaxChars) : '';
  return autocomplete(channelParam(query.channel), q);
});

fastify.post('/api/query', { preHandler: limitAsk }, async (request, reply) => {
  const body = (request.body || {}) as { channel?: string; question?: string };
  const channel = channelParam(body.channel);
  const question = textParam(body.question, 'question', limits.questionMaxChars);

  try {
    return await heavyQueue.run(() => ragService.answerQuestion(channel, question));
  } catch (err) {
    request.log.error(err);
    reply.status((err as { statusCode?: number }).statusCode ?? 500);
    return { error: (err as Error).message };
  }
});

fastify.post('/api/query/stream', { preHandler: limitAsk }, async (request, reply) => {
  const body = (request.body || {}) as {
    channel?: string;
    question?: string;
    tone?: any;
    fresh?: boolean;
    agent?: boolean;
    turnstile?: string;
    snapshot?: string;
  };
  const channel = channelParam(body.channel);
  const question = textParam(body.question, 'question', limits.questionMaxChars);
  const agent = body.agent === true;
  if (agent && !(await verifyTurnstile(request, body.turnstile))) {
    reply.status(403);
    return { error: 'Não deu para confirmar que você é uma pessoa. Recarregue a página e tente de novo.' };
  }
  if (agent && !config.geminiApiKey) {
    reply.status(400);
    return { error: 'O modo profundo precisa da GEMINI_API_KEY.' };
  }
  if (agent) {
    const wait = consumeAgentQuestion(request);
    if (wait) {
      reply.header('Retry-After', String(wait)).status(429);
      return { error: `Você usou as ${limits.agentPerDay} perguntas do modo profundo de hoje. Libera de novo em ${channelRequestWaitText(wait)}.` };
    }
  }
  const releaseAgent = agent ? acquireAgentSlot(request) : null;
  if (agent && !releaseAgent) {
    reply.status(503);
    return { error: 'Muita gente usando o modo profundo agora. Tente de novo em instantes ou desligue o modo.' };
  }
  reply.raw.on('close', () => releaseAgent?.());
  const run = newRun({
    kind: 'question',
    mode: agent ? 'profundo' : 'normal',
    channel,
    question,
    who: await hashWho(limitKey(request)),
    ...(isAdmin(request) ? { admin: true } : {}),
    ...(typeof body.snapshot === 'string' && /^snap_[a-z0-9_]{1,40}$/i.test(body.snapshot) ? { snapshot: body.snapshot } : {})
  });

  reply.raw.setHeader('Content-Type', 'text/event-stream');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.setHeader('Connection', 'keep-alive');
  reply.raw.setHeader('Access-Control-Allow-Origin', '*');
  reply.raw.flushHeaders();

  let closed = false;
  reply.raw.on('close', () => (closed = true));
  const sendEvent = (event: any) => {
    if (!closed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // Mesma pergunta no mesmo canal: repete a resposta salva, sem GPU nem Gemini ("Refazer" pula e substitui)
  const key = cacheKey(channel, `${agent ? 'agente' : body.tone ?? 'auto'} ${question}`);
  const cached = body.fresh === true ? null : getCachedAnswer(key);
  if (cached) {
    cached.forEach(sendEvent);
    reply.raw.end();
    run.cached = true;
    saveRun(run);
    return;
  }

  const events: any[] = [];
  let usedAI = false;
  try {
    await withRun(run, async () => {
      if (agent) {
        if (!consumeGeminiBudget(limits.agentQuestionCost)) {
          throw new Error('O orçamento de IA de hoje acabou. O modo profundo volta amanhã.');
        }
        usedAI = true;
        // Fora da fila: o agente leva minutos; só o trabalho de GPU de cada busca entra nela
        await agentService.answerStream(
          channel,
          question,
          (event) => {
            events.push(event);
            sendEvent(event);
          },
          { runHeavy: (task) => heavyQueue.run(task), signal: { get aborted() { return closed; } } }
        );
      } else await heavyQueue.run(
        async () => {
          if (closed) return; // desistiu enquanto esperava na fila
          usedAI = consumeGeminiBudget();
          await ragService.answerQuestionStream(
            channel,
            question,
            (event) => {
              events.push(event);
              sendEvent(event);
            },
            { tone: body.tone || 'auto', topK: 8, useAI: usedAI }
          );
        },
        (position) => sendEvent({ type: 'queue', position })
      );
    });
    if (usedAI && events.some((e) => e.type === 'done') && !events.some((e) => e.type === 'error')) {
      setCachedAnswer(key, events);
    }
    const failed = events.find((e) => e.type === 'error');
    if (failed) run.error = String(failed.error ?? 'erro');
  } catch (err) {
    run.error = (err as Error).message;
    sendEvent({ type: 'error', error: (err as Error).message });
  } finally {
    releaseAgent?.();
    reply.raw.end();
    if (agent) run.tools = events.filter((e) => e.data?.tool).length;
    if (closed && !events.some((e) => e.type === 'done') && !run.error) run.error = 'cancelado pelo usuário';
    saveRun(run);
  }
});

const snapshotsDir = path.join(__dirname, '../../data/snapshots');
if (!fs.existsSync(snapshotsDir)) {
  fs.mkdirSync(snapshotsDir, { recursive: true });
}

fastify.post('/api/query/snapshot', { preHandler: limitSearch }, async (request, reply) => {
  const body = request.body as { id?: string; [key: string]: any };
  if (!body || typeof body.id !== 'string' || typeof body.query !== 'string' || !Array.isArray(body.sources)) {
    reply.status(400);
    return { error: 'O campo "id" é obrigatório.' };
  }

  const cleanId = body.id.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.join(snapshotsDir, `${cleanId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(body, null, 2), 'utf-8');
  return { success: true, id: cleanId };
});

fastify.get('/api/query/snapshot/:id', async (request, reply) => {
  const params = request.params as { id: string };
  const cleanId = params.id.replace(/[^a-zA-Z0-9_-]/g, '');
  const filePath = path.join(snapshotsDir, `${cleanId}.json`);

  if (!fs.existsSync(filePath)) {
    reply.status(404);
    return { error: 'Snapshot não encontrado.' };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    reply.status(500);
    return { error: 'Erro ao ler snapshot.' };
  }
});

fastify.get('/api/rag/3d-space', async (request, reply) => {
  const query = (request.query || {}) as { channel?: string; reload?: string };
  const channel = channelParam(query.channel);
  const forceReload = (query.reload === 'true' || query.reload === '1') && isAdmin(request);
  try {
    const space = await rag3DService.get3DSpace(channel, forceReload);
    return { count: space.count, points: await rag3DService.withRecency(channel, space.points) };
  } catch (err) {
    request.log.error(err);
    reply.status(500);
    return { error: (err as Error).message };
  }
});

fastify.post('/api/rag/3d-search', { preHandler: limitSearch }, async (request, reply) => {
  const body = (request.body || {}) as { channel?: string; query?: string; topK?: number };
  const channel = channelParam(body.channel);
  const query = textParam(body.query, 'query', 200);
  const topK = clampTopK(body.topK);

  try {
    const result = await rag3DService.search3D(channel, query, topK);
    return result;
  } catch (err) {
    request.log.error(err);
    reply.status(500);
    return { error: (err as Error).message };
  }
});

// Espaço de vídeos (um ponto por vídeo): calculado pelo py-embedder
fastify.get('/api/rag/3d-videos', async (request, reply) => {
  const query = (request.query || {}) as { channel?: string };
  const channel = channelParam(query.channel);
  const res = await fetch(`http://127.0.0.1:8000/space/videos?channel=${encodeURIComponent(channel)}`);
  reply.status(res.status);
  const data = (await res.json()) as { count?: number; points?: Array<{ videoId: string }> };
  if (!res.ok || !Array.isArray(data.points)) return data;
  return { ...data, points: await rag3DService.withRecency(channel, data.points) };
});

// Árvore de temas para a névoa do espaço 3D (o navegador escolhe a granularidade)
fastify.get('/api/rag/3d-topics', async (request, reply) => {
  const query = (request.query || {}) as { channel?: string };
  const channel = channelParam(query.channel);
  const res = await fetch(`http://127.0.0.1:8000/space/topics?channel=${encodeURIComponent(channel)}`);
  reply.status(res.status);
  return res.json();
});

// Layouts alternativos (o padrão vem de /api/rag/3d-space); os de UMAP podem levar ~1 min na primeira vez
fastify.get('/api/rag/3d-layout', { preHandler: limitSearch }, async (request, reply) => {
  const query = (request.query || {}) as { channel?: string; kind?: string; level?: string };
  const channel = channelParam(query.channel);
  const params = new URLSearchParams({ channel, kind: query.kind ?? '', level: query.level === 'videos' ? 'videos' : 'trechos' });
  // Layouts ainda não calculados rodam UMAP (pesado): entram na mesma fila das perguntas
  const res = await heavyQueue.run(() => fetch(`http://127.0.0.1:8000/space/layout?${params}`));
  reply.status(res.status);
  return res.json();
});

// Grade de ajustes do mapa (vizinhança × compactação), calculada em segundo plano no py-embedder
fastify.get('/api/rag/3d-layout-grid', { preHandler: limitSearch }, async (request, reply) => {
  const query = (request.query || {}) as { channel?: string; level?: string };
  const params = new URLSearchParams({ channel: channelParam(query.channel), level: query.level === 'videos' ? 'videos' : 'trechos' });
  const res = await fetch(`http://127.0.0.1:8000/space/layout-grid?${params}`);
  reply.status(res.status);
  return res.json();
});

// Frases de um vídeo com o tempo de cada uma (legenda do passeio pela trajetória no espaço 3D)
fastify.get('/api/rag/segments', { preHandler: limitSearch }, async (request, reply) => {
  const query = (request.query || {}) as { channel?: string; videoId?: string };
  const channel = channelParam(query.channel);
  const videoId = String(query.videoId ?? '');
  if (!/^@?[\w.-]+$/.test(channel) || channel.includes('..') || !/^[\w-]{6,20}$/.test(videoId)) {
    reply.status(400);
    return { error: 'Parâmetros inválidos.' };
  }
  const segments = await loadSegments(channel, videoId);
  reply.header('Cache-Control', 'public, max-age=3600');
  return { segments: segments.map((s) => [Math.round(s.startMs) / 1000, Math.round(s.durationMs) / 1000, s.text]) };
});

// Ações do espaço (pontes entre temas, vizinhos, fora da curva, vídeos gêmeos): calculadas no py-embedder
const SPACE_ACTIONS = new Set(['geometry', 'typical', 'bridge', 'neighbors', 'outliers', 'twins', 'spread', 'central']);
const intList = (value: unknown, max: number) =>
  Array.isArray(value) ? value.filter((v): v is number => Number.isInteger(v)).slice(0, max) : [];
fastify.post('/api/rag/3d-actions/:op', { preHandler: limitSearch }, async (request, reply) => {
  const { op } = request.params as { op: string };
  if (!SPACE_ACTIONS.has(op)) {
    reply.status(404);
    return { error: 'Ação desconhecida.' };
  }
  const body = (request.body || {}) as Record<string, unknown>;
  const channel = channelParam(body.channel);
  // O canal vira caminho de pasta no py-embedder: só nomes simples
  if (!/^@?[\w.-]+$/.test(channel) || channel.includes('..')) {
    reply.status(400);
    return { error: 'Canal inválido.' };
  }
  const anchors = (Array.isArray(body.anchors) ? body.anchors : []).slice(0, 10).map((a) => {
    const anchor = (a || {}) as Record<string, unknown>;
    return {
      id: typeof anchor.id === 'string' ? anchor.id.slice(0, 80) : undefined,
      text: typeof anchor.text === 'string' ? anchor.text.trim().slice(0, 200) : undefined,
      leaves: intList(anchor.leaves, 400)
    };
  });
  const payload = {
    channel,
    groups: (Array.isArray(body.groups) ? body.groups : []).slice(0, 80).map((g) => intList(g, 400)),
    leaves: intList(body.leaves, 400),
    anchors,
    steps: Number.isInteger(body.steps) ? body.steps : 6,
    id: typeof body.id === 'string' ? body.id.slice(0, 80) : '',
    limit: Number.isInteger(body.limit) ? body.limit : 10,
    level: body.level === 'videos' ? 'videos' : 'trechos'
  };
  const res = await heavyQueue.run(() =>
    fetch(`http://127.0.0.1:8000/space/actions/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
  );
  reply.status(res.status);
  return res.json();
});

// Palavras que resumem cada trecho e cada vídeo do canal (TF-IDF, calculadas com os temas), numa tabela só:
// o navegador carrega uma vez e usa no passeio, na lista da trajetória e ao passar o mouse
fastify.get('/api/rag/keywords', { preHandler: limitSearch }, async (request, reply) => {
  const channel = channelParam((request.query as { channel?: string } | undefined)?.channel);
  if (!/^@?[\w.-]+$/.test(channel) || channel.includes('..')) {
    reply.status(400);
    return { error: 'Canal inválido.' };
  }
  const res = await fetch('http://127.0.0.1:8000/space/keywords', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel })
  });
  reply.status(res.status);
  if (res.ok) reply.header('Cache-Control', 'public, max-age=600');
  return res.json();
});

fastify.post('/api/rag/3d-videos/search', { preHandler: limitSearch }, async (request, reply) => {
  const body = (request.body || {}) as { channel?: string; query?: string; topK?: number };
  const text = textParam(body.query, 'query', 200);
  const res = await fetch('http://127.0.0.1:8000/space/videos/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: channelParam(body.channel), text, topK: clampTopK(body.topK) })
  });
  reply.status(res.status);
  return res.json();
});

fastify.get('/api/ingest/status', { preHandler: requireAdmin }, async () => {
  return ingestEngine.getState();
});

// "Indexar pendentes": coloca o canal na fila geral (se já estiver nela, atualiza o limite)
fastify.post('/api/ingest/start', { preHandler: requireAdmin }, async (request) => {
  const body = (request.body || {}) as { channel?: string; limit?: number; batchSize?: number; includeLives?: boolean };
  const channel = channelParam(body.channel);
  const rawLimit = body.limit !== undefined ? body.limit : body.batchSize;
  // Ligar ou desligar as lives muda a lista de vídeos do canal: ela é relida do YouTube antes de indexar
  let refreshList = false;
  if (typeof body.includeLives === 'boolean') {
    const current = await readChannelSettings(channel);
    if (Boolean(current.includeLives) !== body.includeLives) {
      await writeChannelSettings(channel, { includeLives: body.includeLives });
      refreshList = true;
    }
  }
  if ((await readChannelSettings(channel)).captionsOnly) await writeChannelSettings(channel, { captionsOnly: false });
  const job = ingestEngine.enqueue(channel, Math.max(0, Number(rawLimit) || 0), false, { refreshList });
  return { success: true, message: 'Canal na fila de indexação.', job };
});

fastify.get('/api/ingest/channel-settings', { preHandler: requireAdmin }, async (request) => {
  const query = (request.query || {}) as { channel?: string };
  return readChannelSettings(channelParam(query.channel));
});

fastify.post('/api/ingest/stop', { preHandler: requireAdmin }, async () => {
  ingestEngine.pause();
  return { success: true, message: 'Fila pausada (o vídeo atual termina antes).' };
});

// Fila geral de indexação
// Leitura liberada: visitantes acompanham o canal que pediram; mexer na fila continua só com o admin
fastify.get('/api/ingest/queue', async () => ingestEngine.getQueue());

fastify.post('/api/ingest/queue/pause', { preHandler: requireAdmin }, async () => {
  ingestEngine.pause();
  return ingestEngine.getQueue();
});

fastify.post('/api/ingest/queue/resume', { preHandler: requireAdmin }, async () => {
  ingestEngine.resume();
  return ingestEngine.getQueue();
});

fastify.post('/api/ingest/queue/:id/move', { preHandler: requireAdmin }, async (request, reply) => {
  const { id } = request.params as { id: string };
  const { direction } = (request.body || {}) as { direction?: string };
  if (direction !== 'up' && direction !== 'down') {
    reply.status(400);
    return { error: 'direction deve ser "up" ou "down".' };
  }
  ingestEngine.move(id, direction);
  return ingestEngine.getQueue();
});

fastify.delete('/api/ingest/queue/:id', { preHandler: requireAdmin }, async (request, reply) => {
  const { id } = request.params as { id: string };
  if (!ingestEngine.remove(id)) reply.status(404);
  return ingestEngine.getQueue();
});

// Atualização diária: vídeos novos dos canais indexados entram na fila sozinhos
fastify.get('/api/ingest/auto', { preHandler: requireAdmin }, async () => getAutoIndexStatus());

fastify.post('/api/ingest/auto', { preHandler: requireAdmin }, async (request) => {
  const body = (request.body || {}) as { enabled?: boolean; hour?: number };
  return updateAutoIndex(body);
});

fastify.post('/api/ingest/auto/run', { preHandler: requireAdmin }, async () => {
  runAutoIndex().catch(() => {});
  return { ...getAutoIndexStatus(), running: true };
});

fastify.get('/api/ingest/events', { preHandler: requireAdmin }, (request, reply) => {
  reply.raw.setHeader('Content-Type', 'text/event-stream');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.setHeader('Connection', 'keep-alive');
  reply.raw.setHeader('Access-Control-Allow-Origin', '*');
  reply.raw.flushHeaders();

  reply.raw.write(`data: ${JSON.stringify({ type: 'state', data: ingestEngine.getState() })}\n\n`);

  const onState = (state: unknown) => {
    reply.raw.write(`data: ${JSON.stringify({ type: 'state', data: state })}\n\n`);
  };

  const onLog = (log: unknown) => {
    reply.raw.write(`data: ${JSON.stringify({ type: 'log', data: log })}\n\n`);
  };

  ingestEngine.on('state', onState);
  ingestEngine.on('log', onLog);

  request.raw.on('close', () => {
    ingestEngine.off('state', onState);
    ingestEngine.off('log', onLog);
  });
});

async function start() {
  try {
    if (process.env.ADMIN_TOKEN && !usableAdminToken(process.env.ADMIN_TOKEN)) {
      console.warn(`ADMIN_TOKEN ignorado: use pelo menos ${MIN_ADMIN_TOKEN_LENGTH} caracteres (openssl rand -hex 32).`);
    }
    startAutoIndexScheduler();
    await fastify.listen({ port: config.port, host: config.host });
    console.log(`\n🚀 Servidor yousaid rodando em: http://localhost:${config.port}\n`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

start();
