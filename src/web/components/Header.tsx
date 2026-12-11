import React from 'react';
import { ChartColumn, MessageSquareText, Orbit, ShieldCheck, type LucideIcon } from 'lucide-react';
import { ChannelInfo } from '../types.js';
import { Dot, Logo, cx } from './ui.js';
import { ChannelSwitcher } from './ChannelSwitcher.js';

export const APP_TABS = ['consultar', 'espaco', 'estatisticas', 'admin'] as const;
export type AppTab = (typeof APP_TABS)[number];

interface HeaderProps {
  currentTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  onHome: () => void;
  channelInfo: ChannelInfo | null;
  library: { chunks: number; channels: number } | null;
  channelHandle: string;
  onSelectChannel: (handle: string) => void;
    onAddChannel?: () => void;
  isIngestRunning: boolean;
  isAdmin: boolean;
}

// Ordem de uso: perguntar → explorar → analisar; a administração fica por último
const TABS: Array<{ id: AppTab; label: string; icon: LucideIcon }> = [
  { id: 'consultar', label: 'Consultar', icon: MessageSquareText },
  { id: 'espaco', label: 'Espaço vetorial', icon: Orbit },
  { id: 'estatisticas', label: 'Estatísticas', icon: ChartColumn },
  { id: 'admin', label: 'Admin', icon: ShieldCheck }
];

export const Header: React.FC<HeaderProps> = ({
  currentTab,
  onTabChange,
  onHome,
  channelInfo,
  library,
  channelHandle,
  onSelectChannel,
  onAddChannel,
  isIngestRunning,
  isAdmin
}) => {
  const device = channelInfo?.embedder.device === 'cuda' ? 'GPU' : 'CPU';

  // A barra de baixo fica fora do <header>: o blur dele prenderia o position: fixed
  return (
    <>
    <header className="sticky top-0 z-40 border-b border-line bg-canvas/80 backdrop-blur-md">
      {/* Três colunas: marca e canal | abas no centro | contador; as laterais têm a mesma largura */}
      <div className="mx-auto grid h-14 max-w-screen-2xl grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4 px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onHome}
            title="Nova pesquisa"
            className="-ml-1 flex cursor-pointer items-center gap-2.5 rounded-md px-1 py-0.5 transition-opacity hover:opacity-80"
          >
            <Logo />
            <span className="hidden text-sm font-semibold tracking-tight sm:inline">yousaid</span>
          </button>
          {/* No Admin o canal é escolhido dentro da seção Canais */}
          {currentTab !== 'admin' && (
            <>
              <span className="hidden text-fg-4 sm:inline">/</span>
              <ChannelSwitcher channelHandle={channelHandle} onSelect={onSelectChannel} onAddNew={onAddChannel} />
            </>
          )}
        </div>

        <nav className="hidden items-center gap-0.5 sm:flex">
          {TABS.filter((tab) => isAdmin || tab.id !== 'admin').map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => onTabChange(id)}
              title={label}
              className={cx(
                'relative flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm whitespace-nowrap transition-colors lg:px-3',
                currentTab === id ? 'bg-white/[0.07] text-fg' : 'text-fg-3 hover:text-fg'
              )}
            >
              <Icon size={15} strokeWidth={1.75} className="shrink-0" />
              {/* Em telas estreitas só o ícone; o nome aparece no title */}
              <span className="hidden lg:inline">{label}</span>
              {id === 'admin' && isIngestRunning && <Dot tone="ok" pulse />}
            </button>
          ))}
        </nav>

        <div
          className="group relative hidden items-center justify-self-end gap-2 text-xs text-fg-3 md:flex"
          title={
            library
              ? `${library.chunks.toLocaleString('pt-BR')} trechos em ${library.channels} ${library.channels === 1 ? 'canal' : 'canais'} · ${device}`
              : undefined
          }
        >
          <Dot tone={channelInfo ? 'ok' : 'idle'} />
          <span className="font-mono tabular-nums">{library ? library.chunks.toLocaleString('pt-BR') : '—'}</span>
        </div>
      </div>
    </header>
    {/* Celular: abas numa barra fixa embaixo, com ícone e nome */}
      <nav className="fixed inset-x-0 bottom-0 z-40 flex border-t border-line bg-canvas/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md sm:hidden">
        {TABS.filter((tab) => isAdmin || tab.id !== 'admin').map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onTabChange(id)}
            className={cx(
              'relative flex h-14 flex-1 cursor-pointer flex-col items-center justify-center gap-1 text-[10px] transition-colors',
              currentTab === id ? 'text-fg' : 'text-fg-4'
            )}
          >
            <Icon size={18} strokeWidth={1.75} />
            {label === 'Espaço vetorial' ? 'Espaço' : label}
            {id === 'admin' && isIngestRunning && (
              <span className="absolute top-2 left-1/2 ml-2.5">
                <Dot tone="ok" pulse />
              </span>
            )}
          </button>
        ))}
      </nav>
    </>
  );
};
