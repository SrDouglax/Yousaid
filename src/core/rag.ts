import path from 'node:path';
import fs from 'node:fs/promises';
import { FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel } from '@google/genai';
import { embedder } from './embedder.js';
import { vectorStore } from './vector-store.js';
import { searchVideoIndex, cleanDescription } from './video-index.js';
import { getCachedDetails } from './video-info.js';
import { SearchResult } from '../types.js';
import { CATALOG_TOOLS, runCatalogTool, searchVideos } from './catalog.js';
import { annotate, loadSegments } from './transcript-time.js';
import { config } from '../config.js';
import { meter, meterStream } from './runs.js';

export interface RAGAnswer {
  answer: string;
  sources: SearchResult[];
  rewrittenQuery?: string;
  channelTone?: string;
}

export interface RAGStreamEvent {
  /** reset: o modo agente descarta o texto já enviado (era narração, não resposta) */
  type: 'step' | 'sources' | 'token' | 'reset' | 'done' | 'error';
  stepName?: 'rewrite' | 'embed' | 'search' | 'synthesis' | 'agent';
  status?: 'running' | 'completed';
  data?: any;
  text?: string;
  sources?: SearchResult[];
  /** Palavras a destacar nos trechos encontrados */
  terms?: string[];
  error?: string;
}

/** Como a pergunta vira busca: várias formas de dizer a mesma coisa + palavras exatas + se é sobre o agora */
export interface QueryPlan {
  rewritten: string;
  queries: string[];
  keywords: string[];
  temporal: 'current' | 'any';
  detectedStyle: string;
  /** Pergunta sobre o conjunto de vídeos (contar, listar, primeiro, mais visto, por período): a IA usa o catálogo */
  useCatalog: boolean;
  /** Sem IA: o assunto da pergunta de contagem, para procurar direto no catálogo */
  catalogTerms: string[];
}

export type RAGStreamCallback = (event: RAGStreamEvent) => void;

export type ChannelTone =
  | 'auto'
  | 'first_person_vlog'
  | 'educational_technical'
  | 'third_person_news'
  | 'disabled';

// Perguntas sobre o momento atual: só nelas os vídeos recentes ganham peso extra
const CURRENT_RE = /(?<!\p{L})(agora|atualmente|hoje em dia|ainda|últim[oa]s?|ultim[oa]s?|recente(mente)?|mais novo|atual)(?!\p{L})/iu;
// Pergunta que pede para contar ou listar vídeos (usada quando não há IA para planejar a busca)
const CATALOG_RE = /(?<!\p{L})(quant[oa]s|quais|lista[r]?|liste|todos os|todas as)(?!\p{L}).*(?<!\p{L})v[íi]deos?(?!\p{L})/iu;
// Palavras da pergunta de contagem que não são o assunto
const CATALOG_STOP = new Set(['videos', 'video', 'canal', 'serie', 'series', 'quantos', 'quantas', 'quais', 'liste', 'listar', 'lista', 'todos', 'todas', 'feito', 'fez', 'fizeram', 'postou', 'lancou', 'sobre']);
const CATALOG_LIST_MAX = 80;
// Idas e voltas às ferramentas do catálogo antes de a IA ter de responder
const MAX_TOOL_ROUNDS = 5;
const stripAccents = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// Quantos candidatos o reranker lê (cada um é ~1 000 caracteres)
const RERANK_POOL = 60;
const CONTEXT_CHARS = 350;
const RERANK_WEIGHT = 0.6;
const VIDEO_MATCH_BONUS = 0.06;

// Palavras comuns que não ajudam a achar o trecho (nem valem destaque)
const STOP_WORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos', 'em', 'na', 'no', 'nas', 'nos',
  'que', 'se', 'ou', 'e', 'ele', 'ela', 'eles', 'elas', 'está', 'esteve', 'estava', 'qual', 'quais', 'como',
  'quando', 'onde', 'para', 'pra', 'por', 'com', 'sem', 'dele', 'dela', 'isso', 'esse', 'essa', 'este', 'esta',
  'foi', 'ser', 'tem', 'têm', 'mais', 'muito', 'sobre', 'já', 'ainda', 'sua', 'seu', 'suas', 'seus', 'the', 'and',
  'nome', 'eram', 'era', 'tinha', 'tinham', 'teve', 'tiveram', 'fez', 'fizeram', 'faz', 'fazem', 'são', 'sao', 'nosso',
  'nossa', 'gente', 'vez', 'vezes', 'coisa', 'algum', 'alguma', 'qualquer', 'quem', 'porque', 'por que', 'aquele',
  'aquela', 'deles', 'delas', 'lhe', 'minha', 'meu', 'você', 'voce', 'vocês'
]);

export class RAGService {
  private ai: GoogleGenAI | null = null;

  private getClient(): GoogleGenAI {
    if (!this.ai) {
      if (!config.geminiApiKey) {
        throw new Error('GEMINI_API_KEY não está configurada no arquivo .env');
      }
      this.ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    }
    return this.ai;
  }

  async loadRecentVideos(channelHandle: string): Promise<any[]> {
    try {
      const cleanHandle = channelHandle.replace(/^@/, '');
      const metaPath = path.join(config.dataDir, 'channels', cleanHandle, 'metadata.json');
      const content = await fs.readFile(metaPath, 'utf-8');
      const parsed = JSON.parse(content);
      return Array.isArray(parsed.videos) ? parsed.videos.slice(0, 8) : [];
    } catch {
      return [];
    }
  }

  /** Palavras da pergunta que valem busca e destaque (sem palavras comuns) */
  contentWords(text: string): string[] {
    return [
      ...new Set(
        text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s]/gu, ' ')
          .split(/\s+/)
          .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
      )
    ];
  }

  async planQuery(question: string, channelHandle: string, tone: ChannelTone = 'auto'): Promise<QueryPlan> {
    const temporal: QueryPlan['temporal'] = CURRENT_RE.test(question) ? 'current' : 'any';
    const fallback: QueryPlan = {
      rewritten: question,
      queries: [],
      keywords: this.contentWords(question),
      temporal,
      detectedStyle: 'literal',
      useCatalog: CATALOG_RE.test(question),
      catalogTerms: this.contentWords(question).filter((w) => !CATALOG_STOP.has(stripAccents(w)))
    };
    if (tone === 'disabled' || !config.geminiApiKey) return fallback;

    const toneInstruction =
      tone === 'first_person_vlog'
        ? 'Escreva as frases em PRIMEIRA PESSOA, como falas espontâneas de vlog.'
        : tone === 'educational_technical'
          ? 'Escreva as frases com os termos conceituais e técnicos que um instrutor usaria.'
          : tone === 'third_person_news'
            ? 'Escreva as frases em termos factuais, jornalísticos, em 3ª pessoa.'
            : 'Escreva as frases no jeito em que o criador falaria no vídeo (vlog: 1ª pessoa, informal; tutorial: termos técnicos; notícia: factual).';

    try {
      const response = meter(config.lightModel, await this.getClient().models.generateContent({
        model: config.lightModel,
        contents: `Você prepara a busca nas transcrições dos vídeos do canal do YouTube ${channelHandle}.
As transcrições são falas espontâneas de legenda automática (nomes próprios podem vir com grafia errada).
Pergunta do usuário: "${question}"

Responda em JSON com:
- "queries": 3 frases curtas e diferentes entre si que poderiam aparecer na fala do vídeo que responde à pergunta. Varie o vocabulário: sinônimos, diminutivos, apelidos, termos do contexto (ex.: para o nome de um bicho de estimação, fale do bicho, do nome dele, de quando ele chegou ou morreu). ${toneInstruction}
- "keywords": até 6 palavras para busca exata: substantivos e nomes centrais da pergunta com variações (diminutivo, plural). Nada genérico.
- "temporal": "current" se a pergunta é sobre a situação atual ou mais recente (onde está agora, último vídeo, ainda faz); senão "any".
- "catalog": true se a resposta depende do CONJUNTO de vídeos do canal: contar ou listar vídeos (sobre um assunto ou não), a primeira ou a última vez que algo foi dito ou apareceu, quantas vezes uma palavra ou assunto aparece, o primeiro/último/mais visto/mais longo, datas, em que ano/mês, comparação entre períodos. Senão false.`,
        config: { responseMimeType: 'application/json', temperature: 0.3 }
      }));
      const parsed = JSON.parse(response.text ?? '{}');
      const queries = (Array.isArray(parsed.queries) ? parsed.queries : [])
        .map((q: unknown) => String(q).trim())
        .filter((q: string) => q.length > 3)
        .slice(0, 3);
      const keywords = [
        ...new Set(
          [...(Array.isArray(parsed.keywords) ? parsed.keywords : []), ...fallback.keywords]
            .map((k: unknown) => String(k).toLowerCase().trim())
            .filter((k: string) => k.length > 2 && !STOP_WORDS.has(k))
        )
      ].slice(0, 10) as string[];
      return {
        rewritten: queries[0] ?? question,
        queries,
        keywords,
        temporal: parsed.temporal === 'current' || temporal === 'current' ? 'current' : 'any',
        detectedStyle: tone,
        useCatalog: parsed.catalog === true,
        catalogTerms: fallback.catalogTerms
      };
    } catch {
      return { ...fallback, detectedStyle: 'fallback' };
    }
  }

  calculateRecencyBoost(
    publishedAt: string | undefined,
    channelIndex: number | undefined
  ): { multiplier: number; label: string } {
    if (channelIndex !== undefined) {
      if (channelIndex === 0) return { multiplier: 1.6, label: 'Último vídeo do canal (#1)' };
      if (channelIndex <= 2) return { multiplier: 1.45, label: `Top ${channelIndex + 1} mais recente` };
      if (channelIndex <= 6) return { multiplier: 1.3, label: `Top 7 mais recente` };
      if (channelIndex <= 15) return { multiplier: 1.15, label: `Recente (< 1 mês)` };
      if (channelIndex > 150) return { multiplier: 0.65, label: `Vídeo antigo (#${channelIndex + 1})` };
      if (channelIndex > 80) return { multiplier: 0.75, label: `Vídeo antigo (#${channelIndex + 1})` };
    }

    if (!publishedAt) return { multiplier: 1.0, label: 'Data indefinida' };
    const date = new Date(publishedAt).getTime();
    if (Number.isNaN(date)) return { multiplier: 1.0, label: 'Data inválida' };

    const daysAgo = Math.max(0, (Date.now() - date) / (1000 * 60 * 60 * 24));

    if (daysAgo <= 7) return { multiplier: 1.5, label: 'Super recente (< 7d)' };
    if (daysAgo <= 30) return { multiplier: 1.35, label: 'Recente (< 30d)' };
    if (daysAgo <= 90) return { multiplier: 1.2, label: 'Últimos 3 meses' };
    if (daysAgo <= 180) return { multiplier: 1.05, label: 'Últimos 6 meses' };
    if (daysAgo <= 365) return { multiplier: 0.85, label: 'Mais de 6 meses atrás' };
    return { multiplier: 0.65, label: 'Antigo (> 1 ano)' };
  }

  applyRecencyWeighting(sources: SearchResult[], enabled = true): SearchResult[] {
    if (!enabled) return sources;

    return sources
      .map((src) => {
        const boost = this.calculateRecencyBoost(src.publishedAt, src.channelIndex);
        return {
          ...src,
          score: Number((src.score * boost.multiplier).toFixed(4)),
          recencyBoost: boost.multiplier
        };
      })
      .sort((a, b) => b.score - a.score);
  }

  mergeTexts(textA: string, textB: string): string {
    const wordsA = textA.trim().split(/\s+/);
    const wordsB = textB.trim().split(/\s+/);
    const maxOverlap = Math.min(20, wordsA.length, wordsB.length);

    for (let len = maxOverlap; len >= 2; len--) {
      const suffix = wordsA.slice(-len).join(' ').toLowerCase().replace(/[.,!?;:"]/g, '');
      const prefix = wordsB.slice(0, len).join(' ').toLowerCase().replace(/[.,!?;:"]/g, '');
      if (suffix === prefix) {
        return wordsA.join(' ') + ' ' + wordsB.slice(len).join(' ');
      }
    }
    return textA.trim() + ' ' + textB.trim();
  }

  mergeContiguousChunks(sources: SearchResult[]): SearchResult[] {
    if (sources.length <= 1) return sources;

    const videoGroups = new Map<string, SearchResult[]>();
    for (const src of sources) {
      const list = videoGroups.get(src.videoId) || [];
      list.push(src);
      videoGroups.set(src.videoId, list);
    }

    const mergedResults: SearchResult[] = [];

    for (const [, group] of videoGroups) {
      group.sort((a, b) => a.startSeconds - b.startSeconds);

      let current: SearchResult = { ...group[0] };

      for (let i = 1; i < group.length; i++) {
        const next = group[i];
        if (next.startSeconds <= current.endSeconds + 12) {
          current.text = this.mergeTexts(current.text, next.text);
          current.endSeconds = Math.max(current.endSeconds, next.endSeconds);
          current.score = Math.max(current.score, next.score);
          current.isMerged = true;
          current.mergedCount = (current.mergedCount || 1) + 1;
          current.originalChunkIds = [
            ...(current.originalChunkIds || [current.id]),
            next.id
          ];
        } else {
          mergedResults.push(current);
          current = { ...next };
        }
      }
      mergedResults.push(current);
    }

    return mergedResults.sort((a, b) => b.score - a.score);
  }

  formatDateLabel(publishedAt?: string, timeAgoText?: string): string {
    if (timeAgoText) return timeAgoText;
    if (!publishedAt) return 'Data não informada';
    try {
      const d = new Date(publishedAt);
      if (Number.isNaN(d.getTime())) return publishedAt;
      return d.toLocaleDateString('pt-BR');
    } catch {
      return publishedAt;
    }
  }

  buildPrompt(
    channelHandle: string,
    question: string,
    sources: SearchResult[],
    recentVideos: any[] = [],
    withCatalog = false
  ): string {
    const contextText = sources
      .map((src, idx) => {
        const dateStr = this.formatDateLabel(src.publishedAt, src.timeAgoText);
        const viewsStr = src.viewsText ? ` • 👁️ ${src.viewsText}` : '';
        const mergedStr = src.isMerged ? ` • 🔗 ${src.mergedCount} blocos contíguos fundidos` : '';
        const rankStr =
          src.channelIndex !== undefined
            ? ` • [Posição no canal: #${src.channelIndex + 1}${src.channelIndex === 0 ? ' - VÍDEO MAIS RECENTE' : ''}]`
            : '';
        const descStr = src.videoDescription ? `\nDescrição do vídeo: "${src.videoDescription}"` : '';
        const body = [
          src.contextBefore && `(…antes) ${src.contextBefore}`,
          `>>> ${src.timedText ?? src.text} <<<`,
          src.contextAfter && `${src.contextAfter} (depois…)`
        ]
          .filter(Boolean)
          .join('\n');

        return `[Fonte ${idx + 1}] (📅 ${dateStr}${viewsStr}${rankStr}${mergedStr})
Vídeo: "${src.videoTitle}"${descStr}
Momento: ${src.url}
Texto transcrito (o trecho encontrado está entre >>> <<<${src.timedText ? '; [m:ss|segundos] marca o início de cada frase' : ''}):
${body}`;
      })
      .join('\n\n');

    const recentTimeline =
      recentVideos.length > 0
        ? `\nCRONOLOGIA DOS VÍDEOS MAIS RECENTES LANÇADOS NO CANAL:\n` +
          recentVideos
            .slice(0, 5)
            .map((v, i) => `${i + 1}. "${v.title}" (${v.timeAgoText || 'recente'})`)
            .join('\n') +
          '\n'
        : '';

    const catalogSection = `
CATÁLOGO DO CANAL (ferramentas):
Os trechos de fala abaixo são só os mais parecidos com a pergunta: cobrem uma parte pequena dos vídeos. Você tem as ferramentas buscar_videos, listar_videos e contar_por_periodo, que cobrem TODOS os vídeos (título, descrição e fala).
Use as ferramentas sempre que a resposta depender do conjunto de vídeos: contar ou listar vídeos, a primeira ou a última vez que algo foi dito ou apareceu, quantas vezes, em que vídeos uma palavra aparece, datas, o mais visto/longo, comparação entre períodos. Para perguntas sobre o conteúdo (o que foi dito, opinião, explicação), os trechos bastam: não chame ferramentas.
Perguntas sobre QUEM faz o canal (apresentadores, anfitriões, elenco, fixos, quem participa sempre) também usam as ferramentas: os trechos de fala quase nunca dizem isso de forma direta.
- Procure nas descrições dos vídeos recentes por termos como "anfitriões", "apresentadores", "apresentação", "elenco", "com", "participação" (buscar_videos com onde=["descricao"], ordenar="recentes"): o campo "contexto" traz o texto em volta, que costuma ter a lista de nomes.
- Confirme quem é fixo contando em quantos vídeos recentes cada nome é falado (buscar_videos com o nome, onde=["fala"], desde uma data recente): quem aparece em quase todos é fixo; quem aparece em alguns é participação frequente; nome no título geralmente é convidado.
- Nomes da fala vêm de legenda automática: não junte duas pessoas num nome só nem invente nomes, sobrenomes ou apelidos; use exatamente a grafia da descrição quando houver.
- Além dos fixos, cite quem aparece com frequência (nomes que se repetem nos títulos ou na fala de vários episódios recentes), separado dos fixos.
${
  withCatalog
    ? 'Esta pergunta é sobre o conjunto de vídeos: use as ferramentas antes de responder.\n'
    : 'Esta pergunta parece ser sobre o conteúdo do que foi dito: responda pelos trechos, SEM ferramentas, a menos que ela peça uma contagem, uma lista de vídeos, datas ou a primeira/última vez de algo.\n'
}- Chame as ferramentas antes de escrever qualquer texto da resposta. Pode chamar mais de uma (ex.: primeiro no título, depois na fala).
- Corrija a grafia do assunto antes de buscar ("incensíveis" pode ser "Invencível") e passe variações e o nome em inglês quando fizer sentido. Para uma palavra exata (ex.: "a primeira vez que ele falou X"), use palavra_inteira.
- "Vídeos sobre X" costuma ser X no título; diga também quantos citam X só na descrição ou na fala, separados.
- Na resposta, dê o número em negrito, liste os vídeos com link (o link de fala já aponta para o momento) e deixe claro de onde veio a contagem (título, descrição ou fala). Se algum resultado for claramente coincidência de palavras, não conte e diga que ficou de fora.
- Hoje é ${new Date().toISOString().slice(0, 10)}.
`;

    return `Você é um assistente especializado que responde perguntas com base estrita no conhecimento dos vídeos do criador (${channelHandle}).
Responda a pergunta do usuário utilizando APENAS o contexto fornecido abaixo.
Se a informação não estiver no contexto, diga honestamente que não encontrou isso nos vídeos do canal.

DIRETRIZES DE FORMATAÇÃO E APRESENTAÇÃO:
1. NUNCA gere uma única parede densa e contínua de texto. A resposta deve ser limpa, agradável e fácil de escanear.
2. Inicie com um parágrafo inicial curto e direto (2 a 3 frases) sintetizando a resposta principal.
3. Organize os detalhes, preferências, passos ou momentos usando tópicos com bullet points (- ) ou listas numeradas (1. , 2. ).
4. Destaque palavras-chave, pratos, termos importantes e conclusões em negrito (**termo**).
5. Sempre que citar uma fala ou trecho, forneça o link com timestamp exato no formato Markdown: [Assistir aos mm:ss](URL) posicionado de forma elegante ao final da frase ou do tópico, junto com o nome do vídeo entre aspas ou parênteses.
   Quando o texto tiver marcas [m:ss|segundos], use a marca da frase em que a coisa citada é dita: o rótulo é o m:ss dela e o link é https://youtu.be/ID_DO_VIDEO?t=SEGUNDOS (troque o t= do link do "Momento" pelos segundos da marca). Nunca mostre as marcas na resposta.
6. Separe parágrafos e listas com uma linha em branco para manter a respiração do texto.

SOBRE OS TRECHOS:
- Os textos vêm de legendas automáticas: nomes próprios podem aparecer com grafia errada ou variando entre trechos (ex.: "Tiaguinho", "tiago zinho" e "Chiaguinho" podem ser o mesmo nome). Use o título e a descrição do vídeo para descobrir a grafia certa e use SÓ a grafia certa na resposta.
- NUNCA mencione legendas, transcrições, trechos, fontes, grafias erradas, contexto ou qualquer detalhe técnico de como a informação foi obtida. Fale naturalmente, como quem assistiu aos vídeos (ex.: "no vídeo X eles contam que...").
- Responda de forma direta primeiro (ex.: o nome pedido em negrito) e depois dê o contexto.

${recentTimeline}${catalogSection}
DIRETRIZ DE EVOLUÇÃO TEMPORAL E ESTADO ATUAL:
1. As opiniões, localização geográfica, viagens e rotinas do criador evoluem ao longo do tempo.
2. Só quando a pergunta é sobre o momento atual: observe atentamente a data de publicação, a posição na cronologia (#1 é o mais novo) e o tempo relativo de cada fonte. Se houver divergência entre vídeos antigos (ex: 8 meses atrás) e vídeos recentes (ex: dias atrás), SEMPRE PRIORIZE o vídeo mais RECENTE como a verdade e situação atual.
3. Se a pergunta for sobre "onde ele está agora", "qual a última vez" ou "ele ainda está lá", verifique os vídeos mais recentes. Por exemplo, se os vídeos recentes mostram o criador numa cidade e vídeos de meses atrás mostram outra, afirme que ele está na mais recente e explique que os relatos antigos pertencem a outra fase.
4. Explique a linha do tempo com clareza para o usuário quando relevante.

Contexto dos vídeos (ordenados por relevância):
${contextText}

Pergunta do Usuário:
${question}
`;
  }

  /**
   * Traz o trecho mais parecido com a pergunta de cada vídeo recente cujo título casa com ela
   * (ou dos 2 últimos, em perguntas sobre o momento atual). Usa os vetores já gravados.
   */
  async injectRecentVideoCandidates(
    channelHandle: string,
    plan: QueryPlan,
    vectors: number[][],
    recentVideos: any[]
  ): Promise<SearchResult[]> {
    if (!recentVideos || recentVideos.length === 0) return [];

    const picked = recentVideos.slice(0, 6).flatMap((v, i) => {
      const titleLower = (v.title || '').toLowerCase();
      const matches = plan.keywords.some((k) => titleLower.includes(k)) || (plan.temporal === 'current' && i <= 1);
      return matches ? [{ video: v, channelIndex: i }] : [];
    });
    if (picked.length === 0) return [];

    try {
      const best = await vectorStore.searchWithinVideos(channelHandle, vectors, picked.map((p) => p.video.id));
      return picked.flatMap(({ video, channelIndex }) => {
        const chunk = best.get(video.id)?.[0];
        if (!chunk) return [];
        return [
          {
            ...chunk,
            publishedAt: video.publishedAt || chunk.publishedAt,
            viewsText: video.viewsText,
            timeAgoText: video.timeAgoText,
            durationSeconds: video.durationSeconds,
            channelIndex
          }
        ];
      });
    } catch {
      return [];
    }
  }

  /** Fim do trecho anterior e começo do seguinte de cada fonte, para a resposta não perder o fio */
  private async attachNeighbors(channelHandle: string, sources: SearchResult[]): Promise<void> {
    const videos = [...new Set(sources.map((s) => s.videoId))];
    const chunksByVideo = new Map(
      await Promise.all(videos.map(async (id) => [id, await vectorStore.getVideoChunks(channelHandle, id)] as const))
    );
    for (const src of sources) {
      const chunks = chunksByVideo.get(src.videoId) ?? [];
      const prev = [...chunks].reverse().find((c) => c.endSeconds <= src.startSeconds + 2 && c.startSeconds < src.startSeconds);
      const next = chunks.find((c) => c.startSeconds >= src.endSeconds - 2 && c.endSeconds > src.endSeconds);
      if (prev) src.contextBefore = prev.text.slice(-CONTEXT_CHARS).replace(/^\S*\s/, '');
      if (next) src.contextAfter = next.text.slice(0, CONTEXT_CHARS).replace(/\s\S*$/, '');
    }
  }

  /**
   * Busca em etapas:
   * 1. a pergunta e as variações do plano viram vetores; cada trecho fica com o melhor cosseno entre eles
   * 2. palavra exata (BM25) com as palavras-chave
   * 3. vídeos cujo título + descrição casam com a pergunta trazem seus melhores trechos
   * 4. o reranker lê pergunta e trecho juntos (com título e descrição do vídeo) e reordena
   * 5. peso de recência só em perguntas sobre o momento atual
   */
  async retrieve(
    channelHandle: string,
    question: string,
    plan: QueryPlan,
    topK: number,
    onEmbedded?: (info: { dim: number; latencyMs: number; queries: number }) => void
  ): Promise<{ sources: SearchResult[]; recentVideos: any[]; stats: { candidates: number; videoMatches: number; reranked: boolean } }> {
    const startEmbed = performance.now();
    const texts = [...new Set([question, ...plan.queries].map((t) => t.replace(/[\n\r]+/g, ' ').trim()))];
    const vectors = await embedder.embedBatch(texts);
    onEmbedded?.({ dim: vectors[0]?.length ?? 0, latencyMs: Math.round(performance.now() - startEmbed), queries: texts.length });

    const [chunkHits, videoHits, recentVideos, details] = await Promise.all([
      vectorStore.search(channelHandle, vectors, 50, [question, ...plan.keywords].join(' ')),
      searchVideoIndex(channelHandle, vectors, 8),
      this.loadRecentVideos(channelHandle),
      getCachedDetails(channelHandle).catch(() => ({}) as Record<string, any>)
    ]);
    const [videoChunks, recentCandidates] = await Promise.all([
      videoHits.length
        ? vectorStore.searchWithinVideos(channelHandle, vectors, videoHits.map((v) => v.videoId), 2)
        : Promise.resolve(new Map<string, SearchResult[]>()),
      this.injectRecentVideoCandidates(channelHandle, plan, vectors, recentVideos)
    ]);

    // Um trecho pode vir de várias buscas: fica a primeira ocorrência
    const seen = new Set<string>();
    const pool = [
      ...chunkHits.slice(0, RERANK_POOL - videoHits.length * 2 - recentCandidates.length),
      ...[...videoChunks.values()].flat(),
      ...recentCandidates
    ]
      .filter((s) => !seen.has(s.id) && seen.add(s.id))
      .map((s) => {
        // Vídeo cujo título/descrição casa com a pergunta: bônus pela posição, como o da palavra exata
        const videoRank = videoHits.findIndex((v) => v.videoId === s.videoId);
        const bonus = videoRank >= 0 ? VIDEO_MATCH_BONUS * (1 - videoRank / videoHits.length) : 0;
        return { ...s, rawScore: s.score, score: s.score + bonus };
      });

    const describe = (videoId: string) => cleanDescription(details[videoId]?.description);
    const rerankScores = await embedder.rerank(
      question,
      pool.map((s) => [s.videoTitle, describe(s.videoId)].filter(Boolean).join(' — ') + '\n' + s.text)
    );
    // O reranker é pequeno (cabe no disco): a nota final mistura a dele com a da busca, cada uma normalizada no grupo
    const normalize = (values: number[]) => {
      const min = Math.min(...values);
      const span = Math.max(...values) - min || 1;
      return values.map((v) => (v - min) / span);
    };
    const first = normalize(pool.map((s) => s.score));
    const reranked = rerankScores ? normalize(rerankScores) : null;
    const scored = pool.map((s, i) => ({
      ...s,
      score: Number((reranked ? RERANK_WEIGHT * reranked[i] + (1 - RERANK_WEIGHT) * first[i] : s.score).toFixed(4))
    }));

    const weighted = plan.temporal === 'current' ? this.applyRecencyWeighting(scored) : scored.sort((a, b) => b.score - a.score);
    const sources = this.mergeContiguousChunks(weighted.slice(0, topK * 2)).slice(0, topK);
    for (const src of sources) src.videoDescription = describe(src.videoId) || undefined;
    await Promise.all([
      this.attachNeighbors(channelHandle, sources).catch(() => {}),
      // Frases com o próprio início: a IA cita o segundo em que a coisa é dita, não o começo do trecho (~1 min)
      ...sources.map(async (src) => {
        const segments = await loadSegments(channelHandle, src.videoId).catch(() => []);
        src.timedText = annotate(segments, src.startSeconds, src.endSeconds) ?? undefined;
      })
    ]);

    return {
      sources,
      recentVideos,
      stats: { candidates: pool.length, videoMatches: videoHits.length, reranked: rerankScores !== null }
    };
  }

  /**
   * Gera a resposta com as ferramentas do catálogo à mão: se a IA pedir buscas/listas/contagens, recebe os
   * resultados e continua; o texto vai saindo em streaming. Até MAX_TOOL_ROUNDS idas e voltas; depois disso
   * ela tem de responder com o que tiver.
   */
  private async generateWithTools(
    channelHandle: string,
    prompt: string,
    onToken: (text: string) => void,
    onCall?: (name: string, args: Record<string, unknown>) => void
  ): Promise<void> {
    const client = this.getClient();
    const contents: any[] = [{ role: 'user', parts: [{ text: prompt }] }];
    const results: Array<{ name: string; args: unknown; result: unknown }> = [];
    let wrote = false;
    const emit = (text: string) => {
      wrote = true;
      onToken(text);
    };
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const stream = meterStream(config.answerModel, await client.models.generateContentStream({
        model: config.answerModel,
        contents,
        config: {
          ...(config.answerThinking ? { thinkingConfig: { thinkingLevel: config.answerThinking as ThinkingLevel } } : {}),
          tools: [{ functionDeclarations: CATALOG_TOOLS }],
          // Na última volta as ferramentas continuam declaradas (o histórico tem chamadas), mas ela tem de responder
          ...(round === MAX_TOOL_ROUNDS ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } } : {})
        }
      }));
      const modelParts: any[] = [];
      const calls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> = [];
      for await (const chunk of stream) {
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          modelParts.push(part);
          if (part.functionCall) calls.push(part.functionCall);
          else if (part.text && !part.thought) emit(part.text);
        }
      }
      if (!calls.length) break;
      contents.push({ role: 'model', parts: modelParts });
      const parts = await Promise.all(
        calls.map(async (call) => {
          onCall?.(call.name ?? '', call.args ?? {});
          const result = await runCatalogTool(channelHandle, call.name ?? '', (call.args ?? {}) as Record<string, any>).catch((err) => ({
            erro: (err as Error).message
          }));
          results.push({ name: call.name ?? '', args: call.args ?? {}, result });
          return { functionResponse: { id: call.id, name: call.name, response: { result } } };
        })
      );
      contents.push({ role: 'user', parts });
    }
    if (wrote) return;
    // Depois de muitas consultas a Gemini às vezes encerra sem texto: responde de novo, sem ferramentas,
    // com os resultados já obtidos no próprio pedido
    const fallback = meterStream(config.answerModel, await client.models.generateContentStream({
      model: config.answerModel,
      ...(config.answerThinking ? { config: { thinkingConfig: { thinkingLevel: config.answerThinking as ThinkingLevel } } } : {}),
      contents: `${prompt}\n\nRESULTADOS DAS CONSULTAS AO CATÁLOGO JÁ FEITAS (use-os; não há mais ferramentas):\n${JSON.stringify(results).slice(0, 60000)}`
    }));
    for await (const chunk of fallback) if (chunk.text) emit(chunk.text);
  }

  async answerQuestion(
    channelHandle: string,
    question: string,
    topK = 8,
    tone: ChannelTone = 'auto'
  ): Promise<RAGAnswer> {
    const plan = await this.planQuery(question, channelHandle, tone);
    const { rewritten: rewrittenQuery, detectedStyle } = plan;

    const { sources: weightedSources, recentVideos } = await this.retrieve(channelHandle, question, plan, topK);

    if (weightedSources.length === 0) {
      return {
        answer: 'Nenhum conhecimento indexado encontrado para este canal. Execute a ingestão primeiro.',
        sources: []
      };
    }

    const prompt = this.buildPrompt(channelHandle, question, weightedSources, plan.temporal === 'current' ? recentVideos : [], plan.useCatalog);

    if (!config.geminiApiKey) {
      const summaryList = weightedSources
        .map(
          (src, i) =>
            `* **[${src.videoTitle}](${src.url})** (${Math.floor(src.startSeconds / 60)}m${src.startSeconds % 60}s) [${this.formatDateLabel(src.publishedAt, src.timeAgoText)}]:\n> "${src.text.slice(0, 180)}..."`
        )
        .join('\n\n');

      return {
        answer: `Encontrei ${weightedSources.length} momentos relevantes nos vídeos de ${channelHandle} sobre a sua busca:\n\n${summaryList}\n\n*(💡 Para gerar respostas completas e explicativas via IA, configure sua \`GEMINI_API_KEY\` no arquivo \`.env\`)*`,
        sources: weightedSources,
        rewrittenQuery,
        channelTone: detectedStyle
      };
    }

    let answer = '';
    await this.generateWithTools(channelHandle, prompt, (text) => (answer += text));
    answer ||= 'Não foi possível gerar a resposta.';

    return {
      answer,
      sources: weightedSources,
      rewrittenQuery,
      channelTone: detectedStyle
    };
  }

  async answerQuestionStream(
    channelHandle: string,
    question: string,
    onEvent: RAGStreamCallback,
    options: { topK?: number; tone?: ChannelTone; useAI?: boolean } = {}
  ): Promise<void> {
    const topK = options.topK ?? 8;
    // Sem IA (sem chave ou orçamento do dia esgotado): busca literal e lista dos momentos encontrados
    const useAI = options.useAI !== false && Boolean(config.geminiApiKey);
    const tone = useAI ? options.tone ?? 'auto' : 'disabled';

    onEvent({
      type: 'step',
      stepName: 'rewrite',
      status: 'running',
      data: { message: 'Planejando a busca: variações da pergunta e palavras-chave...' }
    });

    const startRewrite = performance.now();
    const plan = await this.planQuery(question, channelHandle, tone);
    const { rewritten: rewrittenQuery, detectedStyle } = plan;
    const terms = [...new Set([...plan.keywords, ...this.contentWords(question)])];
    const rewriteLatencyMs = Math.round(performance.now() - startRewrite);

    onEvent({
      type: 'step',
      stepName: 'rewrite',
      status: 'completed',
      data: {
        rewritten: rewrittenQuery,
        queries: plan.queries,
        keywords: plan.keywords,
        temporal: plan.temporal,
        tone: detectedStyle,
        latencyMs: rewriteLatencyMs,
        wasRewritten: rewrittenQuery !== question
      }
    });

    onEvent({
      type: 'step',
      stepName: 'embed',
      status: 'running',
      data: { message: 'Computando embedding em GPU (PyTorch FP16 RTX 5060)...' }
    });

    let startSearch = performance.now();
    const { sources: weightedSources, recentVideos, stats } = await this.retrieve(
      channelHandle,
      question,
      plan,
      topK,
      (embedInfo) => {
        onEvent({ type: 'step', stepName: 'embed', status: 'completed', data: embedInfo });
        onEvent({
          type: 'step',
          stepName: 'search',
          status: 'running',
          data: { message: 'Buscando por significado, palavra exata e título/descrição; reordenando...' }
        });
        startSearch = performance.now();
      }
    );
    const searchLatencyMs = Math.round(performance.now() - startSearch);

    onEvent({
      type: 'step',
      stepName: 'search',
      status: 'completed',
      data: {
        latencyMs: searchLatencyMs,
        count: weightedSources.length,
        ...stats,
        catalog: plan.useCatalog
      }
    });

    onEvent({
      type: 'sources',
      sources: weightedSources,
      terms
    });

    if (weightedSources.length === 0) {
      onEvent({
        type: 'token',
        text: 'Nenhum conhecimento indexado encontrado para este canal. Execute a ingestão primeiro.'
      });
      onEvent({ type: 'done' });
      return;
    }

    onEvent({
      type: 'step',
      stepName: 'synthesis',
      status: 'running',
      data: { message: 'Lendo os trechos e escrevendo a resposta', sources: weightedSources.length }
    });

    const prompt = this.buildPrompt(channelHandle, question, weightedSources, plan.temporal === 'current' ? recentVideos : [], plan.useCatalog);

    if (!useAI) {
      const summaryList = weightedSources
        .map(
          (src, i) =>
            `* **[${src.videoTitle}](${src.url})** (${Math.floor(src.startSeconds / 60)}m${src.startSeconds % 60}s) [${this.formatDateLabel(src.publishedAt, src.timeAgoText)}]:\n> "${src.text.slice(0, 180)}..."`
        )
        .join('\n\n');
      const note = config.geminiApiKey
        ? '*(As respostas escritas estão pausadas por hoje. Estes são os momentos dos vídeos que falam do assunto.)*'
        : '*(💡 Configure `GEMINI_API_KEY` no `.env` para respostas completas via IA)*';

      // Sem IA não há quem chame as ferramentas: a pergunta de contagem procura o assunto direto no catálogo
      const catalog = plan.useCatalog && plan.catalogTerms.length ? await searchVideos(channelHandle, { termos: plan.catalogTerms, limite: CATALOG_LIST_MAX }) : null;
      const catalogText =
        catalog && 'videos' in catalog && catalog.videos_encontrados
          ? `**${catalog.videos_encontrados} vídeos** citam ${plan.catalogTerms.join(' / ')} (título: ${catalog.por_onde.titulo ?? 0}, descrição: ${catalog.por_onde.descricao ?? 0}, fala: ${catalog.por_onde.fala ?? 0}):\n\n${catalog.videos
              .map((v) => `- [${v.titulo}](${v.url}) (${v.publicado ?? v.data ?? ''})`)
              .join('\n')}\n\n`
          : '';
      onEvent({
        type: 'token',
        text: `${catalogText}Encontrei ${weightedSources.length} momentos nos vídeos sobre a sua busca:\n\n${summaryList}\n\n${note}`
      });
      onEvent({
        type: 'step',
        stepName: 'synthesis',
        status: 'completed'
      });
      onEvent({ type: 'done' });
      return;
    }

    try {
      await this.generateWithTools(
        channelHandle,
        prompt,
        (text) => onEvent({ type: 'token', text }),
        (name, args) =>
          onEvent({
            type: 'step',
            stepName: 'synthesis',
            status: 'running',
            data: { message: 'Consultando o catálogo do canal', tool: { name, args } }
          })
      );

      onEvent({
        type: 'step',
        stepName: 'synthesis',
        status: 'completed'
      });
      onEvent({ type: 'done' });
    } catch (err) {
      onEvent({
        type: 'error',
        error: (err as Error).message
      });
    }
  }
}

export const ragService = new RAGService();
