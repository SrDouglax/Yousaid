import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ExternalLink, Play, X } from 'lucide-react';
import { SearchResult } from '../types.js';
import { IconButton, TermHighlight, cx, formatTimestamp, matchesStem } from './ui.js';

const WINDOW_WORDS = 42;

/** Tira marcações da legenda ([Música]) e troca ">>" (troca de fala) por travessão */
const cleanTranscript = (text: string) =>
  text
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s*>>\s*/g, ' — ')
    .replace(/\s+/g, ' ')
    .replace(/^ — /, '')
    .trim();

/**
 * Janela de ~42 palavras com mais palavras de interesse (as que respondem valem o dobro).
 * Devolve os limites em caracteres, para mostrar só essa parte no card fechado e realçá-la no aberto.
 */
function bestWindow(text: string, stems: string[], strong: string[]): { start: number; end: number; hits: number } {
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  if (words.length <= WINDOW_WORDS) return { start: 0, end: text.length, hits: 0 };
  const weight = words.map((w) => (matchesStem(w[0], strong) ? 2 : matchesStem(w[0], stems) ? 1 : 0));
  let best = 0;
  let bestScore = -1;
  let sum = weight.slice(0, WINDOW_WORDS).reduce((a: number, b) => a + b, 0);
  for (let i = 0; i + WINDOW_WORDS <= words.length; i++) {
    if (i > 0) sum += weight[i + WINDOW_WORDS - 1] - weight[i - 1];
    // Em empate fica a primeira janela; com acerto, centraliza um pouco antes dele
    if (sum > bestScore) {
      bestScore = sum;
      best = i;
    }
  }
  if (bestScore > 0) {
    const firstHit = weight.findIndex((w, j) => j >= best && w > 0);
    best = Math.max(0, Math.min(words.length - WINDOW_WORDS, firstHit - 8));
  }
  const last = words[best + WINDOW_WORDS - 1];
  return { start: words[best].index!, end: last.index! + last[0].length, hits: bestScore };
}

interface CitationCardProps {
  source: SearchResult;
  /** Raízes das palavras buscadas e das que respondem à pergunta (negrito da resposta) */
  stems: string[];
  strong: string[];
  isPlaying: boolean;
  onPlay: () => void;
  onStop: () => void;
  index: number;
}

export const CitationCard: React.FC<CitationCardProps> = ({ source, isPlaying, onPlay, onStop, index, stems, strong }) => {
  const [imgSrc, setImgSrc] = useState(`https://i.ytimg.com/vi/${source.videoId}/mqdefault.jpg`);

  const time = formatTimestamp(source.startSeconds);
  const date =
    source.timeAgoText ||
    (source.publishedAt ? new Date(source.publishedAt).toLocaleDateString('pt-BR') : null);
  const meta = [date, source.viewsText && (/visualiza|views/i.test(source.viewsText) ? source.viewsText : `${source.viewsText} views`)].filter(Boolean).join(' · ');

  const text = useMemo(() => cleanTranscript(source.text), [source.text]);
  const focus = useMemo(() => bestWindow(text, stems, strong), [text, stems, strong]);
  const before = text.slice(0, focus.start);
  const core = text.slice(focus.start, focus.end);
  const after = text.slice(focus.end);

  return (
    <motion.article
      id={`citation-card-${source.videoId}-${source.startSeconds}`}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.04, 0.2), duration: 0.2 }}
      className={cx(
        'scroll-mt-32 overflow-hidden rounded-xl transition-colors',
        isPlaying ? 'bg-surface ring-1 ring-line-strong' : 'hover:bg-white/[0.03]'
      )}
    >
      <AnimatePresence initial={false}>
        {isPlaying && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="aspect-video w-full bg-black">
              <iframe
                className="size-full"
                src={`https://www.youtube.com/embed/${source.videoId}?autoplay=1&start=${source.startSeconds}&enablejsapi=1`}
                title={source.videoTitle}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div
        role={isPlaying ? undefined : 'button'}
        tabIndex={isPlaying ? undefined : 0}
        onClick={isPlaying ? undefined : onPlay}
        onKeyDown={(e) => {
          if (!isPlaying && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            onPlay();
          }
        }}
        className={cx('group flex gap-4 p-3', !isPlaying && 'cursor-pointer')}
      >
        {!isPlaying && (
          <div className="relative aspect-video w-36 shrink-0 overflow-hidden rounded-lg bg-raised">
            <img
              src={imgSrc}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgSrc(`https://i.ytimg.com/vi/${source.videoId}/default.jpg`)}
              className="size-full object-cover opacity-90 transition-opacity group-hover:opacity-100"
            />
            <span className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100">
              <Play size={18} fill="white" className="text-white" />
            </span>
            <span className="absolute bottom-1 left-1 rounded bg-black/80 px-1 font-mono text-[10px] leading-4 text-white tabular-nums">
              {time}
            </span>
          </div>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <h4 className="line-clamp-1 flex-1 text-sm font-medium text-fg" title={source.videoTitle}>
              {source.videoTitle || 'Vídeo'}
            </h4>
            {isPlaying && (
              <div className="-mt-1 -mr-1 flex shrink-0">
                <a
                  href={`https://youtu.be/${source.videoId}?t=${source.startSeconds}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Abrir no YouTube"
                  className="inline-flex size-8 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
                >
                  <ExternalLink size={14} />
                </a>
                <IconButton onClick={onStop} title="Fechar player">
                  <X size={15} />
                </IconButton>
              </div>
            )}
          </div>
          <p className="mt-0.5 text-xs text-fg-4">
            {isPlaying && <span className="font-mono text-accent tabular-nums">{time} · </span>}
            {meta}
          </p>
          {isPlaying ? (
            <div className="mt-2 text-[13px] leading-relaxed text-fg-3">
              {source.contextBefore && (
                <span className="text-fg-4">…{cleanTranscript(source.contextBefore)} </span>
              )}
              <TermHighlight text={before} stems={stems} strong={strong} />
              <span className="rounded bg-white/[0.05] text-fg-2 [box-decoration-break:clone] px-0.5">
                <TermHighlight text={core} stems={stems} strong={strong} />
              </span>
              <TermHighlight text={after} stems={stems} strong={strong} />
              {source.contextAfter && <span className="text-fg-4"> {cleanTranscript(source.contextAfter)}…</span>}
            </div>
          ) : (
            <p className="mt-2 line-clamp-3 text-[13px] leading-relaxed text-fg-2">
              {focus.start > 0 && '…'}
              <TermHighlight text={core} stems={stems} strong={strong} />
              {focus.end < text.length && '…'}
            </p>
          )}
        </div>
      </div>
    </motion.article>
  );
};
