import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Plus, Search } from 'lucide-react';
import { Logo, Spinner } from './ui.js';

interface ChannelEntry {
  handle: string;
  title: string;
  videos: number;
  chunks: number;
  avatar: string | null;
  subscribers: string | null;
}

const PAGE_SIZE = 24;
const SEARCH_DELAY_MS = 150;

/**
 * Tela inicial sem canal escolhido: busca e cartões dos canais do acervo.
 * Carrega mais cartões conforme a página rola.
 */
export const ChannelPicker: React.FC<{ onSelect: (handle: string) => void; onAddNew?: () => void }> = ({ onSelect, onAddNew }) => {
  const [query, setQuery] = useState('');
  const [channels, setChannels] = useState<ChannelEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const loadingMore = useRef(false);

  const fetchPage = (q: string, offset: number, signal?: AbortSignal) =>
    fetch(`/api/channels?${new URLSearchParams({ q, offset: String(offset), limit: String(PAGE_SIZE), indexed: '1' })}`, {
      signal
    }).then((res) => res.json() as Promise<{ channels: ChannelEntry[]; total: number; nextOffset: number | null }>);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        setLoading(true);
        fetchPage(query.trim(), 0, controller.signal)
          .then((page) => {
            setChannels(page.channels);
            setTotal(page.total);
            setNextOffset(page.nextOffset);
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
  }, [query]);

  const loadMore = useCallback(() => {
    if (nextOffset === null || loadingMore.current) return;
    loadingMore.current = true;
    fetchPage(query.trim(), nextOffset)
      .then((page) => {
        setChannels((prev) => [...(prev ?? []), ...page.channels]);
        setNextOffset(page.nextOffset);
      })
      .catch(() => {})
      .finally(() => (loadingMore.current = false));
  }, [nextOffset, query]);

  const sentinelRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadMore(), { rootMargin: '400px' });
      observer.observe(node);
      return () => observer.disconnect();
    },
    [loadMore]
  );

  return (
    <div className="mx-auto w-full max-w-4xl px-4 pt-[10vh] pb-16 sm:px-6">
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease: 'easeOut' }}>
        <Logo size={44} className="mx-auto mb-5" />
        <h1 className="text-center text-2xl font-medium tracking-tight text-balance">Sobre qual canal você quer saber?</h1>
        <p className="mt-2 text-center text-sm text-fg-3">
          Escolha um canal e pergunte qualquer coisa sobre os vídeos dele, com o momento exato em que foi dito.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (channels?.[0]) onSelect(channels[0].handle);
          }}
          className="mx-auto mt-8 flex h-12 max-w-xl items-center gap-3 rounded-2xl bg-surface px-4 ring-1 ring-line-strong focus-within:ring-fg/30"
        >
          <Search size={16} className="shrink-0 text-fg-4" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar canal pelo nome ou @…"
            aria-label="Buscar canal"
            className="h-full flex-1 bg-transparent text-[15px] outline-none placeholder:text-fg-4"
          />
          {loading && <Spinner className="size-4" />}
        </form>
      </motion.div>

      <div className="mt-10">
        {channels === null ? (
          <div className="flex justify-center py-10">
            <Spinner className="size-5" />
          </div>
        ) : channels.length === 0 ? (
          <p className="py-10 text-center text-sm text-fg-4">
            {query.trim() ? `Nenhum canal encontrado para “${query.trim()}”.` : 'Nenhum canal indexado ainda.'}
          </p>
        ) : (
          <>
            <p className="mb-3 text-xs text-fg-4 tabular-nums">
              {total.toLocaleString('pt-BR')} {total === 1 ? 'canal' : 'canais'}
            </p>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {channels.map((c) => (
                <li key={c.handle}>
                  <button
                    type="button"
                    onClick={() => onSelect(c.handle)}
                    className="flex w-full cursor-pointer items-center gap-3 rounded-xl p-3 text-left ring-1 ring-line transition-colors hover:bg-white/[0.03] hover:ring-line-strong"
                  >
                    <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-raised text-sm font-medium text-fg-2 ring-1 ring-line">
                      {c.avatar ? (
                        <img src={c.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" />
                      ) : (
                        c.title.replace(/^@/, '').charAt(0).toUpperCase()
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-fg">{c.title}</span>
                      <span className="block truncate text-xs text-fg-4">{[c.handle, c.subscribers].filter(Boolean).join(' · ')}</span>
                      <span className="mt-0.5 block text-xs text-fg-3 tabular-nums">{c.videos.toLocaleString('pt-BR')} vídeos</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {nextOffset !== null && (
              <div ref={sentinelRef} className="flex justify-center py-6">
                <Spinner className="size-4" />
              </div>
            )}
          </>
        )}

        {onAddNew && (
          <div className="mt-8 flex justify-center">
            <button
              type="button"
              onClick={onAddNew}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm text-fg-3 transition-colors hover:bg-white/[0.04] hover:text-fg"
            >
              <Plus size={14} /> Adicionar canal
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
