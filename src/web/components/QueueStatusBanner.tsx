import React, { useEffect, useState } from 'react';
import { ListOrdered } from 'lucide-react';
import type { QueueSnapshot } from '../types.js';
import { IngestQueuePanel } from './IngestQueuePanel.js';
import { Modal, Spinner } from './ui.js';

const POLL_MS = 8000;
const IDLE_POLL_MS = 30000;
export const QUEUE_CHANGED = 'yousaid:queue-changed';

/** Aviso no Consultar enquanto o canal está na fila de indexação, com a fila completa só para leitura */
export const QueueStatusBanner: React.FC<{ channelHandle: string }> = ({ channelHandle }) => {
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  const [showQueue, setShowQueue] = useState(false);

  const open = queue?.jobs.filter((j) => j.status === 'queued' || j.status === 'running') ?? [];
  const job = open.find((j) => j.channelHandle === channelHandle);

  useEffect(() => {
    setQueue(null);
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const load = () =>
      fetch('/api/ingest/queue')
        .then((res) => (res.ok ? res.json() : null))
        .then((data: QueueSnapshot | null) => {
          if (stopped || !data) return;
          setQueue(data);
          const listed = data.jobs.some((j) => j.channelHandle === channelHandle && (j.status === 'queued' || j.status === 'running'));
          clearTimeout(timer);
          timer = setTimeout(load, listed ? POLL_MS : IDLE_POLL_MS);
        })
        .catch(() => {});
    load();
    // Pedido feito agora (mesmo com este canal já aberto): atualiza na hora
    const onChanged = () => load();
    window.addEventListener(QUEUE_CHANGED, onChanged);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener(QUEUE_CHANGED, onChanged);
    };
  }, [channelHandle]);

  if (!job || !queue) return null;
  const total = job.doneVideos + (job.remainingVideos ?? 0);
  const active = job.id === queue.activeId && queue.running;
  const ahead = open.findIndex((j) => j.id === job.id);

  return (
    <>
      <div className="mx-auto mt-4 flex w-full max-w-2xl items-center gap-3 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-3 rounded-xl bg-surface px-3.5 py-2.5 text-xs ring-1 ring-line">
          {active ? <Spinner className="size-3.5 shrink-0" /> : <ListOrdered size={14} className="shrink-0 text-fg-4" />}
          <span className="min-w-0 flex-1 truncate text-fg-3">
            <span className="text-fg-2">
              {active ? 'Indexando este canal' : queue.paused ? 'Na fila · fila pausada no momento' : 'Canal na fila de indexação'}
            </span>
            {' · '}
            {job.remainingVideos === null
              ? 'lendo a lista de vídeos…'
              : `${job.doneVideos.toLocaleString('pt-BR')} de ${total.toLocaleString('pt-BR')} vídeos`}
            {!active && !queue.paused && ahead > 0 && ` · ${ahead} ${ahead === 1 ? 'canal' : 'canais'} antes`}
          </span>
          <button type="button" onClick={() => setShowQueue(true)} className="shrink-0 cursor-pointer text-fg-3 transition-colors hover:text-fg">
            Ver fila
          </button>
        </div>
      </div>
      {showQueue && (
        <Modal onClose={() => setShowQueue(false)} className="max-h-[85dvh] max-w-3xl overflow-y-auto p-5">
          <IngestQueuePanel queue={queue} readOnly highlight={channelHandle} />
        </Modal>
      )}
    </>
  );
};
