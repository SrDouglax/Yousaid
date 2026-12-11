export interface VideoMetadata {
  id: string;
  title: string;
  description: string;
  durationSeconds: number;
  publishedAt: string;
  url: string;
  viewsText?: string;
  timeAgoText?: string;
  /** Selo "Só para membros": não dá para baixar nem transcrever sem ser membro */
  membersOnly?: boolean;
  /** Transmissão ao vivo já encerrada (aba "Ao vivo"): só entra com legenda do YouTube, sem Whisper */
  isLive?: boolean;
}

export interface RawTranscriptSegment {
  text: string;
  startMs: number;
  durationMs: number;
}

export interface VideoTranscriptData {
  videoId: string;
  title: string;
  channelHandle: string;
  publishedAt: string;
  segments: RawTranscriptSegment[];
  /** Origem da transcrição: legenda do YouTube ou áudio transcrito localmente (Whisper) */
  source?: TranscriptSource;
  /** Motivo quando o vídeo não pode ser transcrito (só membros, privado, removido): não é tentado de novo */
  unavailable?: 'members_only' | 'private' | 'removed';
}

export type TranscriptSource = 'captions' | 'whisper';

export interface KnowledgeChunk {
  id: string;
  text: string;
  videoId: string;
  videoTitle: string;
  channelHandle: string;
  startSeconds: number;
  endSeconds: number;
  url: string;
  publishedAt: string;
  viewsText?: string;
  timeAgoText?: string;
  channelIndex?: number;
  durationSeconds?: number;
}

export interface SearchResult extends KnowledgeChunk {
  score: number;
  rawScore?: number;
  recencyBoost?: number;
  isMerged?: boolean;
  mergedCount?: number;
  originalChunkIds?: string[];
  contextExpanded?: boolean;
  channelIndex?: number;
  /** Fim do trecho anterior e começo do seguinte, para dar contexto à resposta */
  contextBefore?: string;
  contextAfter?: string;
  videoDescription?: string;
  /** Fala do trecho com o início de cada frase marcado ("[7:07|427] ..."), para citar o segundo exato */
  timedText?: string;
}
