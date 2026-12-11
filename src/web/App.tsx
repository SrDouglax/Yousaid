import React, { useState, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Header, APP_TABS } from './components/Header.js';
import { StatsView } from './components/StatsView.js';
import { setUrlParams, useUrlState } from './url-state.js';
import { GoogleSearchView } from './components/GoogleSearchView.js';
import { AdminView } from './components/AdminView.js';
import { Rag3DVisualizer } from './components/Rag3DVisualizer.js';
import { QueueStatusBanner } from './components/QueueStatusBanner.js';
import { GrainField } from './components/GrainField.js';
import { ChannelModal } from './components/ChannelModal.js';
import { ChunksModal } from './components/ChunksModal.js';
import { ChannelPicker } from './components/ChannelPicker.js';

const LAST_CHANNEL_KEY = 'yousaid:lastChannel';
import { ChannelInfo, IngestState } from './types.js';

// Links antigos da aba Acervo: ela virou a seção Canais do Admin
if (new URLSearchParams(window.location.search).get('tab') === 'acervo') setUrlParams({ tab: 'admin', secao: 'canais' });

export const App: React.FC = () => {
  const [currentTab, setCurrentTab] = useUrlState('tab', 'consultar', { allowed: APP_TABS, history: 'push' });
  // Sem canal na URL: quem volta cai no último que usou; quem chega pela primeira vez escolhe na tela inicial
  const [currentChannel, setCurrentChannel] = useUrlState<string>('canal', '');
  useEffect(() => {
    if (currentChannel) return;
    try {
      const last = localStorage.getItem(LAST_CHANNEL_KEY);
      if (last) setCurrentChannel(last);
    } catch {
      // sem armazenamento: mostra a escolha de canal
    }
  }, []);
  useEffect(() => {
    if (!currentChannel) return;
    try {
      localStorage.setItem(LAST_CHANNEL_KEY, currentChannel);
    } catch {
      // ignora
    }
  }, [currentChannel]);
  // Canal vazio = voltar à escolha de canal: esquece o último para não reabri-lo sozinho ao recarregar
  const selectChannel = (handle: string) => {
    if (!handle) {
      try {
        localStorage.removeItem(LAST_CHANNEL_KEY);
      } catch {
        // ignora
      }
    }
    // Resultado de outro canal na tela confunde: volta para a busca vazia
    if (handle !== currentChannel) {
      setUrlParams({ q: null, id: null }, 'replace');
      setSearchResetKey((k) => k + 1);
    }
    setCurrentChannel(handle);
  };
  const [channelInfo, setChannelInfo] = useState<ChannelInfo | null>(null);
  const [library, setLibrary] = useState<{ chunks: number; channels: number } | null>(null);
  const [isChannelModalOpen, setIsChannelModalOpen] = useState(false);
  const [isIngestRunning, setIsIngestRunning] = useState(false);
  const [searchResetKey, setSearchResetKey] = useState(0);
  // Fundo granulado: só na tela inicial do Consultar, e esmaece ao sair dela
  const [searched, setSearched] = useState(false);
  // Admin só para acesso local; visitantes pelo site não veem
  // null enquanto não se sabe: não esconde o Admin à toa (evita tela em branco ao recarregar)
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  // Recursos que dependem do servidor (modo profundo precisa da chave da Gemini)
  const [features, setFeatures] = useState<{ agent?: boolean }>({});

  useEffect(() => {
    fetch('/api/whoami')
      .then((res) => res.json())
      .then((data) => {
        setIsAdmin(Boolean(data.admin));
        setFeatures(data.features ?? {});
        if (!data.admin && new URLSearchParams(window.location.search).get('tab') === 'admin') setCurrentTab('consultar');
      })
      .catch(() => setIsAdmin(false));
  }, []);

  // Logo ou aba "Consultar": volta para a busca vazia (remonta a tela e limpa ?q/&id)
  const goToEmptySearch = () => {
    // Uma única entrada no histórico: limpa a busca e a aba de uma vez
    setUrlParams({ q: null, id: null, tab: null }, 'push');
    setCurrentTab('consultar');
    setSearchResetKey((k) => k + 1);
  };

  const [inspectModal, setInspectModal] = useState<{
    isOpen: boolean;
    videoId: string | null;
    videoTitle: string;
  }>({
    isOpen: false,
    videoId: null,
    videoTitle: ''
  });

  const loadChannelStatus = async (channel: string) => {
    try {
      const [statusRes, channelsRes] = await Promise.all([
        channel ? fetch(`/api/status?channel=${encodeURIComponent(channel)}`) : Promise.resolve(null),
        fetch('/api/channels?limit=1')
      ]);
      setChannelInfo(statusRes ? await statusRes.json() : null);
      // O header mostra o acervo inteiro: soma dos trechos de todos os canais (calculada no servidor)
      const { library: totals } = await channelsRes.json();
      if (totals) setLibrary(totals);
    } catch {
      setChannelInfo(null);
    }
  };

  useEffect(() => {
    loadChannelStatus(currentChannel);
    const interval = setInterval(() => loadChannelStatus(currentChannel), 6000);
    return () => clearInterval(interval);
  }, [currentChannel]);

  const handleSaveChannel = (newChannel: string) => {
    setCurrentChannel(newChannel);
    setIsChannelModalOpen(false);
    loadChannelStatus(newChannel);
    // Admin segue para a seção Canais; o visitante acompanha pelo aviso no Consultar
    if (isAdmin) setUrlParams({ secao: 'canais' });
    setCurrentTab(isAdmin ? 'admin' : 'consultar');
  };

  // Estável para não recriar o EventSource do estúdio a cada render
  const handleIngestState = useCallback((st: IngestState) => setIsIngestRunning(st.status === 'running'), []);

  const handleInspectVideo = (videoId: string, videoTitle: string) => {
    setInspectModal({
      isOpen: true,
      videoId,
      videoTitle
    });
  };

  const fade = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    transition: { duration: 0.15 }
  };

  return (
    <div className="flex min-h-dvh flex-col">
      {/* Na escolha de canal o header só repetiria a lista da página */}
      {currentChannel && (
      <Header
        currentTab={currentTab}
        onTabChange={(tab) => (tab === 'consultar' ? goToEmptySearch() : setCurrentTab(tab))}
        onHome={goToEmptySearch}
        channelInfo={channelInfo}
        library={library}
        channelHandle={currentChannel}
        onSelectChannel={selectChannel}
        onAddChannel={() => setIsChannelModalOpen(true)}
        isIngestRunning={isIngestRunning}
        isAdmin={isAdmin !== false}
      />
      )}

      <GrainField visible={Boolean(currentChannel) && currentTab === 'consultar' && !searched} />

      {/* No celular sobra espaço para a barra de abas fixa embaixo */}
      <main className={`flex flex-1 flex-col ${currentChannel && currentTab !== 'espaco' ? 'pb-16 sm:pb-0' : ''}`}>
        {!currentChannel ? (
          <ChannelPicker
            onSelect={setCurrentChannel}
            onAddNew={() => setIsChannelModalOpen(true)}
          />
        ) : (
        <AnimatePresence mode="wait">
          {currentTab === 'consultar' && (
            <motion.div key="view-query" {...fade} className="flex flex-1 flex-col">
              <QueueStatusBanner channelHandle={currentChannel} />
              <GoogleSearchView
                key={searchResetKey}
                channelHandle={currentChannel}
                agentAvailable={features.agent === true}
                onSearchedChange={setSearched}
              />
            </motion.div>
          )}

          {currentTab === 'admin' && isAdmin !== false && (
            <motion.div key="view-admin" {...fade} className="flex flex-1 flex-col">
              <AdminView
                channelHandle={currentChannel}
                onSelectChannel={selectChannel}
                onAddChannel={() => setIsChannelModalOpen(true)}
                onInspectVideo={handleInspectVideo}
                onIngestState={handleIngestState}
              />
            </motion.div>
          )}

          {currentTab === 'espaco' && (
            <motion.div key="view-rag-sim" {...fade} className="flex flex-1 flex-col">
              <Rag3DVisualizer channelHandle={currentChannel} />
            </motion.div>
          )}

          {currentTab === 'estatisticas' && (
            <motion.div key="view-stats" {...fade} className="flex flex-1 flex-col">
              <StatsView channelHandle={currentChannel} />
            </motion.div>
          )}
        </AnimatePresence>
        )}
      </main>

      {isChannelModalOpen && (
        <ChannelModal
          admin={isAdmin === true}
          onClose={() => setIsChannelModalOpen(false)}
          onSave={handleSaveChannel}
        />
      )}

      {inspectModal.isOpen && inspectModal.videoId && (
        <ChunksModal
          videoId={inspectModal.videoId}
          videoTitle={inspectModal.videoTitle}
          channelHandle={currentChannel}
          onClose={() => setInspectModal({ isOpen: false, videoId: null, videoTitle: '' })}
        />
      )}
    </div>
  );
};
