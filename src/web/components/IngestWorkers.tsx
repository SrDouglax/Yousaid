import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowRight, Ban, Check, Captions, Database, Lock, Mic, X, type LucideIcon } from 'lucide-react';
import type { LiveTranscript, WorkerState } from '../types.js';
import { Dot, cx } from './ui.js';

const META: Record<WorkerState['id'], { name: string; role: string; icon: LucideIcon }> = {
  captions: { name: 'Legendas', role: 'Rede · vários ao mesmo tempo', icon: Captions },
  whisper: { name: 'Whisper', role: 'GPU · um áudio por vez', icon: Mic },
  indexer: { name: 'Indexação', role: 'GPU · trechos, vetores e banco', icon: Database }
};

const ORDER: WorkerState['id'][] = ['captions', 'whisper', 'indexer'];

const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1).replace('.', ',')} s` : `${Math.round(ms / 60_000)} min`);

const RESULT_ICON = {
  ok: <Check size={11} className="text-ok" />,
  handoff: <ArrowRight size={11} className="text-warn" />,
  fail: <X size={11} className="text-accent" />
};

/** Um cartão por etapa paralela: o que faz agora e o que fez por último */
export const IngestWorkers: React.FC<{ workers: WorkerState[]; live: LiveTranscript | null }> = ({ workers, live }) => {
  // Relógio para o "há quanto tempo" do item em andamento
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const byId = new Map(workers.map((w) => [w.id, w]));

  return (
    <div className="mt-4 grid gap-2 border-t border-line pt-4 sm:grid-cols-3">
      {ORDER.map((id) => {
        const w = byId.get(id);
        if (!w) return null;
        const { name, role, icon: Icon } = META[id];
        const active = w.busy.length > 0;
        const whisperProgress =
          id === 'whisper' && live?.durationSec ? Math.min(100, (live.processedSec / live.durationSec) * 100) : null;
        return (
          <section
            key={id}
            className={cx('flex min-w-0 flex-col rounded-lg p-3 ring-1 transition-colors', active ? 'bg-white/[0.03] ring-line-strong' : 'ring-line')}
          >
            <header className="flex items-center gap-2">
              <Icon size={14} className={active ? 'text-fg' : 'text-fg-4'} />
              <span className="text-sm">{name}</span>
              <Dot tone={active ? 'ok' : 'idle'} pulse={active} />
              <span className="ml-auto font-mono text-[11px] text-fg-4 tabular-nums" title="Concluídos nesta sessão do servidor">
                {w.done.toLocaleString('pt-BR')}
              </span>
            </header>
            <p className="mt-0.5 text-[11px] text-fg-4">{role}</p>

            {/* Agora: altura fixa (2 itens + aviso), para o cartão não pular enquanto os itens entram e saem */}
            <div className="mt-3 h-[6.25rem] overflow-hidden">
              {active ? (
                <ul className="space-y-1.5">
                  {w.busy.slice(0, 2).map((b) => (
                    <li key={b.videoId} className="min-w-0">
                      <p className="truncate text-xs text-fg-2" title={b.title}>
                        {b.title}
                      </p>
                      <p className="flex items-center gap-1.5 text-[11px] text-fg-4 tabular-nums">
                        {b.detail} · {seconds(Math.max(0, now - b.since))}
                      </p>
                      {id === 'whisper' && whisperProgress !== null && live?.videoId === b.videoId && (
                        <div className="mt-1 h-0.5 overflow-hidden rounded-full bg-white/[0.06]">
                          <div className="h-full rounded-full bg-ok transition-[width]" style={{ width: `${whisperProgress}%` }} />
                        </div>
                      )}
                    </li>
                  ))}
                  {w.busy.length > 2 && <li className="text-[11px] text-fg-4">+{w.busy.length - 2} em andamento</li>}
                </ul>
              ) : (
                <p className="text-xs text-fg-4">Parado</p>
              )}
              {w.waiting > 0 && (
                <p className="mt-1.5 text-[11px] text-warn">
                  {w.waiting} {w.waiting === 1 ? 'áudio esperando' : 'áudios esperando'}
                </p>
              )}
            </div>

            {/* Histórico breve: espaço reservado para as 6 linhas desde o início */}
            <ol className="mt-3 h-[8.25rem] space-y-1 overflow-hidden border-t border-line pt-2">
              {w.history.length === 0 && <li className="text-[11px] text-fg-4">Nada ainda</li>}
                <AnimatePresence initial={false}>
                  {w.history.map((h) => (
                    <motion.li
                      key={`${h.videoId}-${h.at}`}
                      layout
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="flex min-w-0 items-center gap-1.5 text-[11px]"
                    >
                      <span className="shrink-0">
                        {/* Pulados de vez têm ícone próprio: cadeado (só membros) ou proibido (privado/removido) */}
                        {h.skipReason === 'members_only' ? (
                          <Lock size={11} className="text-warn" />
                        ) : h.skipReason ? (
                          <Ban size={11} className="text-fg-4" />
                        ) : (
                          RESULT_ICON[h.result]
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-fg-3" title={`${h.title} — ${h.detail}`}>
                        {h.title}
                      </span>
                      <span className="shrink-0 text-fg-4 tabular-nums">
                        {h.result === 'handoff'
                          ? '→ Whisper'
                          : h.skipReason === 'members_only'
                            ? 'só membros'
                            : h.skipReason
                              ? h.detail
                              : seconds(h.ms)}
                      </span>
                    </motion.li>
                  ))}
                </AnimatePresence>
            </ol>
          </section>
        );
      })}
    </div>
  );
};
