import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronsUpDown, LayoutGrid, Plus, Search, X } from 'lucide-react';
import { Spinner, cx } from './ui.js';

interface ChannelEntry {
  handle: string;
  title: string;
  videos: number;
  chunks: number;
  avatar: string | null;
  subscribers: string | null;
}

interface ChannelPage {
  channels: ChannelEntry[];
  total: number;
  nextOffset: number | null;
}

interface ChannelSwitcherProps {
  channelHandle: string;
  onSelect: (handle: string) => void;
  /** Sem ele (visitante que não é admin), o menu não oferece indexar canal */
  onAddNew?: () => void;
}

const PAGE_SIZE = 30;
const SEARCH_DELAY_MS = 150;

const fetchPage = async (q: string, offset: number, signal?: AbortSignal): Promise<ChannelPage> => {
  const params = new URLSearchParams({ q, offset: String(offset), limit: String(PAGE_SIZE) });
  const res = await fetch(`/api/channels?${params}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

/** Foto do canal; sem foto (ou se não carregar), a inicial do nome */
const ChannelAvatar: React.FC<{ channel: Pick<ChannelEntry, 'title' | 'avatar'>; size: number }> = ({ channel, size }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [channel.avatar]);
  const initial = channel.title.replace(/^@/, '').charAt(0).toUpperCase();
  return (
    <span
      className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-raised font-medium text-fg-2 ring-1 ring-line"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
    >
      {channel.avatar && !failed ? (
        <img
          src={channel.avatar}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      ) : (
        initial
      )}
    </span>
  );
};

export const ChannelSwitcher: React.FC<ChannelSwitcherProps> = ({ channelHandle, onSelect, onAddNew }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [channels, setChannels] = useState<ChannelEntry[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [current, setCurrent] = useState<ChannelEntry | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Celular: o painel vai direto no <body> (dentro do cabeçalho, o blur dele prenderia o position: fixed)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 639px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 639px)');
    const onChange = () => setIsMobile(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const loadingMore = useRef(false);

  // Foto e nome do canal atual para o botão do cabeçalho. Canal recém-adicionado ainda não tem
  // nome nem foto (a lista de vídeos e o perfil são buscados no YouTube): tenta de novo até aparecerem
  useEffect(() => {
    if (!channelHandle) return; // nenhum canal escolhido ainda
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const load = () =>
      fetchPage(channelHandle, 0, controller.signal)
        .then((page) => {
          const found = page.channels.find((c) => c.handle === channelHandle) ?? null;
          setCurrent(found);
          if ((!found || !found.avatar) && ++attempts < 30) timer = setTimeout(load, 5000);
        })
        .catch(() => {});
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [channelHandle]);

  // Primeira página da busca (recarrega a cada abertura: um canal pode ter sido indexado desde então)
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        setLoading(true);
        fetchPage(query.trim(), 0, controller.signal)
          .then((page) => {
            setChannels(page.channels);
            setTotal(page.total);
            setNextOffset(page.nextOffset);
            setHighlight(0);
            listRef.current?.scrollTo({ top: 0 });
          })
          .catch(() => {})
          .finally(() => !controller.signal.aborted && setLoading(false));
      },
      query ? SEARCH_DELAY_MS : 0
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const loadMore = useCallback(() => {
    if (nextOffset === null || loadingMore.current) return;
    loadingMore.current = true;
    fetchPage(query.trim(), nextOffset)
      .then((page) => {
        setChannels((prev) => [...prev, ...page.channels]);
        setNextOffset(page.nextOffset);
      })
      .catch(() => {})
      .finally(() => (loadingMore.current = false));
  }, [nextOffset, query]);

  // Próxima página quando o fim da lista se aproxima
  const sentinelRef = useCallback(
    (node: HTMLLIElement | null) => {
      if (!node) return;
      const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadMore(), {
        root: listRef.current,
        rootMargin: '200px'
      });
      observer.observe(node);
      return () => observer.disconnect();
    },
    [loadMore]
  );

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) close();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  function close() {
    setOpen(false);
    setQuery('');
  }

  const pick = (c: ChannelEntry) => {
    close();
    if (c.handle !== channelHandle) onSelect(c.handle);
  };

  // Teclado: setas movem, Enter escolhe, Esc fecha
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') return close();
    if (e.key === 'Enter' && channels[highlight]) return pick(channels[highlight]);
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const next = Math.max(0, Math.min(channels.length - 1, highlight + (e.key === 'ArrowDown' ? 1 : -1)));
    setHighlight(next);
    listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
    if (next >= channels.length - 5) loadMore();
  };

  const panelEl = open ? (
        // Celular: tela cheia, com a busca embaixo (perto do polegar). Computador: menu suspenso com a busca no topo
        <div
          ref={panelRef}
          onKeyDown={onKeyDown}
          className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-canvas animate-fade-in sm:absolute sm:inset-auto sm:top-full sm:left-0 sm:mt-1.5 sm:w-[26rem] sm:max-w-[calc(100vw-2rem)] sm:rounded-xl sm:bg-surface sm:shadow-2xl sm:ring-1 sm:ring-line-strong"
        >
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-line px-4 sm:hidden">
            <span className="text-base font-medium">
              Canais
              {total !== null && total > 0 && (
                <span className="ml-2 text-sm font-normal text-fg-4 tabular-nums">{total.toLocaleString('pt-BR')}</span>
              )}
            </span>
            <button
              type="button"
              onClick={close}
              aria-label="Fechar"
              className="-mr-2 flex size-10 cursor-pointer items-center justify-center rounded-lg text-fg-3 hover:text-fg"
            >
              <X size={20} />
            </button>
          </div>

          <label className="order-last flex shrink-0 items-center gap-2.5 border-t border-line px-4 pb-[env(safe-area-inset-bottom)] sm:order-none sm:border-t-0 sm:border-b sm:px-3.5 sm:pb-0">
            <Search size={15} className="shrink-0 text-fg-4" />
            <input
              // No celular não abre o teclado sozinho: a lista fica visível primeiro
              autoFocus={typeof window !== 'undefined' && window.matchMedia('(min-width: 640px)').matches}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar canal pelo nome ou @…"
              aria-label="Buscar canal"
              className="h-14 flex-1 bg-transparent text-base outline-none placeholder:text-fg-4 sm:h-11 sm:text-sm"
            />
            {loading && <Spinner className="size-3.5" />}
          </label>

          <ul ref={listRef} role="listbox" className="min-h-0 flex-1 overflow-y-auto p-2 sm:max-h-[min(26rem,60vh)] sm:flex-none sm:p-1.5">
            {channels.map((c, i) => {
              const active = c.handle === channelHandle;
              return (
                <li key={c.handle}>
                  <button
                    type="button"
                    role="option"
                    data-index={i}
                    aria-selected={active}
                    onClick={() => pick(c)}
                    onMouseMove={() => highlight !== i && setHighlight(i)}
                    className={cx(
                      'flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
                      i === highlight ? 'bg-white/[0.06]' : active && 'bg-white/[0.03]'
                    )}
                  >
                    <ChannelAvatar channel={c} size={36} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm text-fg">{c.title}</span>
                        {active && <Check size={13} className="shrink-0 text-accent" />}
                      </span>
                      <span className="block truncate text-xs text-fg-4">
                        {c.handle}
                        {c.subscribers && ` · ${c.subscribers}`}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-xs text-fg-4 tabular-nums">
                      {c.chunks > 0 ? (
                        <>
                          <span className="block text-fg-3">{c.videos.toLocaleString('pt-BR')} vídeos</span>
                          <span className="block">{c.chunks.toLocaleString('pt-BR')} trechos</span>
                        </>
                      ) : (
                        'não indexado'
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
            {nextOffset !== null && (
              <li ref={sentinelRef} className="flex justify-center py-3">
                <Spinner className="size-3.5" />
              </li>
            )}
            {total === 0 && !loading && (
              <li className="px-3 py-6 text-center text-xs text-fg-4">
                Nenhum canal encontrado{query.trim() && <> para “{query.trim()}”</>}.
              </li>
            )}
            {total === null && (
              <li className="flex justify-center py-6">
                <Spinner className="size-4" />
              </li>
            )}
          </ul>

          <div className="flex min-h-11 shrink-0 items-center gap-2 border-t border-line p-2 sm:p-1.5">
            {channelHandle && (
              <button
                type="button"
                onClick={() => {
                  close();
                  onSelect('');
                }}
                className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg px-2.5 text-sm whitespace-nowrap text-fg-2 ring-1 ring-line transition-colors hover:bg-white/[0.04] hover:text-fg sm:h-auto sm:flex-none sm:justify-start sm:gap-2.5 sm:py-1.5 sm:ring-0"
              >
                <span className="flex size-6 items-center justify-center">
                  <LayoutGrid size={14} />
                </span>
                Ver todos
              </button>
            )}
            {onAddNew && (
              <button
                type="button"
                onClick={() => {
                  close();
                  onAddNew();
                }}
                className="flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg px-2.5 text-sm whitespace-nowrap text-fg-2 ring-1 ring-line transition-colors hover:bg-white/[0.04] hover:text-fg sm:h-auto sm:flex-none sm:justify-start sm:gap-2.5 sm:py-1.5 sm:ring-0"
              >
                <span className="flex size-6 items-center justify-center rounded-full border border-dashed border-line-strong">
                  <Plus size={13} />
                </span>
                Adicionar canal
              </button>
            )}
            {total !== null && total > 0 && (
              <span className="ml-auto px-2.5 text-xs whitespace-nowrap text-fg-4 tabular-nums max-sm:hidden">
                {total.toLocaleString('pt-BR')} {total === 1 ? 'canal' : 'canais'}
              </span>
            )}
          </div>
        </div>
  ) : null;

  // Só mostra o que foi carregado para o canal atual (ao trocar, o anterior não fica no botão)
  const shown = current?.handle === channelHandle ? current : null;

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="group flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm text-fg-2 transition-colors hover:bg-white/[0.06] hover:text-fg"
      >
        {channelHandle && <ChannelAvatar channel={shown ?? { title: channelHandle, avatar: null }} size={20} />}
        <span className="truncate">{shown?.title ?? (channelHandle || 'Escolher canal')}</span>
        <ChevronsUpDown size={13} className="shrink-0 text-fg-4 group-hover:text-fg-2" />
      </button>

      {open && (isMobile ? createPortal(panelEl, document.body) : panelEl)}
    </div>
  );
};
