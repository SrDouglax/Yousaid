import React, { useState, useEffect, useRef, useMemo } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Ban, ChevronDown, Lock, Pause, Play, Search } from 'lucide-react';
import { IngestLog, IngestState, SystemTelemetry } from '../types.js';
import { Button, Dot, Segmented, cx, formatTimestamp } from './ui.js';
import { useUrlState } from '../url-state.js';
import { LiveTranscriptPanel } from './LiveTranscriptPanel.js';
import { IngestWorkers } from './IngestWorkers.js';

interface IngestStudioViewProps {
  channelHandle: string;
  onInspectVideo: (videoId: string, videoTitle: string) => void;
  onStateUpdate?: (state: IngestState) => void;
  onOpenQueue?: () => void;
}

interface QueueVideo {
  videoId: string;
  title: string;
  status: 'indexed' | 'pending' | 'no_subtitles' | 'members_only';
  chunksCount?: number;
  timeAgoText?: string;
  source?: 'captions' | 'whisper';
}

type Panel = 'videos' | 'log';
const VIDEO_FILTERS = ['all', 'indexed', 'pending', 'skipped'] as const;
type VideoFilter = (typeof VIDEO_FILTERS)[number];

const BATCH_OPTIONS = [
  { value: 0, label: 'Todos' },
  { value: 5, label: '5' },
  { value: 10, label: '10' },
  { value: 25, label: '25' },
  { value: 50, label: '50' }
];

const LOG_TONE: Record<IngestLog['type'], string> = {
  info: 'text-fg-3',
  success: 'text-ok',
  warn: 'text-warn',
  error: 'text-accent'
};

const PAGE_SIZE = 100;

const fmtDuration = (sec?: number | null) => (sec && sec > 0 ? formatTimestamp(sec) : '—');

export const IngestStudioView: React.FC<IngestStudioViewProps> = ({ channelHandle, onInspectVideo, onStateUpdate, onOpenQueue }) => {
  const [limit, setLimit] = useState<number>(0);
  const [isStarting, setIsStarting] = useState(false);
  const [panel, setPanel] = useState<Panel>('videos');
  const [filter, setFilter] = useUrlState<VideoFilter>('filtro', 'all', { allowed: VIDEO_FILTERS });
  const [search, setSearch] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [logs, setLogs] = useState<IngestLog[]>([]);
  const [queue, setQueue] = useState<QueueVideo[]>([]);
  const [state, setState] = useState<IngestState | null>(null);
  const [telemetry, setTelemetry] = useState<SystemTelemetry | null>(null);

  const logsBoxRef = useRef<HTMLDivElement | null>(null);
  const logsSeededRef = useRef(false);

  useEffect(() => {
    const eventSource = new EventSource('/api/ingest/events');
    eventSource.onmessage = (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (payload.type === 'state') {
          // Atualizações ao vivo vêm sem o log; mantém o que já existe
          setState((prev) => ({ ...payload.data, logs: payload.data.logs ?? prev?.logs ?? [] }));
          onStateUpdate?.(payload.data);
          if (payload.data.logs && logsSeededRef.current === false) {
            logsSeededRef.current = true;
            setLogs(payload.data.logs);
          }
        } else if (payload.type === 'log') {
          setLogs((prev) => [...prev.slice(-300), payload.data]);
        }
      } catch {}
    };
    return () => eventSource.close();
  }, [onStateUpdate]);

  // Uma consulta de cada vez: se a anterior ainda não voltou, pula esta rodada
  // (pedidos acumulados ocupavam as conexões do navegador e travavam as atualizações ao vivo)
  const inFlight = useRef({ queue: false, telemetry: false });

  const loadQueue = async () => {
    if (inFlight.current.queue) return;
    inFlight.current.queue = true;
    try {
      const res = await fetch(`/api/audit?channel=${encodeURIComponent(channelHandle)}`);
      const data = await res.json();
      setQueue(data.videos || []);
    } catch {
    } finally {
      inFlight.current.queue = false;
    }
  };

  const loadTelemetry = async () => {
    if (inFlight.current.telemetry) return;
    inFlight.current.telemetry = true;
    try {
      const res = await fetch(`/api/system/telemetry?channel=${encodeURIComponent(channelHandle)}`);
      setTelemetry(await res.json());
    } catch {
    } finally {
      inFlight.current.telemetry = false;
    }
  };

  useEffect(() => {
    loadQueue();
    loadTelemetry();
    const interval = setInterval(() => {
      loadQueue();
      loadTelemetry();
    }, 5000);
    return () => clearInterval(interval);
  }, [channelHandle]);

  useEffect(() => {
    const box = logsBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [logs, panel]);

  const handleStart = async () => {
    setIsStarting(true);
    try {
      await fetch('/api/ingest/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: channelHandle, limit })
      });
    } catch (err: any) {
      alert(`Falha ao iniciar: ${err.message}`);
    } finally {
      setIsStarting(false);
    }
  };

  const handleStop = async () => {
    try {
      await fetch('/api/ingest/stop', { method: 'POST' });
    } catch (err: any) {
      alert(`Falha ao parar: ${err.message}`);
    }
  };

  const isRunning = state?.status === 'running';
  const queueSnapshot = state?.queue;
  const openJobs = (queueSnapshot?.jobs ?? []).filter((j) => j.status === 'queued' || j.status === 'running');
  const channelJobIndex = openJobs.findIndex((j) => j.channelHandle === channelHandle);
  const channelJob = channelJobIndex >= 0 ? openJobs[channelJobIndex] : null;
  const channelActive = Boolean(channelJob && queueSnapshot?.activeId === channelJob.id && isRunning);
  const library = telemetry?.library;

  const counts = useMemo(() => {
    const indexed = queue.filter((v) => v.status === 'indexed').length;
    // Só membros e sem fala não contam como pendentes: não há o que indexar neles
    return { total: queue.length, indexed, pending: queue.filter((v) => v.status === 'pending').length };
  }, [queue]);

  // A fila (/api/audit) é a fonte mais atual; a telemetria completa os blocos
  const total = counts.total || library?.totalDiscovered || 0;
  const indexed = counts.total ? counts.indexed : library?.totalIndexed ?? 0;
  const pending = counts.total ? counts.pending : library?.totalPending ?? 0;
  const totalChunks = library?.totalChunks;
  const coverage = total > 0 ? Math.round((indexed / total) * 100) : 0;

  const visibleVideos = useMemo(() => {
    const term = search.trim().toLowerCase();
    return queue.filter((v) => {
      if (filter === 'indexed' && v.status !== 'indexed') return false;
      if (filter === 'pending' && v.status !== 'pending') return false;
      if (filter === 'skipped' && v.status !== 'members_only' && v.status !== 'no_subtitles') return false;
      return !term || v.title.toLowerCase().includes(term);
    });
  }, [queue, filter, search]);

  useEffect(() => setVisibleCount(PAGE_SIZE), [filter, search, channelHandle]);

  // Abas extras só aparecem quando há conteúdo para mostrar
  const panels: Array<{ id: Panel; label: string; count?: number }> = [
    { id: 'videos', label: 'Vídeos', count: queue.length },
    // Sempre visível: além da fila, guarda a atualização automática diária
    ...(logs.length > 0 ? [{ id: 'log' as Panel, label: 'Log', count: logs.length }] : [])
  ];
  const activePanel = panels.some((p) => p.id === panel) ? panel : 'videos';

  return (
    <div className="w-full">
      {/* Resumo + ação principal */}
      <section className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs text-fg-3">Vídeos indexados</p>
          <p className="mt-1 text-3xl font-medium tracking-tight tabular-nums">
            {indexed}
            <span className="text-fg-4"> / {total || '—'}</span>
          </p>
          <p className="mt-1 text-xs text-fg-3 tabular-nums">
            {pending > 0 ? `${pending} pendentes` : 'Tudo em dia'}
            {totalChunks !== undefined && ` · ${totalChunks.toLocaleString('pt-BR')} blocos`}
          </p>
        </div>

        {/* No celular os botões ficam à direita, abaixo do resumo */}
        <div className="flex flex-wrap items-center justify-end gap-2 self-end sm:self-auto">
          {channelJob ? (
            // Já está na fila: mostra a situação e leva para a seção Fila
            <button
              type="button"
              onClick={onOpenQueue}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-fg-2 ring-1 ring-line transition-colors hover:text-fg hover:ring-line-strong"
            >
              <Dot tone={channelActive ? 'ok' : 'idle'} pulse={channelActive} />
              {channelActive
                ? 'Indexando agora'
                : queueSnapshot?.paused
                  ? 'Na fila (pausada)'
                  : `Na fila · ${channelJobIndex + 1}º de ${openJobs.length}`}
            </button>
          ) : (
            pending > 0 && (
              <>
                <span className="mr-1 text-xs text-fg-4">Lote</span>
                <Segmented
                  value={limit}
                  onChange={setLimit}
                  options={BATCH_OPTIONS.map((o) => ({ ...o, hint: o.value ? `Processar ${o.value} vídeos` : 'Processar todos os pendentes' }))}
                />
                <Button variant="primary" onClick={handleStart} disabled={isStarting}>
                  <Play size={12} fill="currentColor" /> {openJobs.length > 0 ? 'Adicionar à fila' : 'Indexar pendentes'}
                </Button>
              </>
            )
          )}
          {isRunning && (
            <Button onClick={handleStop}>
              <Pause size={12} fill="currentColor" /> Pausar fila
            </Button>
          )}
        </div>
      </section>

      <div className="mt-6 h-1 overflow-hidden rounded-full bg-white/[0.06]">
        <motion.div
          className="h-full rounded-full bg-fg-2"
          initial={false}
          animate={{ width: `${coverage}%` }}
          transition={{ duration: 0.4 }}
        />
      </div>

      {/* Execução ao vivo — só enquanto roda */}
      <AnimatePresence initial={false}>
        {isRunning && state && (
          <motion.section
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="mt-6 rounded-xl bg-surface px-4 py-3 ring-1 ring-line">
              <div className="flex items-center gap-3">
                <Dot tone="ok" pulse />
                <p className="min-w-0 flex-1 truncate text-sm">
                  {state.channelHandle !== channelHandle && (
                    <span className="text-fg-3">{openJobs.find((j) => j.channelHandle === state.channelHandle)?.title ?? state.channelHandle} · </span>
                  )}
                  {state.currentVideoTitle || 'Preparando fila…'}
                </p>
                <span className="shrink-0 text-xs text-fg-3 tabular-nums">
                  {state.processedVideos}/{state.totalVideos}
                  {state.metrics.estimatedRemainingSeconds ? ` · ${fmtDuration(state.metrics.estimatedRemainingSeconds)}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setShowDetails(!showDetails)}
                  title={showDetails ? 'Esconder detalhes' : 'Detalhes'}
                  className="shrink-0 cursor-pointer text-fg-4 transition-colors hover:text-fg"
                >
                  <ChevronDown size={14} className={cx('transition-transform', showDetails && 'rotate-180')} />
                </button>
              </div>
              {(state.youtubeCooldownUntil || state.audioCooldownUntil) && (
                <p className="mt-2 text-xs text-warn">
                  YouTube limitou {state.youtubeCooldownUntil ? 'as legendas' : 'o áudio'} até{' '}
                  {new Date((state.youtubeCooldownUntil ?? state.audioCooldownUntil)!).toLocaleTimeString('pt-BR', {
                    hour: '2-digit',
                    minute: '2-digit'
                  })}
                  ; o resto segue.
                </p>
              )}
              {showDetails && (
                <div className="mt-1">
                  <p className="mt-2 truncate text-xs text-fg-3">{state.currentStep}</p>
                  {state.workers && <IngestWorkers workers={state.workers} live={state.liveTranscript} />}
                  {state.liveTranscript && <LiveTranscriptPanel transcript={state.liveTranscript} />}
                </div>
              )}
            </div>
          </motion.section>
        )}
      </AnimatePresence>

      {/* Painéis */}
      <div className="mt-10 flex items-center gap-1 border-b border-line">
        {panels.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => setPanel(p.id)}
            className={cx(
              '-mb-px flex cursor-pointer items-center gap-1.5 border-b px-3 py-2.5 text-sm transition-colors',
              activePanel === p.id ? 'border-fg text-fg' : 'border-transparent text-fg-3 hover:text-fg-2'
            )}
          >
            {p.label}
            {p.count !== undefined && <span className="font-mono text-xs text-fg-4 tabular-nums">{p.count}</span>}
          </button>
        ))}
      </div>

      <div className="mt-4">
        {activePanel === 'videos' && (
          <>
            {queue.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <Segmented
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { value: 'all', label: 'Todos' },
                    { value: 'indexed', label: 'Indexados' },
                    { value: 'pending', label: 'Pendentes' },
                    ...(queue.some((v) => v.status === 'members_only' || v.status === 'no_subtitles')
                      ? [{ value: 'skipped' as VideoFilter, label: 'Pulados', hint: 'Só para membros ou sem fala' }]
                      : [])
                  ]}
                />
                <label className="ml-auto flex h-8 w-full items-center gap-2 rounded-lg px-2.5 ring-1 ring-line focus-within:ring-line-strong sm:w-56">
                  <Search size={13} className="text-fg-4" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Buscar vídeo…"
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-fg-4"
                  />
                </label>
              </div>
            )}

            {visibleVideos.length === 0 ? (
              <p className="py-12 text-center text-sm text-fg-3">
                {queue.length === 0
                  ? 'Buscando a lista de vídeos do canal no YouTube… Canais grandes levam alguns segundos.'
                  : 'Nenhum vídeo encontrado.'}
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {visibleVideos.slice(0, visibleCount).map((v) => {
                  const isIndexed = v.status === 'indexed';
                  const isCurrent = isRunning && state?.currentVideoId === v.videoId;
                  return (
                    <li key={v.videoId}>
                      <button
                        type="button"
                        disabled={!isIndexed}
                        onClick={() => onInspectVideo(v.videoId, v.title)}
                        className="group flex w-full items-center gap-3 py-2.5 text-left enabled:cursor-pointer"
                      >
                        {/* Pulados ganham ícone no lugar do ponto: cadeado (só membros) ou proibido (sem fala) */}
                        {v.status === 'members_only' ? (
                          <Lock size={12} className="shrink-0 text-warn" aria-label="Só para membros" />
                        ) : v.status === 'no_subtitles' ? (
                          <Ban size={12} className="shrink-0 text-fg-4" aria-label="Sem fala para transcrever" />
                        ) : (
                          <Dot tone={isCurrent || isIndexed ? 'ok' : 'idle'} pulse={isCurrent} />
                        )}
                        <span
                          className={cx(
                            'min-w-0 flex-1 truncate text-sm transition-colors',
                            isIndexed ? 'text-fg-2 group-hover:text-fg' : 'text-fg-3'
                          )}
                        >
                          {v.title}
                        </span>
                        <span className="hidden shrink-0 text-xs text-fg-4 sm:inline">{v.timeAgoText}</span>
                        {v.source === 'whisper' && (
                          <span
                            title="Sem legenda no YouTube: transcrito do áudio com Whisper"
                            className="shrink-0 rounded bg-white/[0.06] px-1.5 py-px text-[10px] text-fg-3"
                          >
                            áudio
                          </span>
                        )}
                        <span className="w-24 shrink-0 text-right font-mono text-xs whitespace-nowrap text-fg-4 tabular-nums">
                          {isIndexed
                            ? `${v.chunksCount} blocos`
                            : v.status === 'members_only'
                              ? 'só membros'
                              : v.status === 'no_subtitles'
                                ? 'sem fala'
                                : 'pendente'}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {visibleVideos.length > visibleCount && (
              <div className="mt-2 flex justify-center">
                <Button variant="ghost" size="sm" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                  Mostrar mais · {visibleVideos.length - visibleCount} restantes
                </Button>
              </div>
            )}
          </>
        )}


        {activePanel === 'log' && (
          <div ref={logsBoxRef} className="max-h-[480px] overflow-y-auto rounded-xl bg-surface p-4 font-mono text-xs leading-6 ring-1 ring-line">
            {logs.map((log, idx) => (
              <div key={log.id || idx} className="flex gap-3">
                <span className="shrink-0 text-fg-4 tabular-nums">{log.time}</span>
                <span className={LOG_TONE[log.type] ?? 'text-fg-3'}>{log.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
