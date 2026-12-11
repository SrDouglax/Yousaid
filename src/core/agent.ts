import { FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel } from '@google/genai';
import { embedder } from './embedder.js';
import { vectorStore } from './vector-store.js';
import { cleanDescription } from './video-index.js';
import { getVideoInfo } from './video-info.js';
import { CATALOG_TOOLS, runCatalogTool } from './catalog.js';
import { annotate, loadSegments } from './transcript-time.js';
import { ragService, type QueryPlan, type RAGStreamCallback } from './rag.js';
import { config } from '../config.js';
import type { SearchResult } from '../types.js';
import { meterStream } from './runs.js';

/**
 * Modo agente (experimental, só admin): em vez de uma busca fixa seguida da resposta, a IA investiga a base
 * sozinha — busca trechos com as frases que quiser, lê a transcrição de um vídeo inteiro ou de um intervalo,
 * abre os detalhes de um vídeo e usa o catálogo — em quantas voltas precisar (até AGENT_MAX_STEPS).
 * Custa várias chamadas à Gemini por pergunta e é mais lento.
 */

const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS) || 8;
// Trechos por busca e caracteres de transcrição por leitura: o suficiente para ler sem estourar o contexto
// Resultados menores fazem o agente buscar mais vezes e sair mais caro (medido): ficam os tamanhos originais
const DEFAULT_PASSAGES = 8;
const MAX_PASSAGES = 15;
const PASSAGE_CHARS = 1400;
const TRANSCRIPT_CHARS = 14000;
// Fontes mostradas na interface (as mais relevantes de todas as buscas)
const MAX_SOURCES = 16;
// Texto da IA antes de uma chamada de ferramenta é narração ("vou procurar..."), não resposta: segura um pouco
const NARRATION_HOLD_CHARS = 240;

const clock = (seconds: number) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(Math.floor(seconds % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

const AGENT_TOOLS = [
  {
    name: 'buscar_trechos',
    description:
      'Busca por significado e por palavra exata nos trechos de fala (transcrições) de todos os vídeos do canal, com reranker. ' +
      'Devolve os trechos mais relevantes, com o início de cada frase marcado como [m:ss|segundos]. ' +
      'Faça várias buscas com frases diferentes: como a pessoa falaria no vídeo, sinônimos, apelidos, grafias erradas de legenda automática. ' +
      'Com video_ids, procura só dentro desses vídeos.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        consulta: { type: 'string', description: 'O que procurar (frase ou pergunta)' },
        variacoes: { type: 'array', items: { type: 'string' }, description: 'Até 4 outras formas de dizer a mesma coisa' },
        video_ids: { type: 'array', items: { type: 'string' }, description: 'Opcional: procurar só nesses vídeos' },
        limite: { type: 'integer', description: `Quantos trechos (padrão ${DEFAULT_PASSAGES}, máximo ${MAX_PASSAGES})` }
      },
      required: ['consulta']
    }
  },
  {
    name: 'ler_transcricao',
    description:
      'Lê a transcrição de um vídeo, frase a frase com [m:ss|segundos], a partir de um segundo. ' +
      `Cada leitura traz até ~${Math.round(TRANSCRIPT_CHARS / 1000)} mil caracteres; se houver mais, informa de onde continuar. ` +
      'Use para entender o contexto completo de um trecho, resumir um vídeo ou confirmar o que foi dito.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        video_id: { type: 'string' },
        de_segundos: { type: 'integer', description: 'Início (padrão 0)' },
        ate_segundos: { type: 'integer', description: 'Fim (opcional)' }
      },
      required: ['video_id']
    }
  },
  {
    name: 'detalhes_video',
    description: 'Título, data, duração, views, posição na ordem de publicação e descrição completa de um vídeo.',
    parametersJsonSchema: {
      type: 'object',
      properties: { video_id: { type: 'string' } },
      required: ['video_id']
    }
  },
  ...CATALOG_TOOLS
];

const systemPrompt = (channelHandle: string) => `Você é um agente de pesquisa sobre os vídeos do canal do YouTube ${channelHandle}.
Você tem ferramentas para investigar a base: buscar trechos de fala, ler transcrições, abrir detalhes de vídeos e consultar o catálogo completo (título, descrição e fala de todos os vídeos, com contagens e datas).

COMO TRABALHAR:
- Investigue antes de responder. Planeje, busque, leia e confirme, mas sem exagero: em geral 3 a 5 voltas bastam (limite de ${MAX_STEPS}). Pare assim que a resposta estiver confirmada nas fontes; não busque só para ter mais exemplos.
- Na primeira volta, lance de uma vez as buscas que planejou (várias frases e variações), em vez de uma busca por volta.
- Chame várias ferramentas NA MESMA VOLTA sempre que forem independentes (ex.: ler 4 transcrições de uma vez, ou 3 buscas com frases diferentes): as voltas são limitadas e cada volta a mais custa.
- As transcrições são legenda automática: nomes próprios vêm com grafia errada ou variando. Tente variações e confirme a grafia certa no título ou na descrição.
- Um trecho curto pode enganar: quando a resposta depender do contexto, leia a transcrição em volta (ler_transcricao) antes de concluir.
- Para contar, listar, datas, primeira/última vez, mais visto: use o catálogo (buscar_videos, listar_videos, contar_por_periodo).
- Nomes de pessoas: nunca invente. Só use um nome que esteja escrito (título, descrição) ou claramente falado no próprio vídeo; sem isso, diga "a apresentadora", "o parceiro" etc.
- Nunca junte dois nomes numa pessoa só (nada de "Felipe (Kaíque)"): nomes diferentes são pessoas diferentes. Descrições costumam ser copiadas de vídeos antigos; para dizer quem aparece num vídeo, vale o que é falado nele. Se as fontes discordam, fique com a fala do vídeo ou omita o nome.
- Para "o que está acontecendo agora" ou "ainda", confira os vídeos mais recentes e priorize-os.
- Pense em português. Não escreva texto para o usuário enquanto investiga. Quando tiver o suficiente, escreva só a resposta final.
- Se não encontrar, diga com honestidade o que procurou e que não achou nos vídeos.

A RESPOSTA FINAL:
- Comece com 2 a 3 frases que respondem direto (o nome, número ou fato pedido em **negrito**); depois os detalhes em tópicos.
- Cite os momentos com link: [Assistir aos m:ss](https://youtu.be/ID_DO_VIDEO?t=SEGUNDOS), usando o segundo da marca [m:ss|segundos] da frase em que a coisa é dita, junto com o nome do vídeo. Nunca mostre as marcas cruas.
- Nunca fale de ferramentas, buscas, transcrições, legendas ou trechos: fale como quem assistiu aos vídeos ("no vídeo X ele conta que...").
- Separe parágrafos e listas com linha em branco. Não use títulos com # : para separar partes, use uma linha curta em **negrito**.
- Hoje é ${new Date().toISOString().slice(0, 10)}.`;

interface AgentOptions {
  /** Envolve o trabalho de GPU (embedding/reranker) na fila do servidor */
  runHeavy?: <T>(task: () => Promise<T>) => Promise<T>;
  signal?: { aborted: boolean };
}

class AgentService {
  private ai: GoogleGenAI | null = null;

  private client(): GoogleGenAI {
    if (!config.geminiApiKey) throw new Error('GEMINI_API_KEY não está configurada no arquivo .env');
    this.ai ??= new GoogleGenAI({ apiKey: config.geminiApiKey });
    return this.ai;
  }

  async answerStream(channelHandle: string, question: string, onEvent: RAGStreamCallback, options: AgentOptions = {}): Promise<void> {
    const runHeavy = options.runHeavy ?? (<T>(task: () => Promise<T>) => task());
    const started = performance.now();
    const found = new Map<string, SearchResult>();
    const terms = new Set(ragService.contentWords(question));
    let calls = 0;

    const publishSources = () => {
      const sources = [...found.values()]
        .sort((a, b) => b.score - a.score)
        .filter((src, i, all) => all.findIndex((o) => o.videoId === src.videoId) === i)
        .slice(0, MAX_SOURCES);
      onEvent({ type: 'sources', sources, terms: [...terms] });
    };

    const tools: Record<string, (args: Record<string, any>) => Promise<unknown>> = {
      buscar_trechos: async (args) => {
        const consulta = String(args.consulta ?? '').trim();
        if (!consulta) return { erro: 'Informe a consulta.' };
        const variacoes = (Array.isArray(args.variacoes) ? args.variacoes : []).map(String).filter(Boolean).slice(0, 4);
        const limit = Math.min(MAX_PASSAGES, Math.max(1, Number(args.limite) || DEFAULT_PASSAGES));
        const videoIds = (Array.isArray(args.video_ids) ? args.video_ids : []).map(String).filter(Boolean).slice(0, 20);
        for (const w of ragService.contentWords([consulta, ...variacoes].join(' '))) terms.add(w);

        let passages: SearchResult[];
        if (videoIds.length) {
          const vectors = await runHeavy(() => embedder.embedBatch([consulta, ...variacoes]));
          const byVideo = await vectorStore.searchWithinVideos(channelHandle, vectors, videoIds, Math.ceil(limit / videoIds.length) + 1);
          passages = [...byVideo.values()].flat().sort((a, b) => b.score - a.score).slice(0, limit);
          await Promise.all(
            passages.map(async (p) => {
              p.timedText = annotate(await loadSegments(channelHandle, p.videoId).catch(() => []), p.startSeconds, p.endSeconds) ?? undefined;
            })
          );
        } else {
          const plan: QueryPlan = {
            rewritten: consulta,
            queries: variacoes,
            keywords: ragService.contentWords([consulta, ...variacoes].join(' ')).slice(0, 10),
            temporal: 'any',
            detectedStyle: 'agent',
            useCatalog: false,
            catalogTerms: []
          };
          passages = (await runHeavy(() => ragService.retrieve(channelHandle, consulta, plan, limit))).sources;
        }
        for (const p of passages) if (!found.has(p.id) || found.get(p.id)!.score < p.score) found.set(p.id, p);
        publishSources();
        return {
          trechos: passages.map((p) => ({
            video_id: p.videoId,
            video: p.videoTitle,
            data: p.publishedAt?.slice(0, 10) || p.timeAgoText || null,
            momento: `${clock(p.startSeconds)}–${clock(p.endSeconds)}`,
            link: `https://youtu.be/${p.videoId}?t=${Math.floor(p.startSeconds)}`,
            relevancia: p.score,
            fala: (p.timedText ?? p.text).slice(0, PASSAGE_CHARS)
          }))
        };
      },

      ler_transcricao: async (args) => {
        const videoId = String(args.video_id ?? '');
        const segments = await loadSegments(channelHandle, videoId).catch(() => []);
        if (!segments.length) return { erro: 'Esse vídeo não tem transcrição na base.' };
        const from = Math.max(0, Number(args.de_segundos) || 0);
        const until = Number(args.ate_segundos) || Infinity;
        const lines: string[] = [];
        let size = 0;
        let next: number | null = null;
        for (const s of segments) {
          const at = s.startMs / 1000;
          if (at < from - 1 || at >= until) continue;
          const line = `[${clock(at)}|${Math.floor(at)}] ${s.text.trim()}`;
          if (size + line.length > TRANSCRIPT_CHARS) {
            next = Math.floor(at);
            break;
          }
          lines.push(line);
          size += line.length + 1;
        }
        const last = segments[segments.length - 1];
        const title = (await vectorStore.getVideoChunks(channelHandle, videoId).catch(() => []))[0]?.videoTitle;
        return {
          video_id: videoId,
          ...(title ? { titulo: title } : {}),
          duracao: clock((last.startMs + last.durationMs) / 1000),
          transcricao: lines.join('\n'),
          ...(next !== null ? { continua_em_segundos: next } : { fim: true })
        };
      },

      detalhes_video: async (args) => {
        const info = await getVideoInfo(channelHandle, String(args.video_id ?? ''));
        return {
          ...info,
          description: cleanDescription(info.description, 3000) || undefined,
          link: `https://youtu.be/${info.videoId}`
        };
      }
    };

    const runTool = (name: string, args: Record<string, any>) =>
      (tools[name] ? tools[name](args) : runCatalogTool(channelHandle, name, args)).catch((err) => ({ erro: (err as Error).message }));

    onEvent({ type: 'step', stepName: 'agent', status: 'running', data: { message: 'Investigando a base do canal' } });

    const client = this.client();
    const contents: any[] = [{ role: 'user', parts: [{ text: question }] }];
    let thinking = true;
    let answer = '';

    /** Uma volta com a IA: repassa pensamentos e texto; devolve as chamadas de ferramenta pedidas */
    const turn = async (allowTools: boolean) => {
      const request = async () =>
        meterStream(config.agentModel, await client.models.generateContentStream({
          model: config.agentModel,
          contents,
          config: {
            systemInstruction: systemPrompt(channelHandle),
            tools: [{ functionDeclarations: AGENT_TOOLS }],
            ...(thinking
              ? { thinkingConfig: { includeThoughts: true, ...(config.agentThinking ? { thinkingLevel: config.agentThinking as ThinkingLevel } : {}) } }
              : {}),
            // Sem ferramentas: as declarações continuam (o histórico tem chamadas), mas ela tem de escrever
            ...(allowTools ? {} : { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } })
          }
        }));
      let stream;
      try {
        stream = await request();
      } catch (err) {
        // Modelo sem suporte a pensamento resumido: segue sem ele
        if (!thinking || !/think|thought/i.test((err as Error).message)) throw err;
        thinking = false;
        stream = await request();
      }

      const modelParts: any[] = [];
      const roundCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> = [];
      let held = '';
      let streaming = false;
      for await (const chunk of stream) {
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          modelParts.push(part);
          if (part.functionCall) {
            if (allowTools) roundCalls.push(part.functionCall);
          } else if (part.thought && part.text) {
            const title = part.text.match(/\*\*(.+?)\*\*/)?.[1] ?? part.text.trim().split('\n')[0].slice(0, 140);
            onEvent({ type: 'step', stepName: 'agent', status: 'running', data: { thought: title } });
          } else if (part.text) {
            // Segura o começo: se vier uma chamada logo depois, era narração e não vai para a resposta
            held += part.text;
            if (streaming) onEvent({ type: 'token', text: part.text });
            else if (held.length > NARRATION_HOLD_CHARS && !roundCalls.length) {
              streaming = true;
              onEvent({ type: 'token', text: held });
            }
          }
        }
      }
      return { modelParts, roundCalls, held, streaming };
    };

    for (let round = 0; round < MAX_STEPS && !options.signal?.aborted; round++) {
      const { modelParts, roundCalls, held, streaming } = await turn(true);
      if (!roundCalls.length) {
        if (!streaming && held) onEvent({ type: 'token', text: held });
        answer = held;
        break;
      }
      // Escreveu bastante e depois resolveu investigar mais: o texto sai da resposta
      if (streaming) onEvent({ type: 'reset' });
      else if (held.trim()) onEvent({ type: 'step', stepName: 'agent', status: 'running', data: { thought: held.trim().slice(0, 200) } });

      contents.push({ role: 'model', parts: modelParts });
      const responses: any[] = await Promise.all(
        roundCalls.map(async (call) => {
          const index = calls++;
          const args = (call.args ?? {}) as Record<string, any>;
          onEvent({ type: 'step', stepName: 'agent', status: 'running', data: { tool: { name: call.name, args, index } } });
          const result = await runTool(call.name ?? '', args);
          onEvent({ type: 'step', stepName: 'agent', status: 'running', data: { toolDone: { index, summary: summarize(result) } } });
          return { functionResponse: { id: call.id, name: call.name, response: { result } } };
        })
      );
      if (round === MAX_STEPS - 2) {
        responses.push({ text: 'Aviso: resta só mais uma volta de consultas. Depois dela, escreva a resposta final.' });
      }
      contents.push({ role: 'user', parts: responses });
    }

    // Acabaram as voltas (ou ela terminou sem texto): responde com o que já juntou, sem mais ferramentas
    if (!answer.trim() && !options.signal?.aborted) {
      const lastTurn = contents[contents.length - 1];
      const nudge = { text: 'Chega de consultas: escreva agora a resposta final para o usuário com o que você já encontrou.' };
      if (lastTurn.role === 'user') lastTurn.parts.push(nudge);
      else contents.push({ role: 'user', parts: [nudge] });
      const { held, streaming } = await turn(false);
      if (!streaming && held) onEvent({ type: 'token', text: held });
      answer = held;
    }

    // Fontes: primeiro os momentos citados na resposta, depois os trechos das buscas
    const cited = await citedMoments(channelHandle, answer).catch(() => [] as SearchResult[]);
    const sources = [...cited, ...[...found.values()].sort((a, b) => b.score - a.score)]
      .filter((src, i, all) => all.findIndex((o) => o.videoId === src.videoId) === i)
      .slice(0, MAX_SOURCES);
    if (sources.length) onEvent({ type: 'sources', sources, terms: [...terms] });

    onEvent({
      type: 'step',
      stepName: 'agent',
      status: 'completed',
      data: { calls, sources: sources.length, latencyMs: Math.round(performance.now() - started) }
    });
    if (!answer.trim() && !options.signal?.aborted) onEvent({ type: 'token', text: 'Não consegui chegar a uma resposta com o que encontrei nos vídeos.' });
    onEvent({ type: 'step', stepName: 'synthesis', status: 'completed' });
    onEvent({ type: 'done' });
  }
}

/** Trechos indexados que contêm os momentos citados na resposta (links youtu.be/ID?t=S), na ordem em que aparecem */
async function citedMoments(channelHandle: string, answer: string): Promise<SearchResult[]> {
  const links = [...answer.matchAll(/youtu\.be\/([\w-]{6,20})\?t=(\d+)/g)].map((m) => ({ videoId: m[1], at: Number(m[2]) }));
  const byVideo = new Map<string, Awaited<ReturnType<typeof vectorStore.getVideoChunks>>>();
  const out: SearchResult[] = [];
  for (const [i, { videoId, at }] of links.entries()) {
    if (!byVideo.has(videoId)) byVideo.set(videoId, await vectorStore.getVideoChunks(channelHandle, videoId));
    const chunk = byVideo.get(videoId)!.find((c) => at >= c.startSeconds - 1 && at < c.endSeconds);
    if (!chunk || out.some((o) => o.id === chunk.id)) continue;
    // Nota decrescente pela ordem de citação: a interface mostra na ordem da resposta
    out.push({ ...chunk, score: Number((1 - i / (links.length + 1)).toFixed(4)) });
  }
  return out;
}

/** Uma linha sobre o resultado de uma ferramenta, para a lista de atividades */
function summarize(result: any): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  if (result.erro) return String(result.erro);
  if (Array.isArray(result.trechos)) {
    const videos = new Set(result.trechos.map((t: any) => t.video_id)).size;
    return `${result.trechos.length} trechos em ${videos} ${videos === 1 ? 'vídeo' : 'vídeos'}`;
  }
  if (typeof result.transcricao === 'string') {
    const read = `${result.transcricao.split('\n').length} frases lidas${result.continua_em_segundos ? ' (continua)' : ''}`;
    return result.titulo ? `${result.titulo} · ${read}` : read;
  }
  if (typeof result.videos_encontrados === 'number') return `${result.videos_encontrados} de ${result.total_de_videos_no_canal} vídeos`;
  if (typeof result.videos_no_periodo === 'number') return `${result.videos_no_periodo} vídeos`;
  if (Array.isArray(result.periodos)) return `${result.periodos.length} períodos`;
  if (result.title) return String(result.title);
  return undefined;
}

export const agentService = new AgentService();
