import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { LiveTranscript } from '../types.js';
import { Spinner, cx, formatTimestamp } from './ui.js';

const PREVIEW_COUNT = 3;

export const LiveTranscriptPanel: React.FC<{ transcript: LiveTranscript }> = ({ transcript }) => {
  const [expanded, setExpanded] = useState(false);
  const listRef = useRef<HTMLOListElement | null>(null);
  const stickToBottom = useRef(true);

  const { phase, durationSec, processedSec, segments } = transcript;
  const progress = durationSec ? Math.min(100, (processedSec / durationSec) * 100) : 0;
  const visible = expanded ? segments : segments.slice(-PREVIEW_COUNT);

  useEffect(() => setExpanded(false), [transcript.videoId]);

  // Acompanha o fim da transcrição, a menos que o usuário tenha rolado para cima
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && expanded && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [segments.length, expanded]);

  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex items-center gap-2 text-xs">
        {phase !== 'done' && <Spinner className="size-3 text-fg-3" />}
        <span className="text-fg-2">
          {phase === 'waiting'
            ? `Esperando o YouTube liberar${transcript.waitUntil ? ` · ~${Math.max(1, Math.ceil((transcript.waitUntil - Date.now()) / 60_000))} min` : ''}`
            : phase === 'downloading'
              ? 'Baixando áudio…'
              : phase === 'done'
                ? 'Áudio transcrito'
                : 'Transcrevendo áudio'}
        </span>
        {durationSec !== null && (
          <span className="font-mono text-fg-4 tabular-nums">
            {formatTimestamp(processedSec)} / {formatTimestamp(durationSec)}
          </span>
        )}
        {segments.length > PREVIEW_COUNT && (
          <button
            type="button"
            onClick={() => {
              stickToBottom.current = true;
              setExpanded(!expanded);
            }}
            className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-fg-3 transition-colors hover:bg-white/[0.05] hover:text-fg-2"
          >
            {expanded ? 'Recolher' : `Ver tudo · ${segments.length}`}
            <ChevronDown size={12} className={cx('transition-transform', expanded && 'rotate-180')} />
          </button>
        )}
      </div>

      {durationSec !== null && phase !== 'done' && (
        <div className="mt-2 h-0.5 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full rounded-full bg-fg-3 transition-[width] duration-500" style={{ width: `${progress}%` }} />
        </div>
      )}

      {segments.length > 0 && (
        <ol
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className={cx(
            'mt-2 space-y-1 text-[13px] leading-relaxed',
            expanded
              ? 'max-h-80 overflow-y-auto pr-1'
              : '[mask-image:linear-gradient(to_bottom,transparent,black_40%)]'
          )}
        >
          {visible.map((seg, idx) => (
            <li key={seg.startMs + ':' + idx} className="flex gap-3 animate-fade-in">
              <span className="w-10 shrink-0 pt-px font-mono text-[11px] text-fg-4 tabular-nums">
                {formatTimestamp(seg.startMs / 1000)}
              </span>
              <span className="text-fg-2">{seg.text}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
};
