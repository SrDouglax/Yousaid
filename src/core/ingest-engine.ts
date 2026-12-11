import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RateLimitError, YouTubeScraper, isRateLimit, listTranscriptIds, readTranscriptFile } from './scraper.js';
type TranscribeResult = Awaited<ReturnType<YouTubeScraper['transcribeAudio']>>;
import { chunkTranscript } from './chunker.js';
import { embedder } from './embedder.js';
import { vectorStore } from './vector-store.js';
import { addCaptionless, auditChannel, readChannelSettings, type VideoAuditStatus } from './audit.js';
import { rag3DService } from './rag-3d.js';
import { listChannels } from './channel-catalog.js';
import { getCachedDetails } from './video-info.js';
import { config } from '../config.js';
import { onRateLimit, reportRateLimit, throughYouTubeGate, youtubeCooldownUntil, type YouTubeLane } from './youtube-gate.js';
import type { RawTranscriptSegment, VideoTranscriptData } from '../types.js';

const COMPACT_EVERY = 50;
/**
 * Vez de cada canal na fila, em tempo de máquina (indexação + Whisper dos vídeos dele), não em horas de vídeo:
 * um canal sem legenda gasta muito mais máquina por hora de vídeo, então naturalmente processa menos por vez.
 * Quando a vez acaba e há outro canal esperando, passa a vez.
 */
const SLICE_SECONDS = (Number(process.env.INGEST_SLICE_MINUTES) || 20) * 60;
/**
 * Busca mais funda (só legenda, sem mandar para o Whisper): vídeos do próprio canal além da janela
 * e de outros canais, para a indexação ter o que fazer enquanto o Whisper trabalha
 */
const DEEP_WINDOW = 30;
const BORROW_WINDOW = 20;
/** Buscas de legenda ao mesmo tempo (educado com o YouTube) */
const CAPTION_CONCURRENCY = 2;
/**
 * Enquanto a indexação espera (tudo por perto está no Whisper), a busca de legenda vai mais fundo aos poucos:
 * +4 vídeos por canal a cada 8 s, sem baixar áudio. Assim um áudio de 1 h não deixa a indexação parada.
 */
const SCOUT_STEP = 4;
const SCOUT_INTERVAL_MS = 8000;
/**
 * Janela de vídeos preparados à frente. A transcrição corre em paralelo com a indexação:
 * legendas vêm pela rede e os vídeos sem legenda vão para o Whisper numa trilha própria (um por vez),
 * enquanto a indexação segue com quem já está pronto. Assim um vídeo no Whisper não segura a fila.
 */
const WINDOW = 8;
const FALLBACK_VIDEO_SECONDS = 600;
/** Segundos de processamento por segundo de vídeo antes de medir (~6 s por minuto de vídeo) */
const DEFAULT_RATE = 0.1;
const QUEUE_FILE = path.join(config.dataDir, 'ingest-queue.json');

export interface IngestLog {
  id: string;
  time: string;
  message: string;
  type: 'info' | 'success' | 'warn' | 'error';
  videoId?: string;
}

export interface IngestMetrics {
  startTime: number | null;
  elapsedSeconds: number;
  estimatedRemainingSeconds: number | null;
  avgSecondsPerVideo: number | null;
  chunksPerSecond: number | null;
  batchLimit: number;
  pendingInChannel: number;
  totalChannelVideos: number;
}

export interface IngestJob {
  id: string;
  channelHandle: string;
  title: string;
  /** Máximo de vídeos a indexar neste pedido (0 = todos os pendentes) */
  limit: number;
  status: 'queued' | 'running' | 'done' | 'error';
  addedAt: string;
  finishedAt?: string;
  doneVideos: number;
  /** Horas de vídeo já indexadas neste pedido (em segundos) */
  doneContentSec: number;
  /** Vídeos que ainda faltam (null até a lista do canal ser lida) */
  /** A lista de vídeos do canal precisa ser relida do YouTube (ex.: as lives acabaram de ser ligadas) */
  refreshList?: boolean;
  remainingVideos: number | null;
  /** Duração média dos vídeos do canal, para prever o tempo */
  avgVideoSec: number;
  /** Quanto da vez atual já foi usado (segundos de máquina) */
  sliceUsedSec: number;
  /** Tempo de máquina medido (indexação + Whisper) e quantos vídeos ele cobre, para o custo médio por vídeo */
  costSec?: number;
  costVideos?: number;
  /** Vídeos que falharam (sem legenda e sem áudio): não são tentados de novo neste pedido */
  skipped: string[];
  /** Criado pela atualização diária automática (vídeos novos do canal) */
  auto?: boolean;
  /** Pedido por visitante: prioridade baixa, só anda quando não há pedidos do administrador */
  requested?: boolean;
  error?: string;
}

export interface QueueSnapshot {
  paused: boolean;
  running: boolean;
  activeId: string | null;
  sliceSec: number;
  /** Segundos de processamento por segundo de vídeo (média móvel) */
  rate: number | null;
  jobs: Array<IngestJob & { avatar: string | null; costPerVideo: number }>;
}

export interface IngestState {
  status: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  channelHandle: string;
  totalVideos: number;
  processedVideos: number;
  currentVideoId: string;
  currentVideoTitle: string;
  currentStep: string;
  percent: number;
  totalChunks: number;
  lastIndexedVideo: { videoId: string; title: string; chunksCount: number } | null;
  recentChunks: Array<{ id: string; text: string; startSeconds: number; endSeconds: number; url: string; videoTitle: string }>;
  /** Transcrição de áudio em andamento (Whisper), preenchida bloco a bloco */
  liveTranscript: LiveTranscript | null;
  metrics: IngestMetrics;
  logs: IngestLog[];
  queue: QueueSnapshot;
  workers: WorkerState[];
  /** Até quando downloads e buscas de legenda estão pausados porque o YouTube limitou o IP (ms) */
  youtubeCooldownUntil: number | null;
  /** Pausa só do download de áudio (Whisper); as legendas seguem */
  audioCooldownUntil: number | null;
}

/** O que cada etapa paralela está fazendo, para a visualização dos trabalhadores */
export type WorkerId = 'captions' | 'whisper' | 'indexer';

export interface WorkerHistoryItem {
  videoId: string;
  title: string;
  result: 'ok' | 'handoff' | 'fail';
  detail: string;
  /** Pulado de vez: só membros, privado ou removido */
  skipReason?: 'members_only' | 'private' | 'removed';
  ms: number;
  at: number;
}

export interface WorkerState {
  id: WorkerId;
  busy: Array<{ videoId: string; title: string; detail: string; since: number }>;
  waiting: number;
  done: number;
  history: WorkerHistoryItem[];
}

const WORKER_HISTORY = 6;

export interface LiveTranscript {
  videoId: string;
  videoTitle: string;
  phase: 'waiting' | 'downloading' | 'transcribing' | 'done';
  /** Com phase 'waiting': quando o YouTube deve liberar (ms) */
  waitUntil?: number;
  durationSec: number | null;
  processedSec: number;
  segments: Array<{ text: string; startMs: number }>;
}

interface QueueFile {
  paused: boolean;
  activeId: string | null;
  rate: number | null;
  jobs: IngestJob[];
}

type VideoResult = { kind: 'indexed'; chunks: number; contentSec: number; costSec: number } | { kind: 'skipped' };

const newId = () => Math.random().toString(36).slice(2, 10);
const isOpen = (job: IngestJob) => job.status === 'queued' || job.status === 'running';

export class IngestEngine extends EventEmitter {
  private state: Omit<IngestState, 'queue' | 'workers' | 'youtubeCooldownUntil' | 'audioCooldownUntil'> = {
    status: 'idle',
    channelHandle: '',
    totalVideos: 0,
    processedVideos: 0,
    currentVideoId: '',
    currentVideoTitle: '',
    currentStep: 'Aguardando início',
    percent: 0,
    totalChunks: 0,
    lastIndexedVideo: null,
    recentChunks: [],
    liveTranscript: null,
    metrics: {
      startTime: null,
      elapsedSeconds: 0,
      estimatedRemainingSeconds: null,
      avgSecondsPerVideo: null,
      chunksPerSecond: null,
      batchLimit: 0,
      pendingInChannel: 0,
      totalChannelVideos: 0
    },
    logs: []
  };

  private queue: QueueFile = { paused: false, activeId: null, rate: null, jobs: [] };
  private looping = false;
  private needRotate = false;
  private savedSinceCompact = 0;
  private scraper = new YouTubeScraper();
  /** Transcrição de cada vídeo da janela (legenda, cache ou Whisper); null = não deu para transcrever */
  private prepared = new Map<string, Promise<VideoTranscriptData | null>>();
  private readyIds = new Set<string>();
  /** Trilha do Whisper: um áudio por vez na GPU, sem bloquear a indexação */
  private whisperChain: Promise<unknown> = Promise.resolve();
  /** Ordem da trilha do Whisper (para baixar só o áudio do próximo) */
  private whisperWaiting: string[] = [];
  /** Vídeos sem legenda achados na busca funda: entram no Whisper só quando chegam na janela */
  private deferred = new Set<string>();
  /** Até onde a busca de legenda já foi em cada pedido (cresce enquanto a indexação espera) */
  private scoutDepth = new Map<string, number>();
  /** Segundos de Whisper de cada vídeo, somados ao custo dele na média geral */
  private whisperCost = new Map<string, number>();
  private workers: Record<WorkerId, WorkerState> = {
    captions: { id: 'captions', busy: [], waiting: 0, done: 0, history: [] },
    whisper: { id: 'whisper', busy: [], waiting: 0, done: 0, history: [] },
    indexer: { id: 'indexer', busy: [], waiting: 0, done: 0, history: [] }
  };

  private workerStart(id: WorkerId, item: { videoId: string; title: string }, detail: string) {
    const w = this.workers[id];
    w.busy = [...w.busy.filter((b) => b.videoId !== item.videoId), { videoId: item.videoId, title: item.title, detail, since: Date.now() }];
    this.emitState();
  }

  private workerStep(id: WorkerId, videoId: string, detail: string) {
    const b = this.workers[id].busy.find((x) => x.videoId === videoId);
    if (b) b.detail = detail;
  }

  private workerEnd(
    id: WorkerId,
    item: { videoId: string; title: string },
    result: WorkerHistoryItem['result'],
    detail: string,
    skipReason?: WorkerHistoryItem['skipReason']
  ) {
    const w = this.workers[id];
    const started = w.busy.find((b) => b.videoId === item.videoId)?.since ?? Date.now();
    w.busy = w.busy.filter((b) => b.videoId !== item.videoId);
    if (result === 'ok') w.done += 1;
    w.history = [
      { videoId: item.videoId, title: item.title, result, detail, skipReason, ms: Date.now() - started, at: Date.now() },
      ...w.history
    ].slice(0, WORKER_HISTORY);
    this.emitState();
  }
  /** Pendentes de cada pedido, lidos uma vez por fatia (ler o canal inteiro a cada vídeo seria caro) */
  private pendingCache = new Map<string, VideoAuditStatus[]>();
  private avatars = new Map<string, string | null>();

  constructor() {
    super();
    try {
      this.queue = { ...this.queue, ...JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8')) };
      for (const job of this.queue.jobs) {
        if (job.status === 'running') job.status = 'queued';
        job.sliceUsedSec = 0; // cada vez recomeça ao religar (e a unidade mudou de horas de vídeo para tempo de máquina)
        if (job.costVideos === undefined) job.costSec = 0; // medição antiga, sem contagem de vídeos: recomeça
      }
    } catch {
      // Sem fila salva: começa vazia
    }
    // Retoma a fila depois de reiniciar o servidor (dá tempo ao py-embedder de subir)
    if (!this.queue.paused && this.queue.jobs.some(isOpen)) setTimeout(() => this.runLoop(), 8000);
    this.refreshAvatars();
    onRateLimit((minutes, lane) =>
      this.addLog(
        lane === 'audio'
          ? `⏸ O YouTube bloqueou o download de áudio deste IP por ${minutes} min. O Whisper espera; as legendas e a indexação seguem.`
          : `⏸ O YouTube limitou os pedidos deste IP. Buscas de legenda pausadas por ${minutes} min; a indexação segue com o que já está pronto.`,
        'warn'
      )
    );
  }

  // -------------------------------------------------------------------------
  // Estado e fila
  // -------------------------------------------------------------------------

  getState(): IngestState {
    return {
      ...this.state,
      queue: this.getQueue(),
      workers: Object.values(this.workers),
      youtubeCooldownUntil: youtubeCooldownUntil('api'),
      audioCooldownUntil: youtubeCooldownUntil('audio')
    };
  }

  // Limite do YouTube: o portão (youtube-gate) pausa a trilha bloqueada; aqui só se espera e se registra
  private cooldownUntil(lane: YouTubeLane = 'api') {
    return youtubeCooldownUntil(lane) ?? 0;
  }

  private hitRateLimit(lane: YouTubeLane = 'api') {
    reportRateLimit(lane);
  }

  private rateLimitOk() {
    // o portão já zera a pausa quando um pedido passa
  }

  private async waitCooldown(lane: YouTubeLane = 'api') {
    while (this.cooldownUntil(lane) > Date.now()) {
      await new Promise((r) => setTimeout(r, Math.min(30_000, this.cooldownUntil(lane) - Date.now())));
    }
  }

  getQueue(): QueueSnapshot {
    const open = this.queue.jobs.filter(isOpen);
    // Os concluídos mais recentes ficam visíveis por um tempo, para dar retorno
    const recentDone = this.queue.jobs.filter((j) => !isOpen(j)).slice(-5);
    return {
      paused: this.queue.paused,
      running: this.looping,
      activeId: this.queue.activeId,
      sliceSec: SLICE_SECONDS,
      rate: this.queue.rate,
      jobs: [...open, ...recentDone].map((j) => ({
        ...j,
        avatar: this.avatars.get(j.channelHandle) ?? null,
        costPerVideo: this.costPerVideo(j)
      }))
    };
  }

  /** Tempo de máquina esperado por vídeo: o medido no canal, ou a média geral × duração média dos vídeos dele */
  private costPerVideo(job: IngestJob): number {
    if ((job.costVideos ?? 0) >= 3 && job.costSec) return job.costSec / job.costVideos!;
    return job.avgVideoSec * (this.queue.rate ?? DEFAULT_RATE);
  }

  /** Soma tempo de máquina ao pedido aberto do canal (conta na vez dele) */
  private charge(channelHandle: string, seconds: number) {
    const job = this.queue.jobs.find((j) => isOpen(j) && j.channelHandle === channelHandle);
    if (!job) return;
    job.costSec = (job.costSec ?? 0) + seconds;
    job.sliceUsedSec += seconds;
  }

  private refreshAvatars() {
    listChannels()
      .then((list) => {
        for (const c of list) this.avatars.set(c.handle, c.avatar);
        this.emitState();
      })
      .catch(() => {});
  }

  /** Gravações em série: duas ao mesmo tempo no mesmo .tmp se misturavam e corrompiam o arquivo */
  private persistChain: Promise<void> = Promise.resolve();

  private persist() {
    const tmp = `${QUEUE_FILE}.tmp`;
    this.persistChain = this.persistChain
      .then(() => fs.promises.writeFile(tmp, JSON.stringify(this.queue, null, 2)))
      .then(() => fs.promises.rename(tmp, QUEUE_FILE))
      .catch(() => {});
  }

  /** Atualizações ao vivo vão sem o log: ele chega linha a linha pelo evento 'log' (e inteiro só na conexão) */
  private emitState() {
    this.emit('state', { ...this.getState(), logs: undefined });
  }

  private addLog(message: string, type: IngestLog['type'] = 'info', videoId?: string) {
    const log: IngestLog = {
      id: Math.random().toString(36).substring(2, 9),
      time: new Date().toLocaleTimeString('pt-BR'),
      message,
      type,
      videoId
    };
    this.state.logs.push(log);
    if (this.state.logs.length > 200) this.state.logs.shift();
    this.emit('log', log);
    this.emitState();
  }

  /**
   * Coloca um canal na fila (ou atualiza o limite se ele já está esperando) e começa se estiver parado.
   * `auto`: vídeos novos achados pela atualização diária; somam ao pedido que já existir em vez de trocá-lo.
   */
  enqueue(channelHandle: string, limit = 0, auto = false, options: { refreshList?: boolean; requested?: boolean } = {}): IngestJob {
    let job = this.queue.jobs.find((j) => isOpen(j) && j.channelHandle === channelHandle);
    if (job) {
      if (options.refreshList) job.refreshList = true;
      if (!options.requested && !auto) job.requested = false;
      if (!auto) job.limit = limit;
      else if (job.limit > 0) job.limit += limit; // limite 0 (todos) já cobre os novos
      this.pendingCache.delete(job.id); // a lista do canal mudou
    } else {
      job = {
        id: newId(),
        channelHandle,
        title: channelHandle,
        limit,
        status: 'queued',
        addedAt: new Date().toISOString(),
        doneVideos: 0,
        doneContentSec: 0,
        remainingVideos: null,
        avgVideoSec: FALLBACK_VIDEO_SECONDS,
        sliceUsedSec: 0,
        skipped: [],
        auto,
        ...(options.refreshList ? { refreshList: true } : {}),
        ...(options.requested ? { requested: true } : {})
      };
      this.queue.jobs.push(job);
      this.addLog(
        auto
          ? `🆕 ${channelHandle}: ${limit} ${limit === 1 ? 'vídeo novo' : 'vídeos novos'} na fila.`
          : `➕ ${channelHandle} entrou na fila${limit ? ` (${limit} vídeos)` : ''}${options.requested ? ' (pedido de visitante)' : ''}.`,
        'info'
      );
      this.scan(job).catch(() => {});
    }
    // Pedido manual retoma a fila; o automático e o de visitante respeitam uma pausa feita por você
    if (!auto && !options.requested) this.queue.paused = false;
    this.persist();
    this.refreshAvatars();
    this.emitState();
    this.runLoop();
    return job;
  }

  remove(id: string): boolean {
    const job = this.queue.jobs.find((j) => j.id === id);
    if (!job) return false;
    // O vídeo em andamento termina; o pedido sai da fila em seguida
    this.queue.jobs = this.queue.jobs.filter((j) => j.id !== id);
    this.pendingCache.delete(id);
    if (this.queue.activeId === id) this.queue.activeId = null;
    this.addLog(`Removido da fila: ${job.title}.`, 'warn');
    this.persist();
    this.emitState();
    return true;
  }

  /** Muda a posição de um pedido entre os que ainda não terminaram */
  move(id: string, direction: 'up' | 'down'): boolean {
    const open = this.queue.jobs.filter(isOpen);
    const index = open.findIndex((j) => j.id === id);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= open.length) return false;
    [open[index], open[target]] = [open[target], open[index]];
    this.queue.jobs = [...open, ...this.queue.jobs.filter((j) => !isOpen(j))];
    this.persist();
    this.emitState();
    return true;
  }

  pause() {
    if (this.queue.paused) return;
    this.queue.paused = true;
    this.persist();
    if (this.looping) this.addLog('Pausa pedida. Terminando o vídeo atual…', 'warn');
    else this.emitState();
  }

  resume() {
    this.queue.paused = false;
    this.persist();
    this.emitState();
    this.runLoop();
  }

  /** Compatibilidade: "Indexar pendentes" do canal atual */
  async start(channelHandle: string, limit = 0) {
    this.enqueue(channelHandle, limit);
  }

  stop() {
    this.pause();
  }

  // -------------------------------------------------------------------------
  // Agendamento: rodízio por fatias de horas de vídeo
  // -------------------------------------------------------------------------

  private pickJob(): IngestJob | null {
    const all = this.queue.jobs.filter(isOpen);
    const own = all.filter((j) => !j.requested);
    const open = own.length ? own : all;
    if (open.length === 0) return null;
    const index = open.findIndex((j) => j.id === this.queue.activeId);
    const rotate = this.needRotate;
    this.needRotate = false;
    if (index >= 0 && !rotate) return open[index];
    return open[(index + 1) % open.length];
  }

  /** Lê a lista do canal: pendentes deste pedido e duração média para as previsões */
  private async scan(job: IngestJob): Promise<VideoAuditStatus[]> {
    const audit = await auditChannel(job.channelHandle, { refreshChannelList: Boolean(job.refreshList), maxVideos: 0 });
    job.refreshList = false;
    job.title = audit.channelTitle || job.channelHandle;
    const pending = audit.videos.filter((v) => v.status === 'pending' && !job.skipped.includes(v.videoId));
    const left = job.limit > 0 ? Math.max(0, job.limit - job.doneVideos) : Infinity;
    job.remainingVideos = Math.min(pending.length, left);
    job.avgVideoSec = await this.averageDuration(job.channelHandle, job);
    this.pendingCache.set(job.id, pending);
    this.persist();
    this.emitState();
    return pending;
  }

  private async averageDuration(channelHandle: string, job: IngestJob): Promise<number> {
    if (job.doneVideos >= 5) return job.doneContentSec / job.doneVideos;
    const durations: number[] = [];
    try {
      const details = await getCachedDetails(channelHandle);
      const meta = JSON.parse(
        await fs.promises.readFile(path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'metadata.json'), 'utf-8')
      );
      for (const v of meta.videos ?? []) {
        const sec = details[v.id]?.durationSeconds || v.durationSeconds;
        if (sec > 0) durations.push(sec);
      }
    } catch {
      // sem metadados: usa o padrão
    }
    // Sem duração nos metadados: mede pelas transcrições já baixadas (fim da última fala)
    if (durations.length < 5) {
      const dir = path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'transcripts');
      for (const id of (await listTranscriptIds(dir)).slice(0, 40)) {
        const segments: RawTranscriptSegment[] = (await readTranscriptFile(dir, id))?.segments ?? [];
        const last = segments[segments.length - 1];
        if (last) durations.push((last.startMs + last.durationMs) / 1000);
      }
    }
    return durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : FALLBACK_VIDEO_SECONDS;
  }

  private finishJob(job: IngestJob) {
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    job.remainingVideos = 0;
    if (this.queue.activeId === job.id) this.queue.activeId = null;
    this.pendingCache.delete(job.id);
    this.addLog(`🎉 ${job.title}: ${job.doneVideos} vídeos indexados neste pedido.`, 'success');
    this.persist();
  }

  private async runLoop() {
    if (this.looping || this.queue.paused) return;
    this.looping = true;
    const loopStart = Date.now();
    this.state.status = 'running';
    this.state.metrics = { ...this.state.metrics, startTime: loopStart };
    this.state.totalChunks = 0;
    let processedInLoop = 0;
    let lastChannel = '';

    try {
      while (!this.queue.paused) {
        // Canal esvaziado por empréstimo enquanto outro tinha a vez: fecha já, sem esperar a vez dele
        for (const j of this.queue.jobs) {
          if (isOpen(j) && j.id !== this.queue.activeId && j.remainingVideos === 0) this.finishJob(j);
        }
        const job = this.pickJob();
        if (!job) break;

        if (this.queue.activeId !== job.id) {
          if (lastChannel) await this.compact(lastChannel);
          // Quem passou a vez volta a esperar
          for (const other of this.queue.jobs) if (other.status === 'running') other.status = 'queued';
          this.queue.activeId = job.id;
          job.sliceUsedSec = 0;
          this.pendingCache.delete(job.id); // relê: pode ter mudado enquanto outro canal rodava
          this.addLog(`▶ Vez de ${job.title}.`, 'info');
        }
        job.status = 'running';
        lastChannel = job.channelHandle;
        this.state.channelHandle = job.channelHandle;
        this.state.totalChunks = await vectorStore.getIndexedCount(job.channelHandle);

        let pending = this.pendingCache.get(job.id);
        if (!pending) {
          this.state.currentVideoTitle = job.title;
          this.state.currentStep = 'Lendo a lista de vídeos do canal...';
          this.emitState();
          try {
            pending = await this.scan(job);
          } catch (err) {
            job.status = 'error';
            job.error = (err as Error).message;
            this.addLog(`❌ ${job.channelHandle}: ${job.error}`, 'error');
            this.persist();
            continue;
          }
        }

        const left = job.limit > 0 ? job.limit - job.doneVideos : Infinity;
        if (pending.length === 0 || left <= 0) {
          this.finishJob(job);
          continue;
        }

        // Indexa o primeiro vídeo da janela com transcrição pronta; se o canal da vez só tiver áudio
        // esperando o Whisper, adianta vídeos prontos dos outros canais em vez de deixar a GPU parada
        const picked = await this.pickItem(job, pending);
        if (!picked) continue; // pausada ou pedido removido enquanto esperava
        const owner = picked.job;
        const ownerPending = picked.pending;
        const item = picked.item;
        const borrowed = owner.id !== job.id;
        const ownerLeft = owner.limit > 0 ? owner.limit - owner.doneVideos : Infinity;

        const target = owner.doneVideos + Math.min(ownerPending.length, ownerLeft);
        this.state.channelHandle = owner.channelHandle;
        this.state.currentVideoId = item.videoId;
        this.state.currentVideoTitle = item.title;
        this.state.processedVideos = owner.doneVideos;
        this.state.totalVideos = target;
        this.state.percent = Math.round((owner.doneVideos / Math.max(1, target)) * 100);
        this.addLog(
          borrowed
            ? `[${owner.title}] Adiantando "${item.title}" enquanto ${job.title} espera o Whisper`
            : `[${owner.title}] Processando: "${item.title}"`,
          'info',
          item.videoId
        );

        let result: VideoResult;
        try {
          result = await this.processVideo(owner.channelHandle, item);
        } catch (err) {
          // Falha de infraestrutura (embedder fora do ar, disco...): pausa em vez de pular vídeo por vídeo
          this.queue.paused = true;
          this.state.status = 'error';
          this.state.currentStep = `Erro: ${(err as Error).message}`;
          this.addLog(`❌ Fila pausada: ${(err as Error).message}`, 'error', item.videoId);
          this.persist();
          break;
        }

        const at = ownerPending.indexOf(item);
        if (at >= 0) ownerPending.splice(at, 1);
        if (result.kind === 'skipped') {
          owner.skipped.push(item.videoId);
        } else {
          owner.doneVideos += 1;
          owner.doneContentSec += result.contentSec;
          processedInLoop += 1;
          if (!borrowed) this.state.totalChunks += result.chunks;
          // Média geral de tempo de máquina por segundo de vídeo (indexação + Whisper), para estimar canais novos
          if (result.contentSec > 30) {
            const cost = result.costSec + (this.whisperCost.get(item.videoId) ?? 0);
            this.queue.rate = (this.queue.rate ?? DEFAULT_RATE) * 0.9 + (cost / result.contentSec) * 0.1;
          }
          this.whisperCost.delete(item.videoId);
          if (owner.doneVideos >= 5) owner.avgVideoSec = owner.doneContentSec / owner.doneVideos;
        }
        owner.remainingVideos = Math.min(ownerPending.length, owner.limit > 0 ? owner.limit - owner.doneVideos : Infinity);

        // Vez esgotada (em tempo de máquina) e outro canal esperando: passa a vez
        const others = this.queue.jobs.some((j) => isOpen(j) && j.id !== job.id);
        if (job.sliceUsedSec >= SLICE_SECONDS && others) {
          this.needRotate = true;
          this.addLog(`⏭ ${job.title} usou a vez de ${Math.round(SLICE_SECONDS / 60)} min de processamento; passando a vez.`, 'info');
        }

        const elapsed = (Date.now() - loopStart) / 1000;
        const avgSec = processedInLoop ? Math.round((elapsed / processedInLoop) * 10) / 10 : null;
        this.state.processedVideos = job.doneVideos;
        this.state.percent = Math.round((job.doneVideos / Math.max(1, target)) * 100);
        this.state.metrics = {
          startTime: loopStart,
          elapsedSeconds: Math.round(elapsed),
          estimatedRemainingSeconds:
            job.remainingVideos !== null ? Math.round(job.remainingVideos * this.costPerVideo(job)) : null,
          avgSecondsPerVideo: avgSec,
          chunksPerSecond: null,
          batchLimit: job.limit,
          pendingInChannel: pending.length,
          totalChannelVideos: 0
        };
        this.persist();
        this.emitState();
      }
    } finally {
      this.looping = false;
      for (const j of this.queue.jobs) if (j.status === 'running') j.status = 'queued';
      if (lastChannel) await this.compact(lastChannel);
      if (this.state.status !== 'error') {
        this.state.status = this.queue.paused ? 'stopped' : 'completed';
        this.state.currentStep = this.queue.paused ? 'Fila pausada.' : 'Fila concluída.';
        this.state.percent = this.queue.paused ? this.state.percent : 100;
      }
      this.state.liveTranscript = null;
      this.persist();
      this.emitState();
    }
  }

  /**
   * Escolhe o próximo vídeo a indexar, nesta ordem: pronto na janela do canal da vez; pronto mais fundo no
   * canal da vez (só legenda); pronto em outro canal (só legenda). Sem nada pronto, espera um pouco,
   * aprofunda a busca de legenda e tenta de novo. Devolve null se a fila for pausada enquanto espera.
   */
  private async pickItem(
    job: IngestJob,
    pending: VideoAuditStatus[]
  ): Promise<{ job: IngestJob; item: VideoAuditStatus; pending: VideoAuditStatus[] } | null> {
    const ready = (v: VideoAuditStatus) => this.readyIds.has(v.videoId) && !this.deferred.has(v.videoId);
    const open = this.queue.jobs.filter(isOpen);
    const start = open.findIndex((j) => j.id === job.id);
    const others = [...open.slice(start + 1), ...open.slice(0, Math.max(0, start))];

    for (;;) {
      const own = pending.slice(0, WINDOW);
      for (const v of own) this.prepare(job.channelHandle, v);
      const deep = pending.slice(WINDOW, this.scoutDepth.get(job.id) ?? DEEP_WINDOW);
      for (const v of deep) this.prepare(job.channelHandle, v, false);
      const ownReady = [...own, ...deep].find(ready);
      if (ownReady) return { job, item: ownReady, pending };

      const candidates: Array<{ job: IngestJob; item: VideoAuditStatus; pending: VideoAuditStatus[] }> = [];
      for (const other of others) {
        if (!isOpen(other) || (other.limit > 0 && other.doneVideos >= other.limit)) continue;
        let otherPending = this.pendingCache.get(other.id);
        if (!otherPending) {
          try {
            otherPending = await this.scan(other);
          } catch {
            continue;
          }
        }
        for (const v of otherPending.slice(0, this.scoutDepth.get(other.id) ?? BORROW_WINDOW)) {
          this.prepare(other.channelHandle, v, false);
          candidates.push({ job: other, item: v, pending: otherPending });
        }
      }
      const borrowed = candidates.find((c) => ready(c.item));
      if (borrowed) return borrowed;

      if (this.queue.paused || !isOpen(job)) return null;
      this.state.currentVideoTitle = own[0]?.title ?? job.title;
      this.state.currentStep = 'Esperando o Whisper · procurando vídeos com legenda...';
      this.emitState();

      // Espera algo ficar pronto ou o intervalo da busca; os adiados sem legenda não contam
      const waitables = [...own, ...deep, ...candidates.map((c) => c.item)]
        .filter((v) => !this.deferred.has(v.videoId))
        .map((v) => this.prepared.get(v.videoId));
      await Promise.race([...waitables, new Promise((r) => setTimeout(r, SCOUT_INTERVAL_MS))]);
      if ([...own, ...deep].some(ready) || candidates.some((c) => ready(c.item))) continue;

      // Nada ainda: vai mais fundo em cada canal (sem baixar áudio)
      this.scoutDepth.set(job.id, Math.min(pending.length, (this.scoutDepth.get(job.id) ?? DEEP_WINDOW) + SCOUT_STEP));
      for (const other of others) {
        const size = this.pendingCache.get(other.id)?.length ?? 0;
        this.scoutDepth.set(other.id, Math.min(size, (this.scoutDepth.get(other.id) ?? BORROW_WINDOW) + SCOUT_STEP));
      }
    }
  }

  /**
   * Etapa 1 (paralela à indexação): transcrição em cache, ou legenda do YouTube, ou Whisper na trilha própria.
   * Salva o arquivo ao terminar; a etapa 2 só lê o resultado.
   */
  private prepare(channelHandle: string, item: VideoAuditStatus, allowWhisper = true) {
    const id = item.videoId;
    if (this.prepared.has(id)) {
      // Adiado sem legenda que chegou na janela: agora sim vai para o Whisper
      if (allowWhisper && this.deferred.has(id)) {
        this.deferred.delete(id);
        this.readyIds.delete(id);
        this.prepared.set(id, this.queueWhisper(channelHandle, item));
      }
      return;
    }
    const task = (async (): Promise<VideoTranscriptData | null> => {
      const cached = await this.scraper.getCachedTranscript(channelHandle, id);
      if (cached) return cached;
      let segments: RawTranscriptSegment[];
      for (;;) {
        await this.waitCooldown();
        try {
          segments = await throughYouTubeGate(() => {
            this.workerStart('captions', item, 'Buscando legenda no YouTube');
            return this.scraper.fetchTranscript(id);
          }, CAPTION_CONCURRENCY);
          this.rateLimitOk();
          break;
        } catch (err) {
          if (err instanceof RateLimitError) {
            // Bloqueio temporário: espera a pausa e tenta de novo (não é "sem legenda")
            this.workerEnd('captions', item, 'fail', 'YouTube limitou; tentando depois');
            this.hitRateLimit();
            continue;
          }
          this.workerEnd('captions', item, 'fail', (err as Error).message);
          throw err;
        }
      }
      if (segments.length > 0) {
        this.workerEnd('captions', item, 'ok', `${segments.length} falas`);
        const data: VideoTranscriptData = {
          videoId: id,
          title: item.title,
          channelHandle,
          publishedAt: new Date().toISOString(),
          segments,
          source: 'captions'
        };
        await this.scraper.saveRawData(channelHandle, data);
        return data;
      }
      // Live sem legenda (ainda): nada de Whisper para horas de áudio; fica pendente e é tentada de novo depois
      if (item.isLive) {
        this.workerEnd('captions', item, 'fail', 'live sem legenda: tenta de novo depois');
        this.addLog(`Live "${item.title}" ainda sem legenda do YouTube: fica para a próxima atualização.`, 'warn', id);
        return null;
      }
      const requested = this.queue.jobs.some((j) => isOpen(j) && j.channelHandle === channelHandle && j.requested);
      if (requested || (await readChannelSettings(channelHandle)).captionsOnly) {
        this.workerEnd('captions', item, 'fail', 'sem legenda (canal só com legendas)');
        await addCaptionless(channelHandle, id).catch(() => {});
        return null;
      }
      this.workerEnd('captions', item, 'handoff', 'sem legenda → Whisper');
      // Busca funda: só marca; entra no Whisper quando chegar na janela
      if (!allowWhisper) {
        this.deferred.add(id);
        return null;
      }
      return this.queueWhisper(channelHandle, item);
    })()
      .catch(() => null)
      .finally(() => this.readyIds.add(id));
    this.prepared.set(id, task);
  }

  /** Sem legenda: o áudio já começa a baixar; a transcrição espera a vez na trilha do Whisper */
  private queueWhisper(channelHandle: string, item: VideoAuditStatus): Promise<VideoTranscriptData | null> {
    // O áudio só é baixado perto da vez (o próximo da trilha), não todos de uma vez: evita o bloqueio do YouTube
    this.whisperWaiting.push(item.videoId);
    this.workers.whisper.waiting += 1;
    const run = this.whisperChain.then(() => {
      this.workers.whisper.waiting -= 1;
      this.whisperWaiting = this.whisperWaiting.filter((v) => v !== item.videoId);
      const next = this.whisperWaiting[0];
      if (next && this.cooldownUntil('audio') <= Date.now()) this.scraper.prefetchAudio(next);
      return this.transcribeWithWhisper(channelHandle, item);
    });
    this.whisperChain = run.catch(() => null);
    return run.catch(() => null).finally(() => this.readyIds.add(item.videoId));
  }

  private async transcribeWithWhisper(channelHandle: string, item: VideoAuditStatus): Promise<VideoTranscriptData | null> {
    this.addLog(`Sem legenda: transcrevendo "${item.title}" com Whisper (em paralelo).`, 'info', item.videoId);
    const live: LiveTranscript = {
      videoId: item.videoId,
      videoTitle: item.title,
      phase: 'downloading',
      durationSec: null,
      processedSec: 0,
      segments: []
    };
    this.state.liveTranscript = live;
    this.workerStart('whisper', item, 'Baixando áudio');
    const whisperStart = Date.now();
    let outcome: { result: WorkerHistoryItem['result']; detail: string; skipReason?: WorkerHistoryItem['skipReason'] } = {
      result: 'fail',
      detail: 'falhou'
    };
    try {
      let result: Awaited<ReturnType<YouTubeScraper['transcribeAudio']>>;
      for (;;) {
        if (this.cooldownUntil('audio') > Date.now()) {
          this.workerStep('whisper', item.videoId, 'Esperando o YouTube liberar');
          live.phase = 'waiting';
          live.waitUntil = this.cooldownUntil('audio');
          this.emitState();
          await this.waitCooldown('audio');
          live.phase = 'downloading';
          live.waitUntil = undefined;
          this.workerStep('whisper', item.videoId, 'Baixando áudio');
          this.emitState();
        }
        try {
        result = await throughYouTubeGate(() => this.scraper.transcribeAudio(item.videoId, (progress) => {
        if (live.phase !== 'transcribing') this.workerStep('whisper', item.videoId, 'Transcrevendo');
        live.phase = 'transcribing';
        live.durationSec = progress.durationSec;
        live.processedSec = progress.processedSec;
        live.segments.push(...progress.newSegments.map(({ text, startMs }) => ({ text, startMs })));
        this.emitState();
        }).then((r: TranscribeResult) => {
          // Download bloqueado: vira erro dentro do portão, para ele registrar a pausa
          if (r.segments.length === 0 && isRateLimit(r.error)) throw new RateLimitError(r.error);
          return r;
        }), 1, 'audio');
        } catch (err) {
          if (err instanceof RateLimitError) continue; // o portão já pausou; tenta o mesmo vídeo depois
          throw err;
        }
        // Download bloqueado pelo YouTube: pausa e tenta o mesmo vídeo de novo (não pula)
        if (result.segments.length === 0 && isRateLimit(result.error)) {
          this.hitRateLimit('audio');
          continue;
        }
        this.rateLimitOk();
        break;
      }
      live.phase = 'done';
      if (result.segments.length === 0) {
        const reason = result.error ? `: ${result.error}` : '';
        // Indisponível de vez (só membros, privado, removido): guarda o motivo para nunca mais tentar
        const unavailable = /members|membros/i.test(result.error ?? '')
          ? 'members_only'
          : /private|privado/i.test(result.error ?? '')
            ? 'private'
            : /unavailable|removed|indispon|terminated/i.test(result.error ?? '')
              ? 'removed'
              : null;
        if (unavailable) {
          await this.scraper.saveRawData(channelHandle, {
            videoId: item.videoId,
            title: item.title,
            channelHandle,
            publishedAt: new Date().toISOString(),
            segments: [],
            unavailable
          });
        }
        const label = { members_only: 'só para membros', private: 'privado', removed: 'indisponível' };
        this.addLog(
          unavailable ? `⏭ "${item.title}" é ${label[unavailable]}. Pulando de vez.` : `⚠️ Não foi possível transcrever "${item.title}"${reason}. Pulando.`,
          'warn',
          item.videoId
        );
        outcome = {
          result: 'fail',
          detail: unavailable ? label[unavailable] : result.error ?? 'sem fala',
          skipReason: unavailable ?? undefined
        };
        return null;
      }
      outcome = {
        result: 'ok',
        detail: live.durationSec ? `${Math.round(live.durationSec / 60)} min de áudio` : `${result.segments.length} falas`
      };
      const data: VideoTranscriptData = {
        videoId: item.videoId,
        title: item.title,
        channelHandle,
        publishedAt: new Date().toISOString(),
        segments: result.segments,
        source: 'whisper'
      };
      await this.scraper.saveRawData(channelHandle, data);
      this.addLog(`Áudio de "${item.title}" transcrito em ${result.totalSeconds ?? '?'}s.`, 'success', item.videoId);
      return data;
    } finally {
      if (this.state.liveTranscript === live) this.state.liveTranscript = null;
      const seconds = (Date.now() - whisperStart) / 1000;
      this.whisperCost.set(item.videoId, seconds);
      this.charge(channelHandle, seconds);
      this.workerEnd('whisper', item, outcome.result, outcome.detail, outcome.skipReason);
    }
  }

  /** Etapa 2: transcrição pronta → blocos → vetores → banco */
  private async processVideo(channelHandle: string, item: VideoAuditStatus): Promise<VideoResult> {
    this.state.currentStep = 'Lendo transcrição...';
    this.emitState();
    this.prepare(channelHandle, item);
    const transcriptData = await this.prepared.get(item.videoId)!;
    this.prepared.delete(item.videoId);
    this.readyIds.delete(item.videoId);
    if (!transcriptData || transcriptData.segments.length === 0) return { kind: 'skipped' };
    this.workerStart('indexer', item, 'Criando trechos');
    const indexStart = Date.now();
    try {
      const result = await this.indexTranscript(channelHandle, item, transcriptData);
      if (result.kind === 'indexed') {
        result.costSec = (Date.now() - indexStart) / 1000;
        this.charge(channelHandle, result.costSec);
        const owner = this.queue.jobs.find((j) => isOpen(j) && j.channelHandle === channelHandle);
        if (owner) owner.costVideos = (owner.costVideos ?? 0) + 1;
      }
      this.workerEnd(
        'indexer',
        item,
        result.kind === 'indexed' ? 'ok' : 'fail',
        result.kind === 'indexed' ? `${result.chunks} trechos` : 'nenhum trecho'
      );
      return result;
    } catch (err) {
      this.workerEnd('indexer', item, 'fail', (err as Error).message);
      throw err;
    }
  }

  private async indexTranscript(
    channelHandle: string,
    item: VideoAuditStatus,
    transcriptData: VideoTranscriptData
  ): Promise<VideoResult> {

    const last = transcriptData.segments[transcriptData.segments.length - 1];
    const contentSec = last ? (last.startMs + last.durationMs) / 1000 : 0;

    this.state.currentStep = 'Criando blocos de conhecimento semânticos...';
    this.emitState();
    const chunks = chunkTranscript(
      {
        id: item.videoId,
        title: item.title,
        description: '',
        durationSeconds: 0,
        publishedAt: new Date().toISOString(),
        url: item.url
      },
      channelHandle,
      transcriptData.segments
    );
    if (chunks.length === 0) {
      this.addLog(`Nenhum bloco gerado para "${item.title}".`, 'warn', item.videoId);
      return { kind: 'skipped' };
    }

    this.state.recentChunks = chunks.map((c) => ({
      id: c.id,
      text: c.text,
      startSeconds: c.startSeconds,
      endSeconds: c.endSeconds,
      url: c.url,
      videoTitle: item.title
    }));

    this.state.currentStep = 'Computando embeddings vetoriais com BGE-M3...';
    this.workerStep('indexer', item.videoId, 'Gerando vetores');
    this.emitState();
    const vectors = await embedder.embedBatch(chunks.map((c) => c.text));

    this.state.currentStep = 'Gravando vetores no LanceDB...';
    this.workerStep('indexer', item.videoId, 'Gravando no banco');
    this.emitState();
    await vectorStore.saveChunks(channelHandle, chunks, vectors);
    if (++this.savedSinceCompact >= COMPACT_EVERY) await this.compact(channelHandle);

    // Deixa o vídeo buscável (Consultar) e visível no espaço 3D imediatamente
    this.state.currentStep = 'Atualizando o mapa 3D...';
    this.workerStep('indexer', item.videoId, 'Atualizando o mapa 3D');
    this.emitState();
    try {
      await rag3DService.syncSpace(channelHandle);
    } catch (err) {
      this.addLog(`Falha ao sincronizar espaço vetorial: ${(err as Error).message}`, 'warn', item.videoId);
    }

    this.state.lastIndexedVideo = { videoId: item.videoId, title: item.title, chunksCount: chunks.length };
    this.addLog(`✅ "${item.title}" indexado (+${chunks.length} blocos).`, 'success', item.videoId);
    return { kind: 'indexed', chunks: chunks.length, contentSec, costSec: 0 };
  }

  /** Junta os fragmentos da tabela (um por vídeo gravado) para a busca não ir ficando lenta */
  private async compact(channelHandle: string) {
    if (this.savedSinceCompact === 0) return;
    this.savedSinceCompact = 0;
    try {
      await vectorStore.optimize(channelHandle);
    } catch (err) {
      this.addLog(`Falha ao compactar o banco: ${(err as Error).message}`, 'warn');
    }
  }
}

export const ingestEngine = new IngestEngine();
