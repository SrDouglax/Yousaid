import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChartArea, ChartGantt, ChartLine, ChartSpline, ExternalLink, Grid3x3, Plus, Search, SlidersHorizontal, TrendingUp, X } from 'lucide-react';
import { Highlight, IconButton, Modal, Popover, Segmented, Slider, Spinner, cx, formatTimestamp } from './ui.js';
import { useUrlState } from '../url-state.js';
import {
  BurstOverlay,
  BurstTimeline,
  ChartCard,
  Heatmap,
  Legend,
  PositionStrip,
  SERIES,
  ShareChart,
  TimeChart,
  formatNumber,
  formatPeriod,
  type Series
} from './charts.js';

interface Overview {
  videos: number;
  indexedVideos: number;
  hours: number;
  words: number;
  whisperVideos: number;
  avgMinutes: number;
  exactDates: number;
  firstDate: string | null;
  lastDate: string | null;
  perMonth: Array<{ period: string; videos: number }>;
}

interface WordStats {
  top: Array<{ term: string; count: number; videos: number }>;
}

interface Trending {
  trending: Array<{ term: string; recentCount: number; recentVideos: number; pastCount: number; growth: number }>;
  days: number;
  recentVideos: number;
}

// Janela do "Em alta": atalhos comuns; qualquer outro número de dias entra pelo campo "Outro"
const TRENDING_PRESETS = [7, 30, 90, 365];
/** 7 → "na última semana"; 30 → "no último mês"; 45 → "nos últimos 45 dias" */
function windowLabel(days: number) {
  if (days === 1) return 'no último dia';
  if (days === 7) return 'na última semana';
  if (days === 30) return 'no último mês';
  if (days === 365) return 'no último ano';
  if (days % 365 === 0) return `nos últimos ${days / 365} anos`;
  if (days % 30 === 0 && days < 365) return `nos últimos ${days / 30} meses`;
  if (days % 7 === 0 && days < 60) return `nas últimas ${days / 7} semanas`;
  return `nos últimos ${days} dias`;
}

interface Moment {
  videoId: string;
  title: string;
  date: string | null;
  period: string | null;
  t: number;
  snippet: string;
  match?: [number, number];
  /** Menções agrupadas neste momento (ditas em sequência) */
  count?: number;
}

interface TermStats {
  query: string;
  total: number;
  videos: number;
  buckets: Array<{ period: string; mentions: number; videosWith: number; videosTotal: number }>;
  first: Moment | null;
  last: Moment | null;
  positions: number[];
  moments: Moment[];
}

interface PassingTopics {
  periods: string[];
  detail: number;
  maxDetail: number;
  series: Array<{ id: number; keywords: string[]; peak: string; peakShare: number; values: number[] }>;
}

interface TopicsTime {
  series: Array<{ id: number; keywords: string[] }>;
  rows: Array<{ period: string; chunks: number; shares: number[]; other: number }>;
}

const MODES = ['exact', 'semantic'] as const;
const GRANULARITIES = ['year', 'month'] as const;
const METRICS = ['mentions', 'videos'] as const;
const MAX_TERMS = 3;
const dateFmt = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' });
const formatDate = (iso: string | null) => (iso ? dateFmt.format(new Date(iso)) : '—');

/**
 * Vira true quando o elemento chega perto da tela, e continua true (carrega uma vez).
 * Só observa com `active`: enquanto o topo carrega ele é curto e tudo parece "perto".
 */
function useNearViewport(active: boolean, margin = '300px'): [(el: Element | null) => void, boolean] {
  const [near, setNear] = useState(false);
  const [el, setEl] = useState<Element | null>(null);
  useEffect(() => {
    if (!el || near || !active) return;
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setNear(true), { rootMargin: margin });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, near, active, margin]);
  return [useCallback((node: Element | null) => setEl(node), []), near];
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { signal });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export const StatsView: React.FC<{ channelHandle: string }> = ({ channelHandle }) => {
  const channel = encodeURIComponent(channelHandle);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [words, setWords] = useState<WordStats | null>(null);
  const [trendingParam, setTrendingParam] = useUrlState<string>('alta', '365');
  const trendingDays = Math.min(3650, Math.max(1, Math.round(Number(trendingParam)) || 365));
  const [trend, setTrend] = useState<Trending | null>(null);
  const [loadingTrend, setLoadingTrend] = useState(false);
  const [customDays, setCustomDays] = useState<string | null>(null);
  const [dates, setDates] = useState<{ running: boolean; done: number; total: number } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const [termsParam, setTermsParam] = useUrlState<string>('termos', '');
  const terms = useMemo(() => termsParam.split('|').filter(Boolean).slice(0, MAX_TERMS), [termsParam]);
  const setTerms = (next: string[]) => setTermsParam(next.slice(0, MAX_TERMS).join('|'));
  const [mode, setMode] = useUrlState('modo', 'exact', { allowed: MODES });
  const [granularity, setGranularity] = useUrlState('periodo', 'year', { allowed: GRANULARITIES });
  const [metric, setMetric] = useUrlState('medida', 'mentions', { allowed: METRICS });
  const [termInput, setTermInput] = useState('');
  const [termStats, setTermStats] = useState<Record<string, TermStats>>({});
  const [loadingTerms, setLoadingTerms] = useState(false);
  const [selectedPeriod, setSelectedPeriod] = useState<string | null>(null);
  const [visibleMoments, setVisibleMoments] = useState(12);
  const [topicsK, setTopicsK] = useUrlState('temasK', '8', { allowed: ['6', '8', '12'] as const });
  const [topicsTime, setTopicsTime] = useState<TopicsTime | null>(null);
  // "presentes": os maiores temas do canal todo; "passageiros": assuntos específicos concentrados numa época
  const [topicsMode, setTopicsMode] = useUrlState('temasModo', 'passageiros', { allowed: ['presentes', 'passageiros'] as const });
  const [presentView, setPresentView] = useUrlState('temasVista', 'empilhado', { allowed: ['empilhado', 'linhas', 'calor'] as const });
  const [passingView, setPassingView] = useUrlState('passVista', 'curvas', { allowed: ['curvas', 'linha', 'calor'] as const });
  // Em quantos assuntos o canal é dividido antes de escolher os passageiros (mais = mais específicos)
  const [passingDetail, setPassingDetail] = useUrlState<string>('passDetalhe', '100');
  const [detailDraft, setDetailDraft] = useState<number | null>(null);
  const [passingCount, setPassingCount] = useUrlState('passQtd', '20', { allowed: ['10', '20', '30'] as const });
  const [passingTime, setPassingTime] = useUrlState('passTempo', 'quarter', { allowed: ['quarter', 'month'] as const });
  const [passingRank, setPassingRank] = useUrlState('passOrdem', 'concentration', {
    allowed: ['concentration', 'peak', 'volume'] as const
  });
  const [passing, setPassing] = useState<PassingTopics | null>(null);
  const [loadingPassing, setLoadingPassing] = useState(false);
  const [video, setVideo] = useState<{ id: string; t: number; title: string } | null>(null);

  // Datas exatas: a API busca em segundo plano; enquanto isso os gráficos usam datas aproximadas
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let wasRunning = false;
    const poll = async () => {
      const state = await getJson<{ running: boolean; done: number; total: number }>(`/api/stats-dates?channel=${channel}`);
      if (cancelled || !state) return;
      setDates(state);
      if (state.running) {
        wasRunning = true;
        timer = setTimeout(poll, 4000);
      } else if (wasRunning) {
        setRefreshKey((k) => k + 1); // terminou: recalcula tudo com as datas exatas
      }
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [channel]);

  // Carrega em ordem de tela: resumo e "Quando foi dito?" → palavras → temas.
  // Se a pessoa rolar direto até os temas, eles passam na frente das palavras.
  const topDone = overview !== null && (terms.length === 0 || !loadingTerms);
  const [topicsRef, topicsNear] = useNearViewport(topDone);
  // Sem termos, as sugestões do topo vêm das palavras: elas fazem parte do topo
  const wordsEnabled = terms.length === 0 || topDone;
  const topicsEnabled = topicsNear || (topDone && words !== null);

  useEffect(() => {
    getJson<Overview>(`/api/stats/overview?channel=${channel}`).then(setOverview);
  }, [channel, refreshKey]);

  useEffect(() => {
    if (!wordsEnabled) return;
    getJson<WordStats>(`/api/stats/words?channel=${channel}`).then(setWords);
  }, [channel, refreshKey, wordsEnabled]);

  useEffect(() => {
    if (!wordsEnabled) return;
    const controller = new AbortController();
    setLoadingTrend(true);
    getJson<Trending>(`/api/stats/trending?channel=${channel}&days=${trendingDays}`, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setTrend(data);
      setLoadingTrend(false);
    });
    return () => controller.abort();
  }, [channel, trendingDays, refreshKey, wordsEnabled]);

  useEffect(() => {
    if (!topicsEnabled) return;
    getJson<TopicsTime>(`/api/stats/topics-time?channel=${channel}&k=${topicsK}&granularity=year`).then(setTopicsTime);
  }, [channel, topicsK, refreshKey, topicsEnabled]);

  useEffect(() => {
    if (topicsMode !== 'passageiros' || !topicsEnabled) return;
    const controller = new AbortController();
    setLoadingPassing(true);
    getJson<PassingTopics>(
      `/api/stats/passing-topics?channel=${channel}&detail=${passingDetail}&limit=${passingCount}&granularity=${passingTime}&rank=${passingRank}`,
      controller.signal
    ).then((data) => {
      if (controller.signal.aborted) return;
      setPassing(data);
      setLoadingPassing(false);
    });
    return () => controller.abort();
  }, [channel, topicsMode, passingDetail, passingCount, passingTime, passingRank, refreshKey, topicsEnabled]);

  // Clicar num assunto leva a busca "Quando foi dito?" com a primeira palavra dele
  const pickTopic = (label: string) => {
    addTerm(label.split(' · ')[0]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  useEffect(() => {
    if (terms.length === 0) {
      setTermStats({});
      return;
    }
    const controller = new AbortController();
    setLoadingTerms(true);
    Promise.all(
      terms.map((q) =>
        getJson<TermStats>(
          `/api/stats/term?${new URLSearchParams({ channel: channelHandle, q, mode, granularity })}`,
          controller.signal
        ).then((data) => [q, data] as const)
      )
    ).then((results) => {
      if (controller.signal.aborted) return;
      setTermStats(Object.fromEntries(results.filter(([, d]) => d)) as Record<string, TermStats>);
      setLoadingTerms(false);
    });
    return () => controller.abort();
  }, [terms.join('|'), mode, granularity, channelHandle, refreshKey]);

  useEffect(() => {
    setSelectedPeriod(null);
    setVisibleMoments(12);
  }, [terms.join('|'), mode, granularity]);

  const addTerm = (raw: string) => {
    const term = raw.trim();
    if (!term || terms.some((t) => t.toLowerCase() === term.toLowerCase())) return;
    setTerms(terms.length >= MAX_TERMS ? [...terms.slice(1), term] : [...terms, term]);
    setTermInput('');
  };

  // Todos os termos no mesmo eixo de tempo (a união dos períodos, em ordem)
  const timeline = useMemo(() => {
    const loaded = terms.map((t) => termStats[t]).filter(Boolean) as TermStats[];
    const periods = [...new Set(loaded.flatMap((s) => s.buckets.map((b) => b.period)))].sort();
    const series: Series[] = loaded.map((s, i) => {
      const byPeriod = new Map(s.buckets.map((b) => [b.period, b]));
      return {
        label: s.query,
        color: SERIES[i],
        values: periods.map((p) => {
          const b = byPeriod.get(p);
          return b ? (metric === 'mentions' ? b.mentions : b.videosWith) : 0;
        })
      };
    });
    return { periods, series, loaded };
  }, [termStats, terms, metric]);

  const primary = timeline.loaded[0];
  const moments = useMemo(() => {
    const all = timeline.loaded.flatMap((s, i) => s.moments.map((m) => ({ ...m, term: s.query, color: SERIES[i] })));
    const filtered = selectedPeriod ? all.filter((m) => m.period === selectedPeriod) : all;
    // Do mais recente para o mais antigo, inclusive dentro do mesmo vídeo (a última menção vem primeiro)
    return filtered.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.t - a.t);
  }, [timeline.loaded, selectedPeriod]);

  // Na medida "Vídeos", a lista também é por vídeo: uma linha por vídeo com todos os seus momentos
  const videoRows = useMemo(() => {
    const rows = new Map<string, { first: (typeof moments)[number]; times: number[]; mentions: number }>();
    for (const m of moments) {
      const key = `${m.term}|${m.videoId}`;
      const row = rows.get(key);
      if (row) {
        row.times.push(m.t);
        row.mentions += m.count ?? 1;
        if (m.t < row.first.t) row.first = m;
      } else rows.set(key, { first: m, times: [m.t], mentions: m.count ?? 1 });
    }
    return [...rows.values()].map((r) => ({ ...r, times: r.times.sort((a, b) => a - b) }));
  }, [moments]);
  const byVideo = metric === 'videos';
  const listLength = byVideo ? videoRows.length : moments.length;

  const datesPending = dates && dates.done < dates.total;
  const [showAllWords, setShowAllWords] = useState(false);
  const [paceByMonth, setPaceByMonth] = useState(false);

  // Ritmo de publicação: por ano (leitura rápida) ou por mês
  const pace = useMemo(() => {
    if (!overview) return null;
    if (paceByMonth) return overview.perMonth.map((r) => ({ period: r.period, videos: r.videos }));
    const years = new Map<string, number>();
    overview.perMonth.forEach((r) => years.set(r.period.slice(0, 4), (years.get(r.period.slice(0, 4)) ?? 0) + r.videos));
    return [...years.entries()].map(([period, videos]) => ({ period, videos }));
  }, [overview, paceByMonth]);

  // Sugestões para o estado vazio: termos marcantes do próprio canal
  const suggestions = useMemo(
    () => [...(words?.top ?? []).slice(0, 5).map((w) => w.term), ...(trend?.trending ?? []).slice(0, 3).map((w) => w.term)],
    [words, trend]
  );

  return (
    <div className="mx-auto w-full max-w-5xl space-y-12 px-4 py-8 sm:px-6">
      {/* Cabeçalho com o resumo numa linha */}
      <header>
        <h1 className="text-xl font-medium tracking-tight">Estatísticas</h1>
        {overview ? (
          <p className="mt-1.5 text-sm text-fg-3">
            {formatNumber(overview.indexedVideos)} vídeos · {formatNumber(Math.round(overview.hours))} horas de fala ·{' '}
            {formatNumber(overview.words)} palavras
            {overview.firstDate && (
              <>
                {' '}· de {formatPeriod(overview.firstDate.slice(0, 7))} a {formatPeriod(overview.lastDate!.slice(0, 7))}
              </>
            )}
          </p>
        ) : (
          <div className="mt-2.5 h-4 w-80 animate-pulse rounded bg-white/[0.05]" />
        )}
        {datesPending && (
          <p className="mt-3 flex items-center gap-2 text-xs text-fg-4">
            {dates!.running && <Spinner className="size-3" />}
            Buscando a data exata de cada vídeo ({formatNumber(dates!.done)} de {formatNumber(dates!.total)}). Até lá, as
            datas são aproximadas.
          </p>
        )}
      </header>

      {/* Principal: quando um termo foi dito */}
      <section>
        <h2 className="text-base font-medium">Quando foi dito?</h2>
        <p className="mt-1 text-sm text-fg-3">Digite uma palavra ou assunto para ver em que época e em quais vídeos ele aparece.</p>

        <form
          className="mt-4 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            addTerm(termInput);
          }}
        >
          {terms.map((t, i) => (
            <span key={t} className="flex h-10 items-center gap-2 rounded-xl bg-raised pr-1.5 pl-3 text-sm ring-1 ring-line-strong">
              {terms.length > 1 && <span className="h-0.5 w-3 rounded-full" style={{ background: SERIES[i] }} />}
              {t}
              <IconButton className="size-7" onClick={() => setTerms(terms.filter((x) => x !== t))} title={`Remover "${t}"`}>
                <X size={13} />
              </IconButton>
            </span>
          ))}
          <label className="flex h-10 min-w-56 flex-1 items-center gap-2.5 rounded-xl bg-surface px-3.5 ring-1 ring-line-strong focus-within:ring-fg/30">
            {terms.length ? <Plus size={15} className="text-fg-4" /> : <Search size={15} className="text-fg-4" />}
            <input
              value={termInput}
              onChange={(e) => setTermInput(e.target.value)}
              placeholder={terms.length ? 'Comparar com outro termo' : 'Ex.: panetone, Cacau Show, air fryer'}
              className="h-full flex-1 bg-transparent text-sm outline-none placeholder:text-fg-4"
            />
            {loadingTerms && <Spinner className="text-fg-3" />}
          </label>
        </form>

        {terms.length === 0 ? (
          suggestions.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs text-fg-4">Experimente</span>
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => addTerm(s)}
                  className="cursor-pointer rounded-full px-3 py-1 text-xs text-fg-3 ring-1 ring-line transition-colors hover:text-fg hover:ring-line-strong"
                >
                  {s}
                </button>
              ))}
            </div>
          )
        ) : (
          timeline.periods.length > 0 && (
            <div className={cx('mt-6 transition-opacity', loadingTerms && 'opacity-50')}>
              {/* Números principais do primeiro termo */}
              {primary && (
                <div className="grid gap-6 sm:grid-cols-3">
                  <MiniFact
                    label={terms.length > 1 ? `Menções de "${primary.query}"` : 'Menções'}
                    value={formatNumber(primary.total)}
                    sub={`em ${formatNumber(primary.videos)} vídeos`}
                  />
                  <MiniFact
                    label="Primeira vez"
                    value={formatDate(primary.first?.date ?? null)}
                    sub={primary.first?.title}
                    onClick={primary.first ? () => setVideo({ id: primary.first!.videoId, t: primary.first!.t, title: primary.first!.title }) : undefined}
                  />
                  <MiniFact
                    label="Última vez"
                    value={formatDate(primary.last?.date ?? null)}
                    sub={primary.last?.title}
                    onClick={primary.last ? () => setVideo({ id: primary.last!.videoId, t: primary.last!.t, title: primary.last!.title }) : undefined}
                  />
                </div>
              )}

              <ChartCard
                className="mt-6"
                title={metric === 'mentions' ? 'Menções por período' : 'Vídeos que citam, por período'}
                subtitle="Clique numa barra para ver só os momentos daquele período"
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Segmented
                      value={metric}
                      onChange={setMetric}
                      options={[
                        { value: 'mentions', label: 'Menções', hint: 'Quantas vezes foi dito' },
                        { value: 'videos', label: 'Vídeos', hint: 'Em quantos vídeos apareceu' }
                      ]}
                    />
                    <Segmented
                      value={granularity}
                      onChange={setGranularity}
                      options={[
                        { value: 'year', label: 'Ano' },
                        { value: 'month', label: 'Mês' }
                      ]}
                    />
                  </div>
                }
                table={{
                  head: ['Período', ...timeline.series.map((s) => s.label)],
                  rows: timeline.periods.map((p, i) => [formatPeriod(p), ...timeline.series.map((s) => s.values[i])])
                }}
              >
                {timeline.series.length > 1 && (
                  <div className="mb-3">
                    <Legend items={timeline.series.map((s) => ({ label: s.label, color: s.color }))} />
                  </div>
                )}
                <TimeChart
                  periods={timeline.periods}
                  series={timeline.series}
                  valueLabel={metric === 'mentions' ? 'menções' : 'vídeos'}
                  selected={selectedPeriod}
                  onSelect={setSelectedPeriod}
                />
              </ChartCard>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-fg-4">
                <Segmented
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'exact', label: 'Palavra exata', hint: 'Conta a palavra nas falas (sem ligar para acento ou plural)' },
                    { value: 'semantic', label: 'Assunto', hint: 'Trechos que falam do assunto, mesmo sem a palavra' }
                  ]}
                />
                <span>{mode === 'exact' ? 'Contando a palavra nas falas' : 'Contando trechos que falam do assunto'}</span>
              </div>

              {primary && primary.total > 0 && (
                <div className="mt-8">
                  <p className="mb-2 text-sm text-fg-2">Em que parte dos vídeos costuma aparecer</p>
                  <PositionStrip bins={primary.positions} color={SERIES[0]} />
                </div>
              )}

              {/* Momentos: todos, ou só os do período clicado no gráfico */}
              <div className="mt-8">
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <p className="text-sm text-fg-2">
                    {formatNumber(listLength)} {byVideo ? 'vídeos' : 'momentos'}
                    {selectedPeriod && <span className="text-fg-4"> em {formatPeriod(selectedPeriod)}</span>}
                  </p>
                  {selectedPeriod && (
                    <button type="button" onClick={() => setSelectedPeriod(null)} className="cursor-pointer text-xs text-fg-4 hover:text-fg">
                      Ver todos os períodos
                    </button>
                  )}
                </div>
                <ul className="divide-y divide-line">
                  {byVideo
                    ? videoRows.slice(0, visibleMoments).map(({ first: m, times, mentions }) => (
                        <li key={`${m.term}-${m.videoId}`} className="flex gap-4 py-3">
                          <span className="w-24 shrink-0 pt-0.5 text-xs text-fg-4">{formatDate(m.date)}</span>
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => setVideo({ id: m.videoId, t: m.t, title: m.title })}
                              className="flex max-w-full cursor-pointer items-center gap-2 text-left text-sm text-fg-2 hover:text-fg"
                            >
                              {terms.length > 1 && <span className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: m.color }} />}
                              <span className="truncate">{m.title}</span>
                            </button>
                            <p className="mt-1 line-clamp-1 text-xs leading-relaxed text-fg-3">
                              <MomentSnippet moment={m} />
                            </p>
                            {/* Todos os momentos do vídeo, em ordem: cada um abre o vídeo naquele ponto */}
                            <div className="mt-2 flex flex-wrap gap-1">
                              {times.slice(0, 12).map((t) => (
                                <button
                                  key={t}
                                  type="button"
                                  onClick={() => setVideo({ id: m.videoId, t, title: m.title })}
                                  className="cursor-pointer rounded bg-accent/10 px-1.5 font-mono text-[11px] text-accent tabular-nums transition-colors hover:bg-accent/20"
                                >
                                  {formatTimestamp(t)}
                                </button>
                              ))}
                              {times.length > 12 && <span className="px-1 text-[11px] text-fg-4">+{times.length - 12}</span>}
                            </div>
                          </div>
                          <span className="shrink-0 pt-0.5 text-xs text-fg-4 tabular-nums">
                            {mentions} {mentions === 1 ? 'menção' : 'menções'}
                          </span>
                        </li>
                      ))
                    : moments.slice(0, visibleMoments).map((m, i) => (
                        <li key={`${m.videoId}-${m.t}-${i}`}>
                          <button
                            type="button"
                            onClick={() => setVideo({ id: m.videoId, t: m.t, title: m.title })}
                            className="flex w-full cursor-pointer gap-4 py-3 text-left transition-colors hover:bg-white/[0.02]"
                          >
                            <span className="w-24 shrink-0 pt-0.5 text-xs text-fg-4">{formatDate(m.date)}</span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-2 text-sm">
                                {terms.length > 1 && <span className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: m.color }} />}
                                <span className="truncate text-fg-2">{m.title}</span>
                              </span>
                              <span className="mt-1 line-clamp-2 text-xs leading-relaxed text-fg-3">
                                <MomentSnippet moment={m} />
                              </span>
                            </span>
                            <span className="flex shrink-0 flex-col items-end gap-1">
                              <span className="rounded bg-accent/10 px-1.5 font-mono text-[11px] text-accent tabular-nums">
                                {formatTimestamp(m.t)}
                              </span>
                              {m.count && m.count > 1 && <span className="text-[10px] text-fg-4">{m.count}× seguidas</span>}
                            </span>
                          </button>
                        </li>
                      ))}
                </ul>
                {listLength > visibleMoments && (
                  <button
                    type="button"
                    onClick={() => setVisibleMoments((n) => n + 20)}
                    className="mt-2 w-full cursor-pointer rounded-lg py-2 text-xs text-fg-3 ring-1 ring-line hover:text-fg"
                  >
                    Mostrar mais ({formatNumber(listLength - visibleMoments)} restantes)
                  </button>
                )}
              </div>
            </div>
          )
        )}
      </section>

      {/* Palavras */}
      <section>
        <h2 className="text-base font-medium">Palavras</h2>
        <p className="mt-1 text-sm text-fg-3">Clique numa palavra para ver quando ela foi dita.</p>
        {/* Cada coluna usa as linhas da grade de fora (subgrid): cabeçalho e lista ficam alinhados
            mesmo quando o cabeçalho de "Em alta" quebra em duas linhas */}
        <div className="mt-5 grid gap-x-10 md:grid-cols-2">
          <div className="row-span-2 grid grid-rows-subgrid">
            <div className="mb-3 flex min-h-9 items-start">
              <h3 className="text-sm leading-9 text-fg-2">Mais faladas</h3>
            </div>
            <WordBars
              items={(words?.top ?? []).slice(0, showAllWords ? 30 : 10).map((w) => ({
                term: w.term,
                value: w.count,
                detail: `${formatNumber(w.videos)} vídeos`
              }))}
              onPick={addTerm}
              loading={!words}
            />
          </div>
          <div className="row-span-2 mt-10 grid grid-rows-subgrid md:mt-0">
            <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-2">
              <h3
                className="text-sm leading-9 text-fg-2"
                title={
                  trend
                    ? `Comparando ${trend.recentVideos} ${trend.recentVideos === 1 ? 'vídeo' : 'vídeos'} da janela com todos os anteriores`
                    : undefined
                }
              >
                Em alta <span className="text-fg-4">· cresceram {windowLabel(trendingDays)}</span>
              </h3>
              <div className="flex items-center gap-1.5">
                <Segmented
                  value={customDays !== null || !TRENDING_PRESETS.includes(trendingDays) ? 'outro' : String(trendingDays)}
                  onChange={(v) => {
                    if (v === 'outro') setCustomDays(String(trendingDays));
                    else {
                      setCustomDays(null);
                      setTrendingParam(v);
                    }
                  }}
                  options={[
                    { value: '7', label: '7d', hint: 'Última semana' },
                    { value: '30', label: '30d', hint: 'Último mês' },
                    { value: '90', label: '3m', hint: 'Últimos 3 meses' },
                    { value: '365', label: '1a', hint: 'Último ano' },
                    { value: 'outro', label: 'Outro', hint: 'Escolher o número de dias' }
                  ]}
                />
                {(customDays !== null || !TRENDING_PRESETS.includes(trendingDays)) && (
                  <form
                    className="flex h-8 items-center gap-1 rounded-lg bg-canvas pr-2 pl-2.5 ring-1 ring-line-strong focus-within:ring-fg/30"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const n = Math.round(Number(customDays));
                      if (n >= 1) setTrendingParam(String(Math.min(3650, n)));
                    }}
                  >
                    <input
                      autoFocus
                      inputMode="numeric"
                      value={customDays ?? String(trendingDays)}
                      onChange={(e) => setCustomDays(e.target.value.replace(/\D/g, ''))}
                      onBlur={() => {
                        const n = Math.round(Number(customDays));
                        if (n >= 1) setTrendingParam(String(Math.min(3650, n)));
                      }}
                      aria-label="Janela em dias"
                      className="w-10 bg-transparent text-right text-xs tabular-nums outline-none"
                    />
                    <span className="text-xs text-fg-4">dias</span>
                  </form>
                )}
              </div>
            </div>
            <div className={cx('transition-opacity', loadingTrend && trend && 'opacity-50')}>
              {trend && trend.recentVideos === 0 ? (
                <p className="py-4 text-xs text-fg-4">Nenhum vídeo publicado {windowLabel(trendingDays)}.</p>
              ) : trend && trend.trending.length === 0 ? (
                <p className="py-4 text-xs text-fg-4">
                  Nada cresceu de forma marcante {windowLabel(trendingDays)} ({trend.recentVideos}{' '}
                  {trend.recentVideos === 1 ? 'vídeo' : 'vídeos'}).
                </p>
              ) : (
                <>
                  <WordBars
                    items={(trend?.trending ?? []).slice(0, showAllWords ? 20 : 10).map((w) => ({
                      term: w.term,
                      value: w.growth,
                      display: `${w.growth}×`,
                      detail: `${formatNumber(w.recentCount)} vezes em ${w.recentVideos} ${w.recentVideos === 1 ? 'vídeo' : 'vídeos'} ${windowLabel(trendingDays)}, ${formatNumber(w.pastCount)} antes`
                    }))}
                    onPick={addTerm}
                    loading={!trend}
                    icon={<TrendingUp size={11} className="text-fg-4" />}
                  />
                </>
              )}
            </div>
          </div>
        </div>
        {words && (
          <button
            type="button"
            onClick={() => setShowAllWords(!showAllWords)}
            className="mt-3 cursor-pointer text-xs text-fg-4 hover:text-fg"
          >
            {showAllWords ? 'Mostrar menos' : 'Mostrar mais palavras'}
          </button>
        )}
      </section>

      {/* Temas ao longo do tempo */}
      <section ref={topicsRef}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-medium">Temas ao longo do tempo</h2>
            <p className="mt-1 text-sm text-fg-3">
              {topicsMode === 'passageiros'
                ? passingRank === 'peak'
                  ? 'Assuntos específicos que mais dominaram algum período.'
                  : passingRank === 'volume'
                    ? 'Os assuntos específicos mais falados e como subiram e desceram.'
                    : 'Assuntos específicos que marcaram uma época: fortes num período, raros no resto.'
                : 'Os maiores temas do canal e quanto de cada ano eles ocupam.'}
            </p>
          </div>
          <Segmented
            value={topicsMode}
            onChange={setTopicsMode}
            options={[
              { value: 'passageiros', label: 'Passageiros', hint: 'Assuntos de uma época' },
              { value: 'presentes', label: 'Mais presentes', hint: 'Os maiores temas do canal todo' }
            ]}
          />
        </div>

        {topicsMode === 'passageiros' ? (
          <ChartCard
            className="mt-5"
            title={passingTime === 'month' ? 'Parcela dos trechos de cada mês' : 'Parcela dos trechos de cada trimestre'}
            subtitle="Clique num assunto para ver quando foi dito"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Segmented
                  value={passingView}
                  onChange={setPassingView}
                  options={[
                    { value: 'curvas', label: 'Curvas', hint: 'Todos sobrepostos no mesmo eixo', icon: <ChartSpline size={14} /> },
                    { value: 'linha', label: 'Linha do tempo', hint: 'Período em que cada assunto esteve ativo', icon: <ChartGantt size={14} /> },
                    { value: 'calor', label: 'Mapa de calor', hint: 'Intensidade de cada assunto por período', icon: <Grid3x3 size={14} /> }
                  ]}
                />
                <Popover
                  trigger={({ open, toggle }) => (
                    <IconButton active={open} onClick={toggle} title="Ajustes: período, detalhe e quantidade">
                      <SlidersHorizontal size={15} />
                    </IconButton>
                  )}
                >
                  <div className="space-y-4">
                    <div>
                      <p className="mb-1.5 text-[11px] text-fg-4">Agrupar por</p>
                      <Segmented
                        className="w-full"
                        value={passingTime}
                        onChange={setPassingTime}
                        options={[
                          { value: 'quarter', label: 'Trimestre' },
                          { value: 'month', label: 'Mês', hint: 'Mostra o sobe e desce de assuntos sazonais (Páscoa, Natal…)' }
                        ]}
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-baseline justify-between text-[11px]">
                        <span className="text-fg-4">Detalhe</span>
                        <span className="font-mono text-fg-3 tabular-nums">{detailDraft ?? passing?.detail ?? passingDetail} assuntos</span>
                      </div>
                      {/* Arrastar só mostra o número; a busca acontece ao soltar */}
                      <Slider
                        min={10}
                        max={passing?.maxDetail ?? 150}
                        step={5}
                        value={detailDraft ?? Math.min(Number(passingDetail) || 100, passing?.maxDetail ?? 150)}
                        onValue={setDetailDraft}
                        onPointerUp={() => {
                          if (detailDraft !== null) setPassingDetail(String(detailDraft));
                          setDetailDraft(null);
                        }}
                        onKeyUp={() => {
                          if (detailDraft !== null) setPassingDetail(String(detailDraft));
                          setDetailDraft(null);
                        }}
                        aria-label="Nível de detalhe dos assuntos"
                      />
                      <p className="mt-1 flex justify-between text-[10px] text-fg-4">
                        <span>Amplos</span>
                        <span>Específicos</span>
                      </p>
                    </div>
                    <div>
                      <p className="mb-1.5 text-[11px] text-fg-4">Priorizar</p>
                      <Segmented
                        className="w-full"
                        value={passingRank}
                        onChange={setPassingRank}
                        options={[
                          { value: 'concentration', label: 'Concentrados', hint: 'Assuntos de uma época: pico muito acima da média' },
                          { value: 'peak', label: 'Picos', hint: 'Os que chegaram à maior parcela em algum período' },
                          { value: 'volume', label: 'Mais falados', hint: 'Os mais frequentes, para ver o sobe e desce' }
                        ]}
                      />
                    </div>
                    <div>
                      <p className="mb-1.5 text-[11px] text-fg-4">Quantos mostrar</p>
                      <Segmented
                        className="w-full"
                        value={passingCount}
                        onChange={setPassingCount}
                        options={[
                          { value: '10', label: '10' },
                          { value: '20', label: '20' },
                          { value: '30', label: '30' }
                        ]}
                      />
                    </div>
                  </div>
                </Popover>
              </div>
            }
            table={
              passing
                ? {
                    head: ['Assunto', 'Pico', 'Parcela no pico'],
                    rows: passing.series.map((sr) => [sr.keywords.join(' · '), formatPeriod(sr.peak), `${(sr.peakShare * 100).toFixed(1)}%`])
                  }
                : undefined
            }
          >
            {!passing ? (
              <div className="flex h-72 items-center justify-center text-sm text-fg-4">
                <Spinner className="mr-2" /> Procurando assuntos de cada época…
              </div>
            ) : passing.series.length === 0 ? (
              <p className="py-10 text-center text-sm text-fg-4">Nenhum assunto ficou concentrado numa época.</p>
            ) : (
              <div className={cx('transition-opacity', loadingPassing && 'opacity-50')}>
                {(() => {
                  const series = passing.series.map((sr) => ({ label: sr.keywords.join(' · '), values: sr.values, peak: sr.peak }));
                  if (passingView === 'linha') return <BurstTimeline periods={passing.periods} series={series} onPick={pickTopic} />;
                  if (passingView === 'calor') return <Heatmap periods={passing.periods} series={series} onPick={pickTopic} />;
                  return <BurstOverlay periods={passing.periods} series={series} onPick={pickTopic} />;
                })()}
              </div>
            )}
          </ChartCard>
        ) : (
          topicsTime &&
          topicsTime.rows.length > 1 && (
            <ChartCard
              className="mt-5"
              title="Parcela de cada tema por ano"
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  <Segmented
                    value={presentView}
                    onChange={setPresentView}
                    options={[
                      { value: 'empilhado', label: 'Empilhado', hint: 'Somam 100% em cada ano', icon: <ChartArea size={14} /> },
                      { value: 'linhas', label: 'Linhas', hint: 'Cada tema como uma linha', icon: <ChartLine size={14} /> },
                      { value: 'calor', label: 'Mapa de calor', hint: 'Intensidade de cada tema por ano', icon: <Grid3x3 size={14} /> }
                    ]}
                  />
                  <Segmented
                    value={topicsK}
                    onChange={setTopicsK}
                    options={[
                      { value: '6', label: '6 temas' },
                      { value: '8', label: '8' },
                      { value: '12', label: '12' }
                    ]}
                  />
                </div>
              }
              table={{
                head: ['Ano', ...topicsTime.series.map((sr) => sr.keywords.join(' · ')), 'Outros'],
                rows: topicsTime.rows.map((r) => [
                  formatPeriod(r.period),
                  ...r.shares.map((v) => `${Math.round(v * 100)}%`),
                  `${Math.round(r.other * 100)}%`
                ])
              }}
            >
              {presentView === 'calor' ? (
                <Heatmap
                  periods={topicsTime.rows.map((r) => r.period)}
                  normalize="all"
                  onPick={pickTopic}
                  series={topicsTime.series.map((sr, i) => ({
                    label: sr.keywords.join(' · '),
                    values: topicsTime.rows.map((r) => r.shares[i] ?? 0),
                    peak: null
                  }))}
                />
              ) : (
                <>
                  <div className="mb-4">
                    <Legend
                      shape={presentView === 'linhas' ? 'line' : 'rect'}
                      items={[
                        ...topicsTime.series.map((sr, i) => ({ label: sr.keywords.join(' · '), color: SERIES[i] })),
                        ...(presentView === 'empilhado' ? [{ label: 'Outros', color: '#52525b' }] : [])
                      ]}
                    />
                  </div>
                  {presentView === 'linhas' ? (
                    <TimeChart
                      periods={topicsTime.rows.map((r) => r.period)}
                      series={topicsTime.series.map((sr, i) => ({
                        label: sr.keywords.join(' · '),
                        color: SERIES[i],
                        values: topicsTime.rows.map((r) => Math.round((r.shares[i] ?? 0) * 1000) / 10)
                      }))}
                      valueLabel="% dos trechos"
                      formatValue={(v) => `${v}%`}
                      height={240}
                    />
                  ) : (
                    <ShareChart rows={topicsTime.rows} labels={topicsTime.series.map((sr) => sr.keywords.join(' · '))} />
                  )}
                </>
              )}
            </ChartCard>
          )
        )}
      </section>

      {/* Ritmo do canal */}
      {pace && pace.length > 1 && (
        <section>
          <h2 className="text-base font-medium">Ritmo de publicação</h2>
          <p className="mt-1 text-sm text-fg-3">
            {overview && `${overview.avgMinutes} minutos por vídeo, em média`}
            {overview && overview.whisperVideos > 0 && ` · ${overview.whisperVideos} vídeos sem legenda foram transcritos do áudio`}
          </p>
          <ChartCard
            className="mt-5"
            title={paceByMonth ? 'Vídeos publicados por mês' : 'Vídeos publicados por ano'}
            actions={
              <Segmented
                value={paceByMonth ? 'month' : 'year'}
                onChange={(v) => setPaceByMonth(v === 'month')}
                options={[
                  { value: 'year', label: 'Ano' },
                  { value: 'month', label: 'Mês' }
                ]}
              />
            }
            table={{ head: ['Período', 'Vídeos'], rows: pace.map((r) => [formatPeriod(r.period), r.videos]) }}
          >
            <TimeChart
              periods={pace.map((r) => r.period)}
              series={[{ label: 'Vídeos', color: SERIES[0], values: pace.map((r) => r.videos) }]}
              valueLabel="vídeos"
              height={170}
            />
          </ChartCard>
        </section>
      )}

      {video && (
        <Modal onClose={() => setVideo(null)} className="max-w-4xl overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1 truncate text-sm text-fg-2">{video.title}</span>
            <a
              href={`https://youtu.be/${video.id}?t=${Math.floor(video.t)}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Abrir no YouTube"
              className="inline-flex size-8 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
            >
              <ExternalLink size={14} />
            </a>
            <IconButton onClick={() => setVideo(null)} title="Fechar (Esc)">
              <X size={15} />
            </IconButton>
          </div>
          <div className="aspect-video bg-black">
            <iframe
              className="size-full"
              src={`https://www.youtube.com/embed/${video.id}?autoplay=1&start=${Math.floor(video.t)}`}
              title={video.title}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
        </Modal>
      )}
    </div>
  );
};

const MiniFact: React.FC<{ label: string; value: string; sub?: string; term?: string; onClick?: () => void }> = ({
  label,
  value,
  sub,
  term,
  onClick
}) => {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cx('min-w-0 text-left', onClick && 'group cursor-pointer')}
    >
      <p className="text-[11px] text-fg-4">
        {label}
        {term && <> · {term}</>}
      </p>
      <p className="mt-1 text-2xl font-semibold tracking-tight text-fg">{value}</p>
      {sub && <p className="mt-0.5 line-clamp-2 text-[11px] text-fg-4 group-hover:text-fg-2">{sub}</p>}
    </Tag>
  );
};

/** Barras horizontais (termo + valor), clicáveis para buscar o termo no tempo */
const WordBars: React.FC<{
  items: Array<{ term: string; value: number; display?: string; detail?: string }>;
  onPick: (term: string) => void;
  loading: boolean;
  icon?: React.ReactNode;
}> = ({ items, onPick, loading, icon }) => {
  if (loading)
    return (
      <div className="space-y-2">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="h-5 animate-pulse rounded bg-white/[0.04]" style={{ width: `${90 - i * 8}%` }} />
        ))}
      </div>
    );
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <ol className="space-y-0.5">
      {items.slice(0, 20).map((item) => (
        <li key={item.term}>
          <button
            type="button"
            onClick={() => onPick(item.term)}
            title={item.detail}
            className="group grid w-full cursor-pointer grid-cols-[8rem_1fr_3.5rem] items-center gap-3 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-white/[0.04]"
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate text-xs text-fg-2 group-hover:text-fg">
              {icon}
              {item.term}
            </span>
            <span className="h-2 overflow-hidden rounded-r-sm">
              <span className="block h-full rounded-r-sm" style={{ width: `${(item.value / max) * 100}%`, background: SERIES[0] }} />
            </span>
            <span className="text-right font-mono text-[11px] text-fg-3 tabular-nums">{item.display ?? formatNumber(item.value)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
};

/** Trecho do momento com a palavra marcada (posição exata no modo palavra; por raiz no modo assunto) */
const MomentSnippet: React.FC<{ moment: Moment & { term: string } }> = ({ moment: m }) =>
  m.match ? (
    <>
      {m.snippet.slice(0, m.match[0])}
      <mark className="rounded-sm bg-accent/20 px-0.5 text-fg">{m.snippet.slice(m.match[0], m.match[1])}</mark>
      {m.snippet.slice(m.match[1])}
    </>
  ) : (
    <Highlight text={m.snippet} query={m.term} />
  );
