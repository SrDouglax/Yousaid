import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Search } from 'lucide-react';
import { Button, Modal, Segmented, Spinner, cx } from './ui.js';
import { getTurnstileToken } from '../turnstile.js';
import { QUEUE_CHANGED } from './QueueStatusBanner.js';

interface ChannelModalProps {
  /** Visitante só pede o canal: entra no fim da fila e só com legendas */
  admin: boolean;
  onClose: () => void;
  onSave: (newChannel: string) => void;
}

interface YouTubeChannel {
  channelId: string;
  title: string;
  handle: string | null;
  avatar: string | null;
  subscribers: string | null;
  description: string;
  indexed: boolean;
}

const SEARCH_DELAY_MS = 400;

interface ChannelDetails {
  channelId: string;
  title?: string;
  handle?: string | null;
  avatar: string | null;
  subscribers: string | null;
  videos?: string | null;
  description: string;
  indexed: boolean;
  /** Vídeos que faltam num canal que já tem dados */
  pending?: number | null;
}

const BATCH_OPTIONS = [
  { value: 0, label: 'Todos', hint: 'Indexar todos os vídeos do canal' },
  { value: 10, label: '10', hint: 'Só os 10 mais recentes' },
  { value: 50, label: '50', hint: 'Só os 50 mais recentes' },
  { value: 200, label: '200', hint: 'Só os 200 mais recentes' }
];

/** Detalhes do canal escolhido na busca; só o botão coloca na fila */
const ChannelDetailsView: React.FC<{
  admin: boolean;
  target: { id: string; preview?: YouTubeChannel };
  onBack: () => void;
  onIndexed: (handle: string) => void;
}> = ({ admin, target, onBack, onIndexed }) => {
  const [details, setDetails] = useState<ChannelDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(0);
  const [queueAhead, setQueueAhead] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  // Lives: a opção salva do canal (null enquanto carrega) e a escolhida aqui
  const [savedLives, setSavedLives] = useState<boolean | null>(null);
  const [includeLives, setIncludeLives] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/youtube/channel?id=${encodeURIComponent(target.id)}`, { signal: controller.signal })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
        setDetails(data);
      })
      .catch((err) => err.name !== 'AbortError' && setError(err.message));
    fetch('/api/ingest/queue', { signal: controller.signal })
      .then((res) => res.json())
      .then((q) => {
        setQueueAhead((q.jobs ?? []).filter((j: { status: string }) => j.status === 'queued' || j.status === 'running').length);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [target.id]);

  // Enquanto os detalhes chegam, mostra o que a busca já trouxe
  const preview = target.preview;
  const title = details?.title || preview?.title || target.id;
  const handle = details?.handle || preview?.handle || (target.id.startsWith('@') ? target.id : null);
  const avatar = details?.avatar || preview?.avatar;
  const indexed = details?.indexed ?? preview?.indexed ?? false;
  // Visitante pode pedir o resto de um canal cuja indexação parou no meio
  const partial = !admin && indexed && (details?.pending ?? 0) > 0;

  useEffect(() => {
    if (!handle || !admin) return;
    const controller = new AbortController();
    fetch(`/api/ingest/channel-settings?channel=${encodeURIComponent(handle)}`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : {}))
      .then((settings: { includeLives?: boolean }) => {
        setSavedLives(Boolean(settings.includeLives));
        setIncludeLives(Boolean(settings.includeLives));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [handle, admin]);
  const livesChanged = savedLives !== null && includeLives !== savedLives;

  const index = async () => {
    if (!handle) return;
    setSending(true);
    try {
      const turnstile = admin ? null : await getTurnstileToken();
      const res = await fetch(admin ? '/api/ingest/start' : '/api/channels/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(admin ? { channel: handle, limit, includeLives } : { channel: handle, turnstile })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
      window.dispatchEvent(new Event(QUEUE_CHANGED));
      onIndexed(data.channel || handle);
    } catch (err) {
      setError((err as Error).message);
      setSending(false);
    }
  };

  return (
    <div className="p-5">
      <button
        type="button"
        onClick={onBack}
        className="-ml-1 flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-xs text-fg-3 transition-colors hover:text-fg"
      >
        <ArrowLeft size={13} /> Voltar à busca
      </button>

      <div className="mt-4 flex items-center gap-4">
        <span className="size-16 shrink-0 overflow-hidden rounded-full bg-raised ring-1 ring-line">
          {avatar && <img src={avatar} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />}
        </span>
        <div className="min-w-0">
          <h3 className="truncate text-base font-medium">{title}</h3>
          <p className="mt-0.5 truncate text-xs text-fg-3">{handle}</p>
          <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-fg-2 tabular-nums">
            {(details?.subscribers || preview?.subscribers) && <span>{details?.subscribers || preview?.subscribers}</span>}
            {details ? details.videos && <span>{details.videos}</span> : !error && <Spinner className="size-3" />}
          </p>
        </div>
      </div>

      {details?.description && (
        <p className="mt-4 line-clamp-4 text-xs leading-relaxed whitespace-pre-line text-fg-3">{details.description}</p>
      )}
      {error && <p className="mt-4 text-xs text-accent">{error}</p>}

      {!indexed && !admin && (
        <div className="mt-5 rounded-lg bg-white/[0.03] px-3.5 py-3 text-xs leading-relaxed text-fg-3">
          <p className="text-fg-2">O canal não fica pronto na hora: ele entra no fim da fila.</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 marker:text-fg-4">
            <li>
              {queueAhead
                ? `Há ${queueAhead} ${queueAhead === 1 ? 'canal' : 'canais'} na fila agora; pedidos de visitantes andam depois dos do administrador.`
                : 'A fila está vazia, então começa logo.'}
            </li>
            <li>Entram só os vídeos com legenda do YouTube.</li>
            <li>Os vídeos vão aparecendo na busca conforme ficam prontos, do mais novo para o mais antigo.</li>
            <li>Cada pessoa pode pedir até 2 canais por dia.</li>
          </ul>
        </div>
      )}

      {!indexed && admin && (
        <div className="mt-5 rounded-lg bg-white/[0.03] px-3.5 py-3 text-xs leading-relaxed text-fg-3">
          <p className="text-fg-2">
            {queueAhead ? `Entra na fila atrás de ${queueAhead} ${queueAhead === 1 ? 'canal' : 'canais'}.` : 'Começa agora mesmo.'}
          </p>
          <p className="mt-1">
            Os vídeos ficam pesquisáveis conforme são processados, dos mais novos aos mais antigos, e os lançamentos entram
            sozinhos todo dia.
          </p>
        </div>
      )}

      {admin && (
        <button
          type="button"
          role="switch"
          aria-checked={includeLives}
          onClick={() => setIncludeLives(!includeLives)}
          className="mt-5 flex w-full cursor-pointer items-start gap-3 rounded-lg px-3.5 py-3 text-left ring-1 ring-line transition-colors hover:bg-white/[0.03]"
        >
          <span
            className={cx(
              'relative mt-0.5 h-4 w-7 shrink-0 rounded-full transition-colors',
              includeLives ? 'bg-accent' : 'bg-white/[0.12]'
            )}
          >
            <span
              className={cx(
                'absolute top-0.5 size-3 rounded-full bg-white transition-transform',
                includeLives ? 'translate-x-3.5' : 'translate-x-0.5'
              )}
            />
          </span>
          <span className="min-w-0">
            <span className="block text-xs text-fg-2">Incluir as lives do canal</span>
            <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-4">
              Transmissões encerradas com legenda do YouTube.
            </span>
          </span>
        </button>
      )}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        {partial ? (
          <p className="text-xs text-fg-3">{details!.pending!.toLocaleString('pt-BR')} vídeos ainda não foram indexados.</p>
        ) : indexed ? (
          <p className="text-xs text-fg-3">Este canal já está no acervo.</p>
        ) : !admin ? (
          <span />
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-xs text-fg-4">Vídeos</span>
            <Segmented value={limit} onChange={setLimit} options={BATCH_OPTIONS} />
          </div>
        )}
        {partial && (
          <Button onClick={() => handle && onIndexed(handle)} disabled={!handle || sending} className="ml-auto">
            Abrir canal
          </Button>
        )}
        <Button
          variant="primary"
          onClick={indexed && !livesChanged && !partial ? () => handle && onIndexed(handle) : index}
          disabled={!handle || sending}
        >
          {sending && <Spinner className="size-3" />}
          {!admin
            ? partial
              ? 'Indexar o resto'
              : indexed
                ? 'Abrir canal'
                : 'Pedir indexação'
            : indexed
              ? livesChanged
                ? includeLives
                  ? 'Adicionar as lives'
                  : 'Parar de adicionar lives'
                : 'Abrir no acervo'
              : queueAhead
                ? `Adicionar à fila (${queueAhead + 1}º)`
                : 'Indexar agora'}
        </Button>
      </div>
    </div>
  );
};

/** "@fulano", "youtube.com/@fulano" ou "fulano" sem espaços: dá para usar direto como handle */
function directHandle(text: string): string | null {
  const fromUrl = text.match(/youtube\.com\/(@[\w.-]+)/i)?.[1];
  if (fromUrl) return fromUrl;
  const clean = text.trim();
  return /^@?[\w.-]{3,}$/.test(clean) ? `@${clean.replace(/^@/, '')}` : null;
}

export const ChannelModal: React.FC<ChannelModalProps> = ({ admin, onClose, onSave }) => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<YouTubeChannel[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLUListElement | null>(null);
  const [selected, setSelected] = useState<{ id: string; preview?: YouTubeChannel } | null>(null);

  const trimmed = query.trim();
  const handle = directHandle(trimmed);
  // Opções: resultados da busca e, se o texto já parece um @, usá-lo direto (quando não estiver entre os resultados)
  const showDirect = handle && !results?.some((r) => r.handle?.toLowerCase() === handle.toLowerCase());
  const options: Array<{ kind: 'direct'; handle: string } | { kind: 'result'; channel: YouTubeChannel }> = [
    ...(results ?? []).map((channel) => ({ kind: 'result' as const, channel })),
    ...(showDirect ? [{ kind: 'direct' as const, handle: handle! }] : [])
  ];

  useEffect(() => {
    if (trimmed.length < 2) {
      setResults(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      fetch(`/api/youtube/channels?q=${encodeURIComponent(trimmed)}`, { signal: controller.signal })
        .then(async (res) => {
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
          setResults(data.channels);
          setError(null);
          setHighlight(0);
        })
        .catch((err) => {
          if (err.name !== 'AbortError') setError(err.message);
        })
        .finally(() => !controller.signal.aborted && setLoading(false));
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed]);

  // Escolher abre os detalhes; indexar é um segundo passo, no botão
  const choose = (index: number) => {
    const option = options[index];
    if (!option) return;
    if (option.kind === 'direct') setSelected({ id: option.handle });
    else setSelected({ id: option.channel.channelId, preview: option.channel });
  };

  if (selected) {
    return (
      <Modal onClose={onClose} className="max-w-lg">
        <ChannelDetailsView admin={admin} target={selected} onBack={() => setSelected(null)} onIndexed={onSave} />
      </Modal>
    );
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      choose(highlight);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const next = Math.max(0, Math.min(options.length - 1, highlight + (e.key === 'ArrowDown' ? 1 : -1)));
    setHighlight(next);
    listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <Modal onClose={onClose} className="max-w-lg">
      <div className="p-5 pb-3">
        <h3 className="text-sm font-medium">{admin ? 'Indexar novo canal' : 'Pedir um canal'}</h3>
        <p className="mt-1 text-xs text-fg-3">
          Busque pelo nome, cole o link ou digite o @. Escolha um canal para ver os detalhes antes de {admin ? 'indexar' : 'pedir'}.
        </p>

        <label className="mt-4 flex h-11 items-center gap-2.5 rounded-lg bg-canvas px-3.5 ring-1 ring-line-strong focus-within:ring-fg/30">
          <Search size={15} className="shrink-0 text-fg-4" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Ex.: Coisa de Nerd, @imharuyuki ou youtube.com/@canal"
            aria-label="Buscar canal no YouTube"
            className="h-full flex-1 bg-transparent text-sm outline-none placeholder:text-fg-4"
          />
          {loading && <Spinner className="size-3.5" />}
        </label>
      </div>

      <ul ref={listRef} role="listbox" className="max-h-[min(24rem,55vh)] overflow-y-auto px-2 pb-2">
        {options.map((option, i) => {
          const active = i === highlight;
          const rowClass = cx(
            'flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors disabled:cursor-default',
            active ? 'bg-white/[0.06]' : 'hover:bg-white/[0.03]'
          );
          if (option.kind === 'direct') {
            return (
              <li key="direct">
                <button type="button" data-index={i} onClick={() => choose(i)} onMouseMove={() => setHighlight(i)} className={rowClass}>
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-full border border-dashed border-line-strong text-fg-3">
                    @
                  </span>
                  <span className="min-w-0 flex-1 text-sm text-fg-2">
                    Usar <span className="text-fg">{option.handle}</span>
                  </span>
                  <ArrowRight size={14} className="text-fg-4" />
                </button>
              </li>
            );
          }
          const c = option.channel;
          return (
            <li key={c.channelId}>
              <button
                type="button"
                data-index={i}
                disabled={!c.handle}
                onClick={() => choose(i)}
                onMouseMove={() => setHighlight(i)}
                className={rowClass}
              >
                <span className="size-10 shrink-0 overflow-hidden rounded-full bg-raised ring-1 ring-line">
                  {c.avatar && <img src={c.avatar} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm text-fg">{c.title}</span>
                    {c.indexed && (
                      <span className="shrink-0 rounded bg-ok/15 px-1.5 text-[10px] leading-4 text-ok">no acervo</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-fg-4">
                    {[c.handle, c.subscribers].filter(Boolean).join(' · ')}
                  </span>
                  {c.description && <span className="mt-0.5 line-clamp-1 text-xs text-fg-4">{c.description}</span>}
                </span>
              </button>
            </li>
          );
        })}

        {error && <li className="px-3 py-6 text-center text-xs text-fg-4">{error}</li>}
        {!error && results?.length === 0 && !showDirect && (
          <li className="px-3 py-6 text-center text-xs text-fg-4">Nenhum canal encontrado para “{trimmed}”.</li>
        )}
        {!results && !loading && trimmed.length < 2 && (
          <li className="px-3 py-6 text-center text-xs text-fg-4">Digite o nome do canal para buscar no YouTube.</li>
        )}
      </ul>
    </Modal>
  );
};
