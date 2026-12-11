import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Lightbulb } from 'lucide-react';
import { Spinner, cx } from './ui.js';

/** Uma linha do que a IA está fazendo enquanto a resposta não começa */
export interface ActivityItem {
  key: string;
  text: string;
  detail?: string;
  chips?: string[];
  status: 'running' | 'done';
  /** Raciocínio do modo agente: mostrado em itálico, sem ícone de etapa */
  thought?: boolean;
  /** Modo agente: ferramenta chamada e vídeo aberto (para ícone e contagem) */
  tool?: string;
  videoId?: string;
}

// Listas longas de termos (o modo profundo passa muitas variações) ficam nos primeiros e um "+N"
const quoted = (terms: unknown, max = 5) => {
  const list = Array.isArray(terms) ? terms : [];
  const shown = list.slice(0, max).map((t) => `“${String(t)}”`).join(', ');
  return list.length > max ? `${shown} +${list.length - max}` : shown;
};

const WHERE: Record<string, string> = { titulo: 'no título', descricao: 'na descrição', fala: 'na fala' };
const ORDER: Record<string, string> = {
  recentes: 'dos mais recentes',
  antigos: 'do mais antigo para o mais novo',
  views: 'dos mais vistos',
  duracao: 'dos mais longos',
  mencoes: 'dos que mais citam'
};
const day = (iso: unknown) => (typeof iso === 'string' ? iso.split('-').reverse().join('/') : '');

/** Chamada de ferramenta do catálogo em português de gente */
function describeTool(name: string, args: Record<string, any>): { text: string; detail?: string } {
  const period =
    args.desde && args.ate
      ? `de ${day(args.desde)} a ${day(args.ate)}`
      : args.desde
        ? `a partir de ${day(args.desde)}`
        : args.ate
          ? `até ${day(args.ate)}`
          : '';
  const extras = (list: Array<string | false | undefined>) => list.filter(Boolean).join(' · ') || undefined;
  if (name === 'buscar_videos') {
    const where: string[] = Array.isArray(args.onde) && args.onde.length ? args.onde : ['titulo', 'descricao', 'fala'];
    const whereText =
      where.length === 3 ? 'no título, na descrição e na fala' : where.map((w) => WHERE[w] ?? w).join(' e ');
    return {
      text: `Procurando ${quoted(args.termos)} ${whereText} de todos os vídeos`,
      detail: extras([args.palavra_inteira && 'só a palavra exata', period, args.ordenar && ORDER[args.ordenar]])
    };
  }
  if (name === 'listar_videos') {
    return { text: `Listando os vídeos do canal ${ORDER[args.ordenar] ?? 'dos mais recentes'}`, detail: extras([period]) };
  }
  if (name === 'contar_por_periodo') {
    const unit = args.agrupar === 'mes' ? 'mês' : 'ano';
    return {
      text: Array.isArray(args.termos) && args.termos.length
        ? `Contando, por ${unit}, os vídeos que citam ${quoted(args.termos)}`
        : `Contando os vídeos publicados por ${unit}`
    };
  }
  if (name === 'buscar_trechos') {
    const inVideos = Array.isArray(args.video_ids) && args.video_ids.length;
    return {
      text: `Buscando ${quoted([args.consulta])} ${inVideos ? `em ${args.video_ids.length} ${args.video_ids.length === 1 ? 'vídeo' : 'vídeos'}` : 'nas falas do canal'}`,
      detail: Array.isArray(args.variacoes) && args.variacoes.length ? `também como ${quoted(args.variacoes.slice(0, 3))}` : undefined
    };
  }
  if (name === 'ler_transcricao') {
    const from = Number(args.de_segundos) || 0;
    const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    return {
      text: 'Lendo a transcrição de um vídeo',
      detail: from || args.ate_segundos ? `de ${clock(from)}${args.ate_segundos ? ` até ${clock(Number(args.ate_segundos))}` : ' em diante'}` : 'do começo'
    };
  }
  if (name === 'detalhes_video') return { text: 'Abrindo os detalhes de um vídeo' };
  return { text: `Consultando ${name}` };
}

const finishAll = (items: ActivityItem[]) => items.map((it) => (it.status === 'running' ? { ...it, status: 'done' as const } : it));

function upsert(items: ActivityItem[], item: ActivityItem): ActivityItem[] {
  const i = items.findIndex((it) => it.key === item.key);
  if (i < 0) return [...finishAll(items), item];
  const next = [...items];
  next[i] = { ...next[i], ...item };
  return next;
}

/** Modo agente: ferramentas rodam em paralelo, então um item novo não encerra os outros (só o "Investigando") */
function append(items: ActivityItem[], item: ActivityItem): ActivityItem[] {
  return [...items.map((it) => (it.key === 'agent' ? { ...it, status: 'done' as const } : it)), item];
}

/** Atualiza a lista a cada evento do streaming da resposta */
export function activityReducer(items: ActivityItem[], event: any): ActivityItem[] {
  const data = event.data ?? {};
  if (event.type === 'queue') {
    return upsert(items, { key: 'queue', text: `Muita gente perguntando agora: você é o ${event.position}º da fila`, status: 'running' });
  }
  if (event.type === 'token') {
    return items.some((it) => it.key === 'write') ? items : upsert(items, { key: 'write', text: 'Escrevendo a resposta', status: 'running' });
  }
  if (event.type === 'reset') return items.filter((it) => it.key !== 'write');
  if (event.type === 'done' || event.type === 'error') return finishAll(items);
  if (event.type !== 'step') return items;

  const running = event.status === 'running';
  switch (event.stepName) {
    case 'agent': {
      if (!running) return finishAll(items);
      if (data.thought) {
        const n = items.filter((it) => it.thought).length;
        return append(items, { key: `thought-${n}`, text: String(data.thought), status: 'done', thought: true });
      }
      if (data.tool) {
        const args = data.tool.args ?? {};
        return append(items, {
          key: `agent-tool-${data.tool.index}`,
          ...describeTool(data.tool.name, args),
          tool: data.tool.name,
          videoId: typeof args.video_id === 'string' ? args.video_id : undefined,
          status: 'running'
        });
      }
      if (data.toolDone) {
        const key = `agent-tool-${data.toolDone.index}`;
        const current = items.find((it) => it.key === key);
        if (!current) return items;
        // Várias ferramentas rodam juntas: marca só esta como concluída
        return items.map((it) =>
          it.key === key
            ? { ...it, status: 'done', detail: [it.detail, data.toolDone.summary].filter(Boolean).join(' → ') || undefined }
            : it
        );
      }
      return upsert(items, { key: 'agent', text: data.message ?? 'Investigando', status: 'running' });
    }
    case 'rewrite':
      return running
        ? upsert(items, { key: 'rewrite', text: 'Entendendo a pergunta', status: 'running' })
        : upsert(items, {
            key: 'rewrite',
            text: 'Entendi a pergunta',
            detail: Array.isArray(data.queries) && data.queries.length ? `vou procurar por frases como ${quoted(data.queries.slice(0, 2))}` : undefined,
            chips: Array.isArray(data.keywords) ? data.keywords.slice(0, 6) : undefined,
            status: 'done'
          });
    case 'embed':
      return running
        ? upsert(items, { key: 'embed', text: 'Transformando a pergunta em vetores na GPU', status: 'running' })
        : upsert(items, {
            key: 'embed',
            text: 'Pergunta transformada em vetores',
            detail: data.queries ? `${data.queries} versões da pergunta · ${data.latencyMs} ms` : undefined,
            status: 'done'
          });
    case 'search':
      return running
        ? upsert(items, { key: 'search', text: 'Procurando nos trechos de fala do canal', status: 'running' })
        : upsert(items, {
            key: 'search',
            text: `Encontrei ${data.count ?? 0} trechos relevantes`,
            detail: [
              data.candidates && `entre ${data.candidates} candidatos`,
              data.videoMatches && `${data.videoMatches} vídeos pelo título ou descrição`,
              data.reranked && 'reordenados por relevância'
            ]
              .filter(Boolean)
              .join(' · '),
            status: 'done'
          });
    case 'synthesis': {
      if (!running) return finishAll(items);
      if (data.tool) {
        const n = items.filter((it) => it.key.startsWith('tool-')).length;
        return upsert(items, { key: `tool-${n}`, ...describeTool(data.tool.name, data.tool.args ?? {}), status: 'running' });
      }
      return upsert(items, {
        key: 'read',
        text: data.sources ? `Lendo os ${data.sources} trechos para montar a resposta` : 'Lendo os trechos para montar a resposta',
        status: 'running'
      });
    }
  }
  return items;
}

export const AnswerActivity: React.FC<{ items: ActivityItem[] }> = ({ items }) => {
  const shown: ActivityItem[] = items.length ? items : [{ key: 'send', text: 'Enviando a pergunta', status: 'running' }];
  return (
    <ol className="space-y-2.5" aria-live="polite" aria-label="O que a IA está fazendo">
      <AnimatePresence initial={false}>
        {shown.map((it) => (
          <motion.li
            key={it.key}
            layout
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2 }}
            className="flex gap-3"
          >
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              {it.thought ? (
                <Lightbulb size={12} className="text-fg-4" />
              ) : it.status === 'running' ? (
                <Spinner className="size-3 text-fg-2" />
              ) : (
                <Check size={13} className="text-fg-4" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className={cx('text-sm', it.thought ? 'text-fg-3 italic' : it.status === 'running' ? 'text-fg' : 'text-fg-3')}>{it.text}</p>
              {it.detail && <p className="mt-0.5 text-xs text-fg-4">{it.detail}</p>}
              {it.chips && it.chips.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {it.chips.map((c) => (
                    <span key={c} className="rounded bg-white/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-fg-3">
                      {c}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </motion.li>
        ))}
      </AnimatePresence>
    </ol>
  );
};
