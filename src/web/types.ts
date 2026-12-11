export interface SearchResult {
  id: string;
  text: string;
  videoId: string;
  videoTitle: string;
  channelHandle: string;
  startSeconds: number;
  endSeconds: number;
  url: string;
  publishedAt?: string;
  viewsText?: string;
  timeAgoText?: string;
  channelIndex?: number;
  durationSeconds?: number;
  contextBefore?: string;
  contextAfter?: string;
  videoDescription?: string;
  score: number;
  rawScore?: number;
  recencyBoost?: number;
  isMerged?: boolean;
  mergedCount?: number;
  originalChunkIds?: string[];
  contextExpanded?: boolean;
}

export type PipelineStepName = 'rewrite' | 'embed' | 'search' | 'synthesis' | 'agent';

export interface PipelineStepState {
  name: PipelineStepName;
  title: string;
  icon: string;
  status: 'pending' | 'running' | 'completed';
  message: string;
  badge?: string;
  badgeType?: 'tone' | 'gpu' | 'search' | 'success';
}

export interface ChannelInfo {
  channel: string;
  indexedCount: number;
  embedder: {
    status: string;
    device: string;
  };
}

export interface IngestLog {
  id: string;
  time: string;
  message: string;
  type: 'info' | 'success' | 'warn' | 'error';
  videoId?: string;
}

/** Transcrição de áudio (Whisper) em andamento — espelha LiveTranscript do ingest-engine */
export interface LiveTranscript {
  videoId: string;
  videoTitle: string;
  phase: 'waiting' | 'downloading' | 'transcribing' | 'done';
  waitUntil?: number;
  durationSec: number | null;
  processedSec: number;
  segments: Array<{ text: string; startMs: number }>;
}

/** Espelha IngestState de src/core/ingest-engine.ts (enviado via /api/ingest/events) */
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
  liveTranscript: LiveTranscript | null;
  metrics: {
    startTime: number | null;
    elapsedSeconds: number;
    estimatedRemainingSeconds: number | null;
    avgSecondsPerVideo: number | null;
    chunksPerSecond: number | null;
    batchLimit: number;
    pendingInChannel: number;
    totalChannelVideos: number;
  };
  logs: IngestLog[];
  queue?: QueueSnapshot;
  workers?: WorkerState[];
  youtubeCooldownUntil?: number | null;
  /** Pausa só do download de áudio (Whisper); as legendas seguem */
  audioCooldownUntil?: number | null;
}

/** Espelha WorkerState de src/core/ingest-engine.ts */
export interface WorkerState {
  id: 'captions' | 'whisper' | 'indexer';
  busy: Array<{ videoId: string; title: string; detail: string; since: number }>;
  waiting: number;
  done: number;
  history: Array<{
    videoId: string;
    title: string;
    result: 'ok' | 'handoff' | 'fail';
    detail: string;
    skipReason?: 'members_only' | 'private' | 'removed';
    ms: number;
    at: number;
  }>;
}

/** Espelha IngestJob / QueueSnapshot de src/core/ingest-engine.ts */
export interface IngestJob {
  id: string;
  channelHandle: string;
  title: string;
  limit: number;
  status: 'queued' | 'running' | 'done' | 'error';
  addedAt: string;
  finishedAt?: string;
  doneVideos: number;
  doneContentSec: number;
  remainingVideos: number | null;
  avgVideoSec: number;
  sliceUsedSec: number;
  costSec?: number;
  costVideos?: number;
  /** Tempo de máquina esperado por vídeo (medido no canal ou estimado) */
  costPerVideo: number;
  skipped: string[];
  auto?: boolean;
  requested?: boolean;
  error?: string;
  avatar: string | null;
}

export interface QueueSnapshot {
  paused: boolean;
  running: boolean;
  activeId: string | null;
  sliceSec: number;
  rate: number | null;
  jobs: IngestJob[];
}

/** Espelha SystemTelemetry de src/core/telemetry.ts (/api/system/telemetry) */
export interface SystemTelemetry {
  gpu: {
    available: boolean;
    name: string;
    vramUsedMb: number;
    vramTotalMb: number;
    tempC: number;
    gpuUtilPercent: number;
    powerDrawW: number;
  };
  system: {
    cpuModel: string;
    cpuCores: number;
    loadAvg: number;
    ramUsedMb: number;
    ramTotalMb: number;
    nodeRssMb: number;
  };
  embedder: { status: 'online' | 'offline'; device: string; model: string };
  library: {
    totalDiscovered: number;
    totalIndexed: number;
    totalPending: number;
    totalNoSubtitles: number;
    totalChunks: number;
  };
}
