import React, { useState, useRef, useEffect, useMemo } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { SearchResult, PipelineStepState, PipelineStepName } from '../types.js';
import { PipelineStepper } from './PipelineStepper.js';
import { StreamingAnswer } from './StreamingAnswer.js';
import { CitationCard } from './CitationCard.js';
import { AnswerActivity, activityReducer, type ActivityItem } from './AnswerActivity.js';
import { Search, RotateCcw, X, CornerDownRight, ExternalLink } from 'lucide-react';
import { DeepFrame, DeepGlyph, DeepInvestigation, DeepToggle } from './DeepMode.js';
import { IconButton, Logo, Modal, Spinner, cx, termStems } from './ui.js';
import { setUrlParams } from '../url-state.js';
import { useSuggestions } from '../use-suggestions.js';
import { completionItems, useAutocomplete, type CompletionItem } from '../use-autocomplete.js';
import { GhostWheel } from './GhostWheel.js';
import { getTurnstileToken } from '../turnstile.js';
import { ImpactBurst } from './ImpactBurst.js';

interface GoogleSearchViewProps {
  channelHandle: string;
  /** Avisa quando sai da tela inicial (o fundo granulado some nos resultados) */
  onSearchedChange?: (searched: boolean) => void;
  /** Modo agente liberado para quem está usando (por enquanto só o admin) */
  agentAvailable?: boolean;
}

const AGENT_MODE_KEY = 'yousaid:agentMode';

interface QuerySnapshot {
  id: string;
  query: string;
  channel: string;
  answerText: string;
  sources: SearchResult[];
  /** Palavras buscadas (plano da consulta), para destacar nas fontes */
  terms?: string[];
  steps: PipelineStepState[];
  totalLatencySec: string;
  createdAt: string;
  /** Respondida no modo agente, com o que ele investigou */
  agent?: boolean;
  activity?: ActivityItem[];
}

function formatRelativeTime(dateIso: string): string {
  try {
    const ms = Date.now() - new Date(dateIso).getTime();
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return 'agora';
    if (mins === 1) return 'há 1 min';
    if (mins < 60) return `há ${mins} min`;
    const hours = Math.floor(mins / 60);
    if (hours === 1) return 'há 1h';
    if (hours < 24) return `há ${hours}h`;
    const days = Math.floor(hours / 24);
    if (days === 1) return 'ontem';
    return `há ${days} dias`;
  } catch {
    return 'anterior';
  }
}

const INITIAL_STEPS: PipelineStepState[] = [
  {
    name: 'rewrite',
    title: 'Planejando a busca',
    icon: 'refresh',
    status: 'pending',
    message: 'Variações da pergunta e palavras-chave...'
  },
  {
    name: 'embed',
    title: 'Gerando embedding',
    icon: 'zap',
    status: 'pending',
    message: 'PyTorch FP16 RTX 5060 (BAAI/bge-m3)...'
  },
  {
    name: 'search',
    title: 'Buscando trechos',
    icon: 'database',
    status: 'pending',
    message: 'Significado, palavra exata, título/descrição e reranker...'
  },
  {
    name: 'synthesis',
    title: 'Sintetizando resposta',
    icon: 'sparkles',
    status: 'pending',
    message: 'Geração fundamentada com timestamps...'
  }
];

// Modo agente: a IA investiga sozinha (várias buscas, leitura de transcrições, catálogo) e depois escreve
const AGENT_STEPS: PipelineStepState[] = [
  {
    name: 'agent',
    title: 'Investigando',
    icon: 'bot',
    status: 'pending',
    message: 'Buscas, leituras de transcrição e catálogo, quantas forem precisas...'
  },
  {
    name: 'synthesis',
    title: 'Escrevendo a resposta',
    icon: 'sparkles',
    status: 'pending',
    message: 'Resposta com os momentos citados...'
  }
];

export const GoogleSearchView: React.FC<GoogleSearchViewProps> = ({ channelHandle, agentAvailable = false, onSearchedChange }) => {
  const [agentPref, setAgentPref] = useState(() => {
    try {
      return localStorage.getItem(AGENT_MODE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const agentMode = agentAvailable && agentPref;
  // Ligar o modo profundo dispara uma onda de energia pela página, saindo do botão
  const [impact, setImpact] = useState(0);
  const toggleRef = useRef<HTMLSpanElement>(null);
  const burstSlotRef = useRef<HTMLDivElement>(null);
  const setAgentMode = (on: boolean) => {
    if (on) setImpact((k) => k + 1);
    setAgentPref(on);
    try {
      localStorage.setItem(AGENT_MODE_KEY, on ? '1' : '0');
    } catch {
      // sem armazenamento: vale só nesta tela
    }
  };
  // Modo em que a resposta mostrada foi feita (o botão pode ter mudado depois)
  const [answeredByAgent, setAnsweredByAgent] = useState(false);
  const [searchStartedAt, setSearchStartedAt] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  useEffect(() => onSearchedChange?.(hasSearched), [hasSearched, onSearchedChange]);
  const [isLoading, setIsLoading] = useState(false);
  const [steps, setSteps] = useState<PipelineStepState[]>(INITIAL_STEPS);
  const [sources, setSources] = useState<SearchResult[]>([]);
  const [terms, setTerms] = useState<string[]>([]);
  const [activeVideo, setActiveVideo] = useState<{ videoId: string; startSeconds: number; title?: string } | null>(null);
  // Link da resposta para um momento que não está entre as fontes (ex.: vídeo achado no catálogo): toca num player à parte
  const [modalVideo, setModalVideo] = useState<{ videoId: string; startSeconds: number; title?: string } | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [answerText, setAnswerText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [totalLatencySec, setTotalLatencySec] = useState<string>('0.0');
  const [currentSnapshotMeta, setCurrentSnapshotMeta] = useState<{ id: string; createdAt: string } | null>(null);

  const [showSuggestions, setShowSuggestions] = useState(false);
  const suggestedQuestions = useSuggestions(channelHandle)?.questions ?? [];
  const completion = useAutocomplete(channelHandle, query, showSuggestions && !isLoading);
  const [activeCompletion, setActiveCompletion] = useState(-1);
  // Borda do modo profundo depois da resposta: só volta quando a pessoa foca ou digita de novo
  const [inputFocused, setInputFocused] = useState(false);

  // Enquanto o modo profundo investiga, a tela acompanha o último passo, a menos que a pessoa role para cima
  const stickyRef = useRef<HTMLDivElement | null>(null);
  const answerRef = useRef<HTMLDivElement | null>(null);
  const investigationRef = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const autoScrollUntil = useRef(0);
  const answerScrollPending = useRef(false);
  const autoScroll = (top: number) => {
    autoScrollUntil.current = Date.now() + 700;
    window.scrollTo({ top, behavior: 'smooth' });
  };
  useEffect(() => {
    const stop = () => (follow.current = false);
    const onWheel = (e: WheelEvent) => e.deltaY < 0 && stop();
    const onKey = (e: KeyboardEvent) => ['ArrowUp', 'PageUp', 'Home'].includes(e.key) && stop();
    const onScroll = () => {
      if (Date.now() < autoScrollUntil.current) return;
      const last = investigationRef.current?.getBoundingClientRect();
      if (last && last.bottom <= window.innerHeight) follow.current = true;
    };
    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('touchmove', stop, { passive: true });
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchmove', stop);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);
  useEffect(() => {
    if (!answeredByAgent || !isLoading || answerText || !follow.current) return;
    // O último passo fica no meio da tela (as fontes que vão aparecendo embaixo não puxam a rolagem)
    const frame = requestAnimationFrame(() => {
      const box = investigationRef.current?.getBoundingClientRect();
      if (!box) return;
      const top = box.bottom + window.scrollY - window.innerHeight / 2;
      if (top > window.scrollY + 8) autoScroll(top);
    });
    return () => cancelAnimationFrame(frame);
  }, [activity, answeredByAgent, isLoading, answerText]);
  const scrollToAnswer = () => {
    if (!answerScrollPending.current || !answerRef.current) return;
    answerScrollPending.current = false;
    if (!follow.current) return;
    const offset = 56 + (stickyRef.current?.offsetHeight ?? 0) + 16;
    autoScroll(answerRef.current.getBoundingClientRect().top + window.scrollY - offset);
  };
  useEffect(() => {
    if (!isLoading) setInputFocused(false);
  }, [isLoading]);
  const [error, setError] = useState<string | null>(null);

  // Destaque nas fontes: palavras buscadas e, mais forte, os termos em negrito da resposta (nomes, lugares...)
  const queryStems = useMemo(() => termStems(terms.length ? terms : [query]), [terms, query]);
  const answerStems = useMemo(
    () =>
      termStems(
        // Só o primeiro parágrafo: é a resposta direta; o resto repete nomes do canal (apresentadores etc.)
        [...(answerText.trim().split(/\n\s*\n/)[0] ?? '').matchAll(/\*\*([^*\n]{2,40})\*\*/g)]
          .map((m) => m[1])
          .filter((t) => t.trim().split(/\s+/).length <= 3)
      ),
    [answerText]
  );

  const abortControllerRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;

  const applySnapshot = (snap: QuerySnapshot) => {
    setQuery(snap.query);
    setHasSearched(true);
    setAnswerText(snap.answerText);
    setSources(snap.sources || []);
    setTerms(snap.terms || []);
    setSteps(snap.steps || INITIAL_STEPS);
    setTotalLatencySec(snap.totalLatencySec || '0.0');
    setAnsweredByAgent(Boolean(snap.agent));
    setActivity(snap.activity || []);
    setIsStreaming(false);
    setIsLoading(false);
    setCurrentSnapshotMeta({
      id: snap.id,
      createdAt: snap.createdAt
    });
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlQ = params.get('q');
    const urlId = params.get('id');

    if (urlId) {
      const localCached = localStorage.getItem(`youknowledge_snap_${urlId}`);
      if (localCached) {
        try {
          const parsed: QuerySnapshot = JSON.parse(localCached);
          applySnapshot(parsed);
          return;
        } catch {}
      }

      fetch(`/api/query/snapshot/${urlId}`)
        .then((res) => {
          if (res.ok) return res.json();
          throw new Error('Not found');
        })
        .then((snap: QuerySnapshot) => {
          applySnapshot(snap);
          try {
            localStorage.setItem(`youknowledge_snap_${urlId}`, JSON.stringify(snap));
          } catch {}
        })
        .catch(() => {
          if (urlQ) {
            handleSearch(urlQ);
          }
        });
    } else if (urlQ) {
      setQuery(urlQ);
      handleSearch(urlQ);
    }
  }, []);

  const updateStep = (name: PipelineStepName, status: 'running' | 'completed', details: any = {}) => {
    setSteps((prev) =>
      prev.map((step) => {
        if (step.name !== name) return step;

        let badge = step.badge;
        let badgeType = step.badgeType;
        let message = step.message;

        if (status === 'running') {
          if (details.message) message = details.message;
          if (name === 'agent' && details.tool) message = `Consulta ${details.tool.index + 1}: ${details.tool.name}`;
        } else if (status === 'completed') {
          if (name === 'agent') {
            badge = `${details.calls ?? 0} consultas • ${((details.latencyMs ?? 0) / 1000).toFixed(1)}s`;
            badgeType = 'search';
            message = `${details.calls ?? 0} consultas à base, ${details.sources ?? 0} trechos reunidos`;
          } else if (name === 'rewrite') {
            badge = `Tom: ${details.tone || 'vlog'} • ${details.latencyMs}ms`;
            badgeType = 'tone';
            message = details.queries?.length
              ? `${details.queries.length} variações: ${details.queries.map((q: string) => `"${q}"`).join(', ')}`
              : details.wasRewritten
                ? `Otimizada: "${details.rewritten}"`
                : `Pergunta literal (${details.latencyMs}ms)`;
          } else if (name === 'embed') {
            badge = `${details.dim || 1024}d • ${details.latencyMs}ms`;
            badgeType = 'gpu';
            message = `${details.queries || 1} vetor(es) gerado(s) em ${details.latencyMs}ms`;
          } else if (name === 'search') {
            badge = `${details.count || 5} momentos • ${details.latencyMs}ms`;
            badgeType = 'search';
            message = details.candidates
              ? `${details.candidates} candidatos (${details.videoMatches ?? 0} vídeos por título/descrição)${
                  details.reranked ? ', reordenados pelo reranker' : ''
                } → ${details.count} trechos`
              : `${details.count || 5} trechos com boost temporal e fusão`;
          } else if (name === 'synthesis') {
            message = 'Resposta fundamentada concluída.';
          }
        }

        return {
          ...step,
          status,
          message,
          badge,
          badgeType
        };
      })
    );
  };

  const setAgentWriting = (writing: boolean) =>
    setSteps((prev) =>
      prev.map((step) =>
        step.name === 'agent'
          ? { ...step, status: writing ? 'completed' : 'running' }
          : step.name === 'synthesis'
            ? { ...step, status: writing ? 'running' : 'pending' }
            : step
      )
    );

  const handleSearch = async (searchQuery: string, options: { fresh?: boolean; agent?: boolean } = {}) => {
    const q = searchQuery.trim();
    if (!q) return;
    const agent = options.agent ?? agentMode;
    const initialSteps = agent ? AGENT_STEPS : INITIAL_STEPS;

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const snapshotId = 'snap_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    setUrlParams({ q, id: snapshotId }, 'push');

    setHasSearched(true);
    setError(null);
    setIsLoading(true);
    setIsStreaming(true);
    setAnswerText('');
    setSources([]);
    setTerms([]);
    setActiveVideo(null);
    setSteps(initialSteps);
    setActivity([]);
    setAnsweredByAgent(agent);
    setSearchStartedAt(Date.now());
    follow.current = true;
    answerScrollPending.current = agent;
    setCurrentSnapshotMeta({
      id: snapshotId,
      createdAt: new Date().toISOString()
    });

    const startTime = performance.now();
    let accumulatedAnswer = '';
    let accumulatedSources: SearchResult[] = [];
    let accumulatedTerms: string[] = [];
    let accumulatedActivity: ActivityItem[] = [];

    try {
      const turnstile = agent ? await getTurnstileToken() : null;
      const response = await fetch('/api/query/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: channelHandle,
          question: q,
          fresh: options.fresh === true,
          ...(agent ? { agent: true } : {}),
          ...(turnstile ? { turnstile } : {}),
          snapshot: snapshotId
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        // 429 (limite por pessoa) e 503 (fila cheia) trazem uma mensagem pronta para mostrar
        const data = await response.json().catch(() => null);
        throw new Error(data?.error || `Erro no servidor (${response.status})`);
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('Falha ao iniciar leitura do stream.');

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const jsonStr = trimmed.replace(/^data:\s*/, '');
          if (!jsonStr) continue;

          try {
            const event = JSON.parse(jsonStr);
            accumulatedActivity = activityReducer(accumulatedActivity, event);
            setActivity(accumulatedActivity);

            if (event.type === 'queue') {
              updateStep('rewrite', 'running', {
                message: `Muita gente perguntando agora: você é o ${event.position}º da fila…`
              });
            } else if (event.type === 'step') {
              updateStep(event.stepName, event.status, event.data);
            } else if (event.type === 'sources' && event.sources) {
              accumulatedSources = event.sources;
              accumulatedTerms = event.terms || [];
              setSources(event.sources);
              setTerms(accumulatedTerms);
            } else if (event.type === 'token') {
              // Modo agente: o primeiro texto marca o fim da investigação na linha de status
              if (agent && !accumulatedAnswer) setAgentWriting(true);
              accumulatedAnswer += (event.text || '');
              setAnswerText((prev) => prev + (event.text || ''));
            } else if (event.type === 'reset') {
              // Modo agente: o texto era narração antes de mais uma consulta, não a resposta
              accumulatedAnswer = '';
              setAnswerText('');
              setAgentWriting(false);
            } else if (event.type === 'done') {
              setIsStreaming(false);
            } else if (event.type === 'error') {
              throw new Error(event.error || 'Erro no processamento');
            }
          } catch {}
        }
      }

      const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);
      setTotalLatencySec(elapsed);

      const finalSnapshot: QuerySnapshot = {
        id: snapshotId,
        query: q,
        channel: channelHandle,
        answerText: accumulatedAnswer,
        sources: accumulatedSources,
        terms: accumulatedTerms,
        steps: stepsRef.current,
        totalLatencySec: elapsed,
        createdAt: new Date().toISOString(),
        ...(agent ? { agent: true, activity: accumulatedActivity } : {})
      };

      try {
        localStorage.setItem(`youknowledge_snap_${snapshotId}`, JSON.stringify(finalSnapshot));
      } catch {}

      fetch('/api/query/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(finalSnapshot)
      }).catch(() => {});

    } catch (err: any) {
      if (err.name === 'AbortError') return;
      setError(err.message === 'Failed to fetch' ? 'Não foi possível conectar ao servidor.' : err.message);
    } finally {
      // Uma requisição substituída não deve derrubar o estado da atual
      if (abortControllerRef.current === controller) {
        setIsLoading(false);
        setIsStreaming(false);
      }
    }
  };

  const handleTimestampClick = (videoId: string, seconds: number) => {
    const matchedSource = sources.find((s) => s.videoId === videoId);
    const hasCard = sources.some((s) => s.videoId === videoId && Math.abs(s.startSeconds - seconds) < 10);
    if (!hasCard) {
      setActiveVideo(null);
      setModalVideo({ videoId, startSeconds: seconds, title: matchedSource?.videoTitle });
      return;
    }
    setModalVideo(null);
    setActiveVideo({
      videoId,
      startSeconds: seconds,
      title: matchedSource?.videoTitle
    });

    setTimeout(() => {
      const targetCard =
        document.getElementById(`citation-card-${videoId}-${seconds}`) ||
        document.querySelector(`[id^="citation-card-${videoId}"]`);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 80);
  };

  const resetSearch = () => {
    abortControllerRef.current?.abort();
    setUrlParams({ q: null, id: null }, 'push');
    setQuery('');
    setHasSearched(false);
    setIsLoading(false);
    setIsStreaming(false);
    setAnswerText('');
    setSources([]);
    setTerms([]);
    setActiveVideo(null);
    setSteps(INITIAL_STEPS);
    setActivity([]);
    setAnsweredByAgent(false);
    setCurrentSnapshotMeta(null);
    setError(null);
    inputRef.current?.focus();
  };

  const runSuggestion = (label: string) => {
    setQuery(label);
    setShowSuggestions(false);
    handleSearch(label);
  };

  const wheelItems = completion?.query === query ? completionItems(completion).filter((item) => item.append) : [];
  const wheelIndex = Math.min(Math.max(0, activeCompletion), Math.max(0, wheelItems.length - 1));
  const acceptCompletion = (item: CompletionItem) => {
    if (item.kind === 'name') setQuery(query.replace(/\S*$/, '') + item.name + ' ');
    else setQuery(query + item.append + ' ');
    setActiveCompletion(-1);
  };
  const showWheel = showSuggestions && wheelItems.length > 0;

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') setShowSuggestions(false);
    if (!showWheel) return;
    const atEnd = e.currentTarget.selectionStart === query.length;
    if (e.key === 'Tab' || (e.key === 'ArrowRight' && atEnd)) {
      e.preventDefault();
      acceptCompletion(wheelItems[wheelIndex]);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(wheelItems.length - 1, Math.max(0, wheelIndex + (e.key === 'ArrowDown' ? 1 : -1)));
      setActiveCompletion(next);
    }
  };

  const searchForm = (
    <form
      className="relative w-full"
      onSubmit={(e) => {
        e.preventDefault();
        setShowSuggestions(false);
        handleSearch(query);
      }}
    >
      <DeepFrame on={agentMode} visible={!hasSearched || isLoading || inputFocused} busy={isLoading && answeredByAgent && !answerText}>
      <div
        className={cx(
          'flex items-center gap-3 rounded-xl bg-surface ring-1 ring-line-strong transition-shadow focus-within:ring-fg/25 focus-within:shadow-[0_0_0_4px_rgb(255_255_255/0.03)]',
          hasSearched ? 'h-11 px-3.5' : 'h-13 px-4'
        )}
      >
        <Search size={hasSearched ? 15 : 17} className="shrink-0 text-fg-4" />
        <div className={cx('relative h-full min-w-0 flex-1', hasSearched ? 'text-sm' : 'text-[15px]')}>
          {showWheel && (
            <div aria-hidden className="pointer-events-none absolute inset-0 z-10 flex items-center overflow-hidden whitespace-pre">
              <span className="invisible">{query}</span>
              <GhostWheel
                options={wheelItems.map((item) => item.append ?? '')}
                index={wheelIndex}
                onChange={setActiveCompletion}
                onAccept={() => acceptCompletion(wheelItems[wheelIndex])}
              />
              <kbd className="ml-2 shrink-0 rounded bg-white/[0.06] px-1 font-sans text-[10px] text-fg-4">Tab</kbd>
              {wheelItems.length > 1 && (
                <span className="ml-1.5 shrink-0 font-mono text-[10px] text-fg-4 tabular-nums">
                  {wheelIndex + 1}/{wheelItems.length}
                </span>
              )}
            </div>
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setInputFocused(true);
              setActiveCompletion(-1);
            }}
            onFocus={() => {
              setShowSuggestions(true);
              setInputFocused(true);
            }}
            onBlur={() => {
              setShowSuggestions(false);
              setInputFocused(false);
            }}
            onKeyDown={onInputKey}
            placeholder={hasSearched ? 'Nova pergunta…' : 'Pergunte qualquer coisa sobre os vídeos…'}
            className="relative h-full w-full bg-transparent outline-none placeholder:text-fg-4"
            autoFocus
          />
        </div>
        {agentAvailable && (
          <span ref={toggleRef} className="flex shrink-0">
            <DeepToggle on={agentMode} onChange={setAgentMode} />
          </span>
        )}
        <ImpactBurst trigger={impact} originRef={toggleRef} />
        {hasSearched && <ImpactBurst trigger={impact} originRef={toggleRef} slotRef={burstSlotRef} />}
        {isLoading ? (
          <Spinner className="text-fg-3" />
        ) : hasSearched ? (
          <IconButton onClick={resetSearch} title="Limpar" className="-mr-1.5 size-7">
            <X size={14} />
          </IconButton>
        ) : (
          query.trim() && (
            <kbd className="rounded-md bg-white/[0.06] px-1.5 py-0.5 font-sans text-[11px] text-fg-3">Enter ↵</kbd>
          )
        )}
      </div>
      </DeepFrame>

      {!hasSearched && showSuggestions && !query.trim() && suggestedQuestions.length > 0 && (
        <div className="absolute inset-x-0 top-full z-10 mt-2 overflow-hidden rounded-xl bg-surface p-1 shadow-2xl ring-1 ring-line-strong animate-fade-in">
          <p className="px-3 pt-2 pb-1 text-[11px] text-fg-4">Sugestões</p>
          {suggestedQuestions.map((label) => (
            <button
              key={label}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runSuggestion(label)}
              className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-fg-2 transition-colors hover:bg-white/[0.05] hover:text-fg"
            >
              <CornerDownRight size={13} className="text-fg-4" />
              {label}
            </button>
          ))}
        </div>
      )}
    </form>
  );

  const videoModal = (
    <>
      {modalVideo && (
        <Modal onClose={() => setModalVideo(null)} className="max-w-4xl overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1 truncate text-sm text-fg-2">{modalVideo.title}</span>
            <a
              href={`https://youtu.be/${modalVideo.videoId}?t=${modalVideo.startSeconds}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Abrir no YouTube"
              className="inline-flex size-8 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
            >
              <ExternalLink size={14} />
            </a>
            <IconButton onClick={() => setModalVideo(null)} title="Fechar (Esc)">
              <X size={15} />
            </IconButton>
          </div>
          <div className="aspect-video bg-black">
            <iframe
              className="size-full"
              src={`https://www.youtube.com/embed/${modalVideo.videoId}?autoplay=1&start=${modalVideo.startSeconds}`}
              title={modalVideo.title ?? 'Vídeo'}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
        </Modal>
      )}
    </>
  );

  if (!hasSearched) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 pb-[16vh]">
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: 'easeOut' }}
          className="w-full max-w-xl"
        >
          <Logo size={44} className="mx-auto mb-5" />
          <h1 className="mb-6 text-center text-2xl font-medium tracking-tight text-balance">
            O que você quer saber sobre <span className="text-fg-3">{channelHandle}</span>?
          </h1>
          {searchForm}
          {videoModal}
          {/* Só aparece com o modo ligado; o espaço fica sempre reservado para a tela centralizada não pular */}
          {agentAvailable && (
            <div className="mt-4 h-5">
              <AnimatePresence>
                {agentMode && (
                  <motion.p
                    initial={{ opacity: 0, y: -6, filter: 'blur(6px)' }}
                    animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                    exit={{ opacity: 0, y: -6, filter: 'blur(6px)' }}
                    transition={{ duration: 0.25 }}
                    className="flex items-center justify-center gap-2 text-xs text-fg-3"
                  >
                    <DeepGlyph size={14} active className="text-accent" />
                    Modo profundo: investiga a base sozinho, com mais ferramentas. Leva mais tempo.
                  </motion.p>
                )}
              </AnimatePresence>
            </div>
          )}
        </motion.div>
      </div>
    );
  }

  const isCompleted = !isStreaming && answerText.length > 0;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-6 pb-24">
      {/* Camadas da barra fixa: vidro embaixo, o impacto do modo profundo no meio e o card de busca em cima */}
      <div ref={stickyRef} className="sticky top-14 z-20 -mx-4 px-4 pt-2 pb-4">
        <div aria-hidden className="absolute inset-0 -z-10 bg-canvas/90 backdrop-blur-md" />
        <div ref={burstSlotRef} aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden" />
        {searchForm}
      </div>

      {error ? (
        <div className="mt-2 flex items-center gap-3 text-sm">
          <span className="text-accent">{error}</span>
          <button
            type="button"
            onClick={() => handleSearch(query)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-fg-3 transition-colors hover:bg-white/[0.05] hover:text-fg-2"
          >
            <RotateCcw size={12} /> Tentar de novo
          </button>
        </div>
      ) : answeredByAgent && isLoading && !answerText ? null : (
      <div className="mt-2">
        <PipelineStepper
          steps={steps}
          isCompleted={isCompleted}
          totalLatencySec={totalLatencySec}
          trailing={
            currentSnapshotMeta &&
            !isLoading && (
              <>
                <span className="hidden text-fg-4 sm:inline">Salvo {formatRelativeTime(currentSnapshotMeta.createdAt)}</span>
                <button
                  type="button"
                  onClick={() => {
                    setUrlParams({ id: null });
                    setCurrentSnapshotMeta(null);
                    handleSearch(query, { fresh: true, agent: answeredByAgent && agentAvailable });
                  }}
                  title="Perguntar novamente com os vídeos mais recentes"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-white/[0.05] hover:text-fg-2"
                >
                  <RotateCcw size={12} /> Refazer
                </button>
              </>
            )
          }
        />
      </div>
      )}

      <div className="mt-6">
        {answeredByAgent && (answerText || isLoading) && (
          <div ref={investigationRef}>
            <DeepInvestigation
              items={activity}
              running={isLoading && !answerText}
              answered={Boolean(answerText)}
              startedAt={searchStartedAt}
              totalSec={isLoading ? undefined : totalLatencySec}
              onCollapsed={scrollToAnswer}
            />
          </div>
        )}
        {answerText ? (
          <div ref={answerRef}>
            <StreamingAnswer answer={answerText} isStreaming={isStreaming} onTimestampClick={handleTimestampClick} />
          </div>
        ) : (
          isLoading && !answeredByAgent && <AnswerActivity items={activity} />
        )}
      </div>

      {videoModal}

      {sources.length > 0 && (
        <section className="mt-12">
          <h3 className="mb-2 flex items-baseline gap-2 text-xs font-medium text-fg-3">
            Fontes <span className="font-mono text-fg-4 tabular-nums">{sources.length}</span>
          </h3>
          <div className="-mx-3 space-y-1">
            {sources.map((src, idx) => {
              const isThisPlaying =
                activeVideo?.videoId === src.videoId && Math.abs(activeVideo.startSeconds - src.startSeconds) < 10;
              return (
                <CitationCard
                  key={src.id}
                  source={src}
                  isPlaying={isThisPlaying}
                  onPlay={() =>
                    setActiveVideo({ videoId: src.videoId, startSeconds: src.startSeconds, title: src.videoTitle })
                  }
                  onStop={() => setActiveVideo(null)}
                  index={idx}
                  stems={queryStems}
                  strong={answerStems}
                />
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
