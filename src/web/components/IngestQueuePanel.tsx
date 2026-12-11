import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Pause, Play, RefreshCw, X } from 'lucide-react';
import type { IngestJob, QueueSnapshot } from '../types.js';
import { Button, IconButton, Segmented, Spinner, cx } from './ui.js';
import { SERIES } from './charts.js';

// Só uma trava contra laço infinito: a simulação vai até o último canal terminar
const MAX_ROUNDS = 100_000;
const NEUTRAL = '#52525b';

interface Segment {
  job: IngestJob;
  videos: number;
  durationSec: number;
  startSec: number;
}

const isOpen = (job: IngestJob) => job.status === 'queued' || job.status === 'running';

/** "3 h 20 min", "2 dias" */
function formatSpan(sec: number): string {
  if (!Number.isFinite(sec)) return '—';
  if (sec < 60) return 'menos de 1 min';
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) {
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.round((sec / 86400) * 10) / 10;
  return `${d.toLocaleString('pt-BR')} ${d === 1 ? 'dia' : 'dias'}`;
}

const hours = (sec: number) => `${Math.round(sec / 360) / 10} h`.replace('.', ',');

/**
 * Previsão da ordem de processamento: simula o rodízio (cada canal usa uma vez de tempo de máquina
 * e passa a vez), começando pelo canal ativo com o que sobrou da vez dele.
 * O custo de cada canal é o tempo de máquina por vídeo medido nele (Whisper pesa bem mais que legenda).
 */
function projectSchedule(queue: QueueSnapshot): Segment[] {
  const open = queue.jobs.filter(isOpen);
  const activeIndex = Math.max(0, open.findIndex((j) => j.id === queue.activeId));
  const order = [...open.slice(activeIndex), ...open.slice(0, activeIndex)];
  const left = new Map(order.map((j) => [j.id, (j.remainingVideos ?? 0) * j.costPerVideo]));

  const segments: Segment[] = [];
  let clock = 0;
  let first = true;
  // Pedidos de visitantes só andam depois dos do administrador
  for (const group of [order.filter((j) => !j.requested), order.filter((j) => j.requested)])
    for (let round = 0; round < MAX_ROUNDS && group.some((j) => (left.get(j.id) ?? 0) > 0); round++) {
      for (const job of group) {
        const remaining = left.get(job.id) ?? 0;
        if (remaining <= 0) continue;
        const budget = first && job.id === queue.activeId ? Math.max(0, queue.sliceSec - job.sliceUsedSec) : queue.sliceSec;
        first = false;
        const take = Math.min(remaining, budget || queue.sliceSec);
        left.set(job.id, remaining - take);
        const videos = job.costPerVideo > 0 ? take / job.costPerVideo : 0;
        // Um canal sozinho na fila não passa a vez: junta com o bloco anterior dele
        const previous = segments[segments.length - 1];
        if (previous && previous.job.id === job.id) {
          previous.videos += videos;
          previous.durationSec += take;
        } else {
          segments.push({ job, videos, durationSec: take, startSec: clock });
        }
        clock += take;
      }
      first = false;
    }
  return segments;
}

interface AutoIndexStatus {
  enabled: boolean;
  hour: number;
  running: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResult: Array<{
    channelHandle: string;
    title: string;
    newVideos: number;
    error?: string;
  }>;
}

const whenFmt = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Liga/desliga a atualização diária, escolhe a hora e mostra o que a última encontrou */
const AutoIndexCard: React.FC = () => {
  const [status, setStatus] = useState<AutoIndexStatus | null>(null);

  const load = () =>
    fetch('/api/ingest/auto')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => data && setStatus(data))
      .catch(() => {});

  useEffect(() => {
    load();
  }, []);

  // Enquanto verifica os canais, acompanha até terminar
  useEffect(() => {
    if (!status?.running) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [status?.running]);

  const post = (url: string, body?: unknown) =>
    fetch(url, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    })
      .then((res) => res.json())
      .then(setStatus)
      .catch(() => {});

  if (!status) return null;
  const found = status.lastResult.reduce((sum, r) => sum + r.newVideos, 0);
  const channelsWithNew = status.lastResult.filter((r) => r.newVideos > 0);
  const failed = status.lastResult.filter((r) => r.error);

  return (
    <section className="rounded-xl p-4 ring-1 ring-line">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm">Atualização automática</h4>
          <p className="mt-0.5 text-xs text-fg-4">Todo dia confere os canais indexados e põe os vídeos novos na fila.</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {status.enabled && (
            <label className="flex items-center gap-1.5 text-xs text-fg-3">
              às
              <select
                value={status.hour}
                onChange={(e) => post('/api/ingest/auto', { hour: Number(e.target.value) })}
                className="h-7 cursor-pointer rounded-md bg-canvas px-1.5 text-xs text-fg ring-1 ring-line outline-none tabular-nums"
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {String(h).padStart(2, '0')}:00
                  </option>
                ))}
              </select>
            </label>
          )}
          <Segmented
            value={status.enabled ? 'on' : 'off'}
            onChange={(v) => post('/api/ingest/auto', { enabled: v === 'on' })}
            options={[
              { value: 'on', label: 'Ligada' },
              { value: 'off', label: 'Desligada' }
            ]}
          />
          <Button size="sm" onClick={() => post('/api/ingest/auto/run')} disabled={status.running}>
            {status.running ? <Spinner className="size-3" /> : <RefreshCw size={11} />} Verificar agora
          </Button>
        </div>
      </div>
      <p className="mt-3 text-xs text-fg-4">
        {status.running
          ? 'Conferindo os canais no YouTube…'
          : status.lastRunAt
            ? `Última: ${whenFmt.format(new Date(status.lastRunAt))} · ${
                found === 0
                  ? 'nenhum vídeo novo'
                  : `${found} ${found === 1 ? 'vídeo novo' : 'vídeos novos'} em ${channelsWithNew.map((r) => r.title).join(', ')}`
              }${failed.length ? ` · falhou em ${failed.map((r) => r.title).join(', ')}` : ''}`
            : 'Ainda não rodou.'}
        {status.enabled && status.nextRunAt && !status.running && ` · Próxima: ${whenFmt.format(new Date(status.nextRunAt))}`}
      </p>
    </section>
  );
};

interface IngestQueuePanelProps {
  queue: QueueSnapshot;
  onChanged?: (queue: QueueSnapshot) => void;
  /** Visitante: vê a fila, sem mexer nela */
  readOnly?: boolean;
  highlight?: string;
}

export const IngestQueuePanel: React.FC<IngestQueuePanelProps> = ({ queue, onChanged, readOnly, highlight }) => {
  const [hovered, setHovered] = useState<string | null>(null);
  const open = queue.jobs.filter(isOpen);
  const finished = queue.jobs.filter((j) => !isOpen(j));
  const segments = useMemo(() => projectSchedule(queue), [queue]);
  const total = segments.reduce((sum, s) => sum + s.durationSec, 0);

  // A cor segue o canal (ordem de entrada na fila), não a posição: reordenar não repinta
  const colorOf = useMemo(() => {
    const byAdded = [...open].sort((a, b) => a.addedAt.localeCompare(b.addedAt));
    return (job: IngestJob) => {
      const i = byAdded.findIndex((j) => j.id === job.id);
      return i >= 0 && i < SERIES.length ? SERIES[i] : NEUTRAL;
    };
  }, [open]);

  const startOf = (job: IngestJob) => segments.find((s) => s.job.id === job.id)?.startSec ?? null;
  const endOf = (job: IngestJob) => {
    const own = segments.filter((s) => s.job.id === job.id);
    const last = own[own.length - 1];
    return last ? last.startSec + last.durationSec : null;
  };

  const call = async (url: string, method = 'POST', body?: unknown) => {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.ok) onChanged?.(await res.json());
  };

  // Marcas do eixo do tempo: agora, pontos intermediários e o fim previsto
  const ticks = total > 0 ? [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, label: f === 0 ? 'agora' : `+${formatSpan(total * f)}` })) : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">Fila de indexação</h3>
          <p className="mt-1 max-w-xl text-xs text-fg-3">
            {readOnly && 'Canais pedidos por visitantes andam depois dos do administrador e só usam as legendas do YouTube. '}
            Cada canal tem {formatSpan(queue.sliceSec)} de processamento por vez e depois passa a vez. Canais sem legenda (Whisper) gastam
            mais máquina por vídeo, então andam menos por vez. Quando o canal da vez só tem áudio esperando o Whisper, os vídeos com legenda
            dos outros canais são adiantados.
          </p>
        </div>
        <div className="ml-auto">
          {!readOnly &&
            open.length > 0 &&
            (queue.paused ? (
              <Button size="sm" variant="primary" onClick={() => call('/api/ingest/queue/resume')}>
                <Play size={11} fill="currentColor" /> Retomar fila
              </Button>
            ) : (
              <Button size="sm" onClick={() => call('/api/ingest/queue/pause')}>
                <Pause size={11} fill="currentColor" /> Pausar fila
              </Button>
            ))}
        </div>
      </div>

      {!readOnly && <AutoIndexCard />}

      {open.length === 0 ? (
        <p className="rounded-xl py-10 text-center text-xs text-fg-4 ring-1 ring-line">
          Fila vazia. Use “Indexar pendentes” em um canal para colocá-lo aqui.
        </p>
      ) : (
        <>
          {/* Linha do tempo prevista: blocos na ordem em que serão processados, largura = tempo previsto */}
          <figure className="rounded-xl bg-surface p-4 ring-1 ring-line">
            <figcaption className="mb-3 flex flex-wrap items-baseline justify-between gap-2 text-xs">
              <span className="text-fg-2">Ordem prevista</span>
              <span className="text-fg-4">
                {queue.paused ? 'Pausada · ' : ''}termina em ~{formatSpan(total)}
                {queue.rate === null && ' (estimativa inicial)'}
              </span>
            </figcaption>
            {/* Uma linha por canal no mesmo eixo de tempo: trechos intercalados aparecem picotados,
                e o canal que sobra sozinho no fim aparece como uma barra contínua */}
            <div className="space-y-1.5">
              {open.map((job) => {
                const own = segments.filter((s) => s.job.id === job.id);
                return (
                  <div
                    key={job.id}
                    onMouseEnter={() => setHovered(job.id)}
                    onMouseLeave={() => setHovered(null)}
                    className={cx('transition-opacity', hovered && hovered !== job.id && 'opacity-30')}
                  >
                    <div className="relative h-5 overflow-hidden rounded bg-white/[0.03]">
                      {own.map((s, i) => (
                        <span
                          key={i}
                          title={`${job.title} · ~${Math.round(s.videos)} vídeos · ~${formatSpan(s.durationSec)} (${
                            s.startSec ? `começa em ~${formatSpan(s.startSec)}` : 'agora'
                          })`}
                          className="absolute inset-y-0"
                          style={{
                            left: `${(s.startSec / total) * 100}%`,
                            width: `max(2px, ${(s.durationSec / total) * 100}%)`,
                            background: colorOf(job)
                          }}
                        />
                      ))}
                      {job.id === queue.activeId && queue.running && !queue.paused && (
                        <span className="absolute inset-y-0 left-0 w-1 animate-pulse bg-white/70" />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="relative mt-2 h-4 text-[10px] text-fg-4 tabular-nums">
              {ticks.map((t) => (
                <span
                  key={t.f}
                  className="absolute -translate-x-1/2 whitespace-nowrap first:translate-x-0 last:-translate-x-full"
                  style={{ left: `${t.f * 100}%` }}
                >
                  {t.label}
                </span>
              ))}
            </div>
          </figure>

          {/* Pedidos na fila */}
          <ol className="space-y-1">
            {open.map((job, index) => {
              const active = job.id === queue.activeId && queue.running;
              const totalVideos = job.doneVideos + (job.remainingVideos ?? 0);
              const progress = totalVideos ? job.doneVideos / totalVideos : 0;
              const start = startOf(job);
              const end = endOf(job);
              return (
                <li
                  key={job.id}
                  onMouseEnter={() => setHovered(job.id)}
                  onMouseLeave={() => setHovered(null)}
                  className={cx(
                    'flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors',
                    active ? 'bg-surface ring-1 ring-line' : 'hover:bg-white/[0.03]',
                    highlight === job.channelHandle && 'ring-1 ring-accent/50'
                  )}
                >
                  <span className="h-8 w-1 shrink-0 rounded-full" style={{ background: colorOf(job) }} />
                  <span className="size-8 shrink-0 overflow-hidden rounded-full bg-raised ring-1 ring-line">
                    {job.avatar && <img src={job.avatar} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-sm text-fg">{job.title}</span>
                      {job.auto && (
                        <span className="shrink-0 rounded bg-white/[0.06] px-1.5 text-[10px] leading-4 text-fg-3">vídeos novos</span>
                      )}
                      {job.requested && (
                        <span className="shrink-0 rounded bg-white/[0.06] px-1.5 text-[10px] leading-4 text-fg-3">pedido</span>
                      )}
                      <span className={cx('shrink-0 text-xs', active ? 'text-ok' : 'text-fg-4')}>
                        {active
                          ? 'processando'
                          : queue.paused
                            ? 'pausado'
                            : start !== null && start >= 60
                              ? `começa em ~${formatSpan(start)}`
                              : 'próximo'}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${progress * 100}%`,
                          background: colorOf(job)
                        }}
                      />
                    </div>
                    <p className="mt-1 truncate text-xs text-fg-4 tabular-nums">
                      {job.remainingVideos === null
                        ? 'Lendo a lista de vídeos…'
                        : `${job.doneVideos.toLocaleString('pt-BR')} de ${totalVideos.toLocaleString('pt-BR')} vídeos · ${hours(
                            job.doneContentSec
                          )} de vídeo feitas${end !== null ? ` · termina em ~${formatSpan(end)}` : ''}`}
                      {job.limit > 0 && ` · lote de ${job.limit}`}
                    </p>
                  </div>
                  {!readOnly && (
                    <div className="flex shrink-0 items-center">
                      <IconButton
                        title="Subir na fila"
                        disabled={index === 0}
                        onClick={() =>
                          call(`/api/ingest/queue/${job.id}/move`, 'POST', {
                            direction: 'up'
                          })
                        }
                      >
                        <ChevronUp size={14} />
                      </IconButton>
                      <IconButton
                        title="Descer na fila"
                        disabled={index === open.length - 1}
                        onClick={() =>
                          call(`/api/ingest/queue/${job.id}/move`, 'POST', {
                            direction: 'down'
                          })
                        }
                      >
                        <ChevronDown size={14} />
                      </IconButton>
                      <IconButton title="Tirar da fila" onClick={() => call(`/api/ingest/queue/${job.id}`, 'DELETE')}>
                        <X size={14} />
                      </IconButton>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}

      {finished.length > 0 && (
        <div>
          <h4 className="mb-2 text-xs text-fg-4">Concluídos recentemente</h4>
          <ul className="space-y-1 text-xs text-fg-3">
            {finished
              .slice()
              .reverse()
              .map((job) => (
                <li key={job.id} className="flex items-center gap-2 px-3">
                  <span className={job.status === 'error' ? 'text-accent' : 'text-ok'}>{job.status === 'error' ? '✕' : '✓'}</span>
                  <span className="truncate text-fg-2">{job.title}</span>
                  <span className="shrink-0 text-fg-4 tabular-nums">
                    {job.status === 'error' ? job.error : `${job.doneVideos} vídeos · ${hours(job.doneContentSec)}`}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
};
