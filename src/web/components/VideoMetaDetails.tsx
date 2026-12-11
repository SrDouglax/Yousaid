import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Morph, cx, formatTimestamp } from './ui.js';

interface VideoInfo {
  videoId: string;
  title: string;
  description?: string;
  durationSeconds?: number;
  viewCount?: number | null;
  viewsText?: string;
  publishDate?: string | null;
  timeAgoText?: string;
  category?: string | null;
  position: number | null;
  channelVideos: number;
  indexedChunks: number;
  source: 'captions' | 'whisper' | null;
}

// Cache da sessão: reabrir o mesmo vídeo não refaz a requisição
const cache = new Map<string, Promise<VideoInfo | null>>();
// Respostas já recebidas, lidas de forma síncrona: vídeo em cache abre sem passar pelo esqueleto
const resolved = new Map<string, VideoInfo>();

/** Busca antecipada (ex.: hover num resultado) para o painel abrir já com os dados */
export function prefetchVideoInfo(channelHandle: string, videoId: string) {
  void loadInfo(channelHandle, videoId);
}

function loadInfo(channelHandle: string, videoId: string): Promise<VideoInfo | null> {
  const key = `${channelHandle}:${videoId}`;
  if (!cache.has(key)) {
    const params = new URLSearchParams({ channel: channelHandle, videoId });
    cache.set(
      key,
      fetch(`/api/video/info?${params}`)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null)
        .then((info) => {
          if (info) resolved.set(key, info);
          else cache.delete(key); // falhou: tenta de novo na próxima abertura
          return info;
        })
    );
  }
  return cache.get(key)!;
}

const compact = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
const fullDate = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' });

interface VideoMetaDetailsProps {
  channelHandle: string;
  videoId: string;
  /** Título conhecido antes da resposta (evita o painel "piscar") */
  fallbackTitle: string;
  /** Início do trecho selecionado; sem ele (modo vídeos) não mostra a posição no vídeo */
  startSeconds?: number;
  endSeconds?: number;
}

/**
 * Título original, data, duração, views, posição do trecho no vídeo e descrição.
 * Sem esqueleto: ao trocar de vídeo, os dados anteriores ficam (esmaecidos) até os novos chegarem,
 * e cada parte se transforma no lugar.
 */
export const VideoMetaDetails: React.FC<VideoMetaDetailsProps> = ({
  channelHandle,
  videoId,
  fallbackTitle,
  startSeconds,
  endSeconds
}) => {
  const [info, setInfo] = useState<VideoInfo | null>(() => resolved.get(`${channelHandle}:${videoId}`) ?? null);
  const [descOpen, setDescOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setDescOpen(false);
    const hit = resolved.get(`${channelHandle}:${videoId}`);
    if (hit) {
      setInfo(hit);
      return;
    }
    loadInfo(channelHandle, videoId).then((result) => {
      if (!cancelled && result) setInfo(result);
    });
    return () => {
      cancelled = true;
    };
  }, [channelHandle, videoId]);

  const current = info?.videoId === videoId;
  // Enquanto os dados do próximo vídeo não chegam, a barra segue no trecho anterior (em vez de sumir e voltar)
  const lastSpan = useRef<{ start?: number; end?: number }>({});
  if (current) lastSpan.current = { start: startSeconds, end: endSeconds };
  const spanStart = current ? startSeconds : lastSpan.current.start;
  const spanEnd = current ? endSeconds : lastSpan.current.end;
  const duration = info?.durationSeconds || 0;
  const published = info?.publishDate ? new Date(info.publishDate) : null;
  const facts = [
    published && !Number.isNaN(published.getTime()) ? fullDate.format(published) : null,
    info?.timeAgoText || null,
    duration ? formatTimestamp(duration) : null,
    info?.viewCount != null ? `${compact.format(info.viewCount)} visualizações` : info?.viewsText || null
  ]
    .filter(Boolean)
    .join(' · ');
  const title = current ? info!.title || fallbackTitle : fallbackTitle;

  return (
    <div>
      <div className="relative">
        <Morph id={title} as="h4" className="text-sm leading-snug font-medium">
          {title}
        </Morph>
      </div>

      {info && (
        <motion.div
          initial={{ opacity: 0, filter: 'blur(6px)' }}
          animate={{ opacity: current ? 1 : 0.35, filter: 'blur(0px)' }}
          transition={{ duration: 0.28 }}
        >
          {facts && (
            <div className="relative mt-1.5">
              <Morph id={facts} as="p" className="text-xs text-fg-3">
                {facts}
              </Morph>
            </div>
          )}

          {spanStart !== undefined && duration > 0 && (
            <div className="mt-3">
              <div className="flex justify-between font-mono text-[11px] text-fg-4 tabular-nums">
                <span>
                  trecho em{' '}
                  <span className="relative inline-block text-accent">
                    <Morph id={spanStart} as="span" className="inline-block">
                      {formatTimestamp(spanStart)}
                    </Morph>
                  </span>
                </span>
                <span>{formatTimestamp(duration)}</span>
              </div>
              <div className="relative mt-1 h-1 rounded-full bg-white/[0.08]">
                {/* A marca desliza até a posição do trecho dentro do vídeo */}
                <motion.div
                  className="absolute inset-y-0 rounded-full bg-accent"
                  initial={false}
                  animate={{
                    left: `${Math.min(100, (spanStart / duration) * 100)}%`,
                    width: `${Math.max(1.5, (((spanEnd ?? spanStart) - spanStart) / duration) * 100)}%`
                  }}
                  transition={{ type: 'spring', stiffness: 260, damping: 30 }}
                />
              </div>
            </div>
          )}

          <div className="relative mt-3">
            <Morph id={`chips-${info.videoId}`} className="flex flex-wrap gap-1.5">
              {info.source && (
                <Chip title={info.source === 'whisper' ? 'Sem legenda no YouTube: áudio transcrito localmente' : undefined}>
                  {info.source === 'whisper' ? 'Transcrito do áudio' : 'Legenda do YouTube'}
                </Chip>
              )}
              {info.indexedChunks > 0 && <Chip>{info.indexedChunks} trechos indexados</Chip>}
              {info.position && (
                <Chip title="Posição na ordem de publicação (1 = mais recente)">
                  #{info.position} de {info.channelVideos} no canal
                </Chip>
              )}
            </Morph>
          </div>

          {info.description && (
            <div className="relative mt-3">
              <Morph id={`desc-${info.videoId}`}>
                <p className={cx('text-xs leading-relaxed whitespace-pre-line text-fg-3', !descOpen && 'line-clamp-3')}>
                  {info.description}
                </p>
                <button
                  type="button"
                  onClick={() => setDescOpen(!descOpen)}
                  className="mt-1 cursor-pointer text-[11px] text-fg-4 hover:text-fg-2"
                >
                  {descOpen ? 'Mostrar menos' : 'Descrição completa'}
                </button>
              </Morph>
            </div>
          )}
        </motion.div>
      )}
    </div>
  );
};

const Chip: React.FC<{ children: React.ReactNode; title?: string }> = ({ children, title }) => (
  <span title={title} className="rounded-md bg-white/[0.05] px-1.5 py-0.5 text-[11px] text-fg-3 ring-1 ring-line">
    {children}
  </span>
);
