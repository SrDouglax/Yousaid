import React from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, SkipBack } from 'lucide-react';
import { IconButton, Segmented } from './ui.js';

// Múltiplos do tempo real: em 1× cada trecho leva o que dura no vídeo e a legenda acompanha a fala
export const TOUR_SPEEDS = ['1', '2', '4', '10', '30'] as const;
export type TourSpeed = (typeof TOUR_SPEEDS)[number];

interface TrajectoryPlayerProps {
  count: number;
  index: number;
  playing: boolean;
  speed: TourSpeed;
  /** O que mostrar da posição atual (ex.: o minuto do trecho no vídeo) */
  label?: string;
  onPlay: () => void;
  onPause: () => void;
  onSeek: (index: number) => void;
  onSpeed: (speed: TourSpeed) => void;
}

/** Controles do passeio pela trajetória: a câmera acompanha a linha, como um player */
export const TrajectoryPlayer: React.FC<TrajectoryPlayerProps> = ({
  count,
  index,
  playing,
  speed,
  label,
  onPlay,
  onPause,
  onSeek,
  onSpeed
}) => (
  <div className="pointer-events-auto flex max-w-[calc(100vw-2rem)] items-center gap-1 rounded-xl bg-surface/90 px-1.5 py-1 shadow-2xl ring-1 ring-line-strong backdrop-blur-md">
    <IconButton onClick={() => onSeek(0)} title="Voltar ao início">
      <SkipBack size={14} />
    </IconButton>
    <IconButton onClick={() => onSeek(index - 1)} disabled={index <= 0} title="Trecho anterior" className="disabled:opacity-40">
      <ChevronLeft size={16} />
    </IconButton>
    <button
      type="button"
      onClick={playing ? onPause : onPlay}
      title={playing ? 'Pausar' : index >= count - 1 ? 'Recomeçar' : 'Passear pela trajetória'}
      className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-fg text-canvas transition-colors hover:bg-white"
    >
      {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" className="ml-0.5" />}
    </button>
    <IconButton onClick={() => onSeek(index + 1)} disabled={index >= count - 1} title="Próximo trecho" className="disabled:opacity-40">
      <ChevronRight size={16} />
    </IconButton>

    <input
      type="range"
      min={0}
      max={Math.max(0, count - 1)}
      value={index}
      onChange={(e) => onSeek(Number(e.target.value))}
      aria-label="Posição na trajetória"
      className="mx-2 h-1 w-40 min-w-0 cursor-pointer accent-accent max-sm:w-20"
    />
    <span className="min-w-[4.5rem] pr-1 text-right font-mono text-[11px] text-fg-3 tabular-nums">
      {index + 1}/{count}
      {label && <span className="block text-[10px] text-fg-4">{label}</span>}
    </span>

    <Segmented
      className="ml-1 max-sm:hidden"
      value={speed}
      onChange={onSpeed}
      options={TOUR_SPEEDS.map((s) => ({
        value: s,
        label: `${s}×`,
        hint: s === '1' ? 'Tempo real: a legenda acompanha a fala' : `${s} vezes mais rápido que o vídeo`
      }))}
    />
  </div>
);
