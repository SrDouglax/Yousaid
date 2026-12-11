import React, { useDeferredValue, useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ArrowLeft,
  Cloudy,
  Dices,
  ExternalLink,
  Pause,
  Play,
  Rotate3d,
  Route,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  SquareDashedMousePointer,
  Tv,
  Waypoints,
  X
} from 'lucide-react';
import { Rag3DCanvas, Point3DData, Match3DData, ColorMode, DEFAULT_FOG_STYLE, type FogStyle } from './Rag3DCanvas.js';
import { AutoHeight, Button, Highlight, IconButton, Modal, Morph, MorphImage, Segmented, Spinner, cx, formatTimestamp } from './ui.js';
import { useUrlState } from '../url-state.js';
import { useSuggestions } from '../use-suggestions.js';
import { buildTopicCut, type TopicTree } from '../topic-tree.js';
import {
  SPACE_ACTIONS,
  actionsFor,
  formatTimeAgo,
  runSpaceAction,
  type ActionId,
  type ActionDef,
  type ActionResult,
  type WalkStep
} from '../space-actions.js';
import { SpaceActionsMenu } from './SpaceActionsMenu.js';
import { MobileSheet, type SheetSnap } from './MobileSheet.js';
import { useIsMobile, useMediaQuery } from '../use-media.js';
import { SpaceSelectionPanel } from './SpaceSelectionPanel.js';
import { TOUR_SPEEDS, TrajectoryPlayer } from './TrajectoryPlayer.js';
import { VideoMetaDetails, prefetchVideoInfo } from './VideoMetaDetails.js';
import {
  LAYOUT_KINDS,
  gridKind,
  type LayoutGrid,
  PERIODS,
  PERIOD_MIN_RECENCY,
  SETTINGS_TABS,
  SpaceSettingsPanel,
  type LayoutKind
} from './SpaceSettingsPanel.js';

const LABEL_MODES = ['none', 'main', 'all'] as const;
const rgb = (c: [number, number, number]) => `rgb(${c.map((v) => Math.round(v * 255)).join(' ')})`;

interface Rag3DVisualizerProps {
  channelHandle: string;
  onSelectVideo?: (videoId: string, seconds: number) => void;
}

const TOP_K_OPTIONS = ['4', '6', '10', '16'] as const;
const COLOR_MODES: readonly ColorMode[] = ['recent', 'topic', 'video', 'cluster'];
const LEVELS = ['trechos', 'videos'] as const;
const DEFAULT_TOPICS = 8;
const MAX_TOPICS = 60;
// Um salto entre trechos seguidos maior que média + 1,5 desvio marca mudança de assunto
const JUMP_SIGMA = 1.5;
// Passeio no nível de vídeos (sem duração de fala): tempo de um vídeo ao seguinte em 1×
const VIDEO_STEP_MS = 30000;
// No nível de vídeos, "assistir em sequência" toca o começo de cada vídeo
const VIDEO_CLIP_SECONDS = 45;


export const Rag3DVisualizer: React.FC<Rag3DVisualizerProps> = ({
  channelHandle,
  onSelectVideo
}) => {
  const [points, setPoints] = useState<Point3DData[]>([]);
  const [loadingPoints, setLoadingPoints] = useState(true);
  const [query, setQuery] = useState('');
  const [topKParam, setTopKParam] = useUrlState('k', '6', { allowed: TOP_K_OPTIONS });
  const topK = Number(topKParam);
  const setTopK = (k: number) => setTopKParam(String(k) as (typeof TOP_K_OPTIONS)[number]);
  const [searching, setSearching] = useState(false);
  const [query3D, setQuery3D] = useState<[number, number, number] | null>(null);
  const [centroid3D, setCentroid3D] = useState<[number, number, number] | null>(null);
  const [matches, setMatches] = useState<Match3DData[]>([]);
  const [spatialMatches, setSpatialMatches] = useState<Match3DData[]>([]);
  // Nuvem da busca: relevância (0–1) dos ~400 trechos (ou ~120 vídeos) mais ligados à pergunta
  const [searchCloud, setSearchCloud] = useState<{ query: string; weights: Map<string, number> } | null>(null);
  const [targetMode, setTargetMode] = useState<'centroid' | 'spatial' | 'raw'>('centroid');
  const [colorMode, setColorMode] = useUrlState<ColorMode>('cores', 'recent', { allowed: COLOR_MODES });
  const [autoRotate, setAutoRotate] = useState(false);
  const [hoveredPoint, setHoveredPoint] = useState<Point3DData | null>(null);
  const [mousePos, setMousePos] = useState<{ x: number; y: number } | null>(null);
  const [selectedPoint, setSelectedPoint] = useState<(Point3DData & { score?: number; distance3D?: number }) | null>(null);
  const [activeVideo, setActiveVideo] = useState<{ videoId: string; startSeconds: number; title: string } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const quickTopics = useSuggestions(channelHandle)?.topics ?? [];
  const [searchStats, setSearchStats] = useState<{ embedMs: number; searchMs: number } | null>(null);

  const [loadingSpace, setLoadingSpace] = useState(false);
  // Nível do espaço: um ponto por trecho ou um ponto por vídeo (média dos trechos)
  const [level, setLevel] = useUrlState('nivel', 'trechos', { allowed: LEVELS });
  const byVideo = level === 'videos';
  const [loadError, setLoadError] = useState(false);
  const [emptySpace, setEmptySpace] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [webglError, setWebglError] = useState(false);
  const [canvasKey, setCanvasKey] = useState(0);

  // Configurações da visualização (todas na URL, como o resto da tela)
  const [settingsTab, setSettingsTab] = useUrlState('painel', 'layout', { allowed: SETTINGS_TABS });
  const [layoutParam, setLayout] = useUrlState<LayoutKind>('layout', 'semantico', { allowed: LAYOUT_KINDS });
  const layout: LayoutKind = layoutParam;
  // Ajuste manual: posição contínua na grade vizinhança × compactação (só vale com layout "ajuste")
  const [vizParam, setViz] = useUrlState<string>('viz', '1');
  const [compParam, setComp] = useUrlState<string>('comp', '2');
  const tuning = { n: Math.max(0, Number(vizParam) || 0), d: Math.max(0, Number(compParam) || 0) };
  // O slider atualiza na hora; o mapa segue um pouco atrás, sem travar o arrasto
  const deferredTuning = useDeferredValue(tuning.n + ':' + tuning.d);
  const layoutKindParam = layout;

  const [period, setPeriod] = useUrlState('periodo', 'todos', { allowed: PERIODS });
  const [pointScaleParam, setPointScale] = useUrlState<string>('ponto', '100');
  const pointScale = Math.min(3, Math.max(0.4, Number(pointScaleParam) / 100 || 1));
  const [gridParam, setGrid] = useUrlState<string>('grade', '1');
  const [rotateParam, setRotateSpeed] = useUrlState<string>('giro', '9');
  const rotateSpeed = Math.min(4, Math.max(0.2, Number(rotateParam) / 10 || 0.9));

  // Névoa de temas e granularidade (os temas também servem ao modo de cor "Tema", mesmo sem névoa)
  const [fogParam, setFogParam] = useUrlState<string>('nevoa', '0');
  const fogOn = fogParam === '1';
  const [topicsParam, setTopicsParam] = useUrlState<string>('temas', String(DEFAULT_TOPICS));
  const topicCount = Math.min(MAX_TOPICS, Math.max(2, Number(topicsParam) || DEFAULT_TOPICS));
  const topicsNeeded = fogOn || colorMode === 'topic';
  const [topicTree, setTopicTree] = useState<TopicTree | null>(null);
  const [loadingTopics, setLoadingTopics] = useState(false);

  const [fogIntensity, setFogIntensity] = useUrlState<string>('intensidade', '100');
  const [fogSpread, setFogSpread] = useUrlState<string>('espalhar', String(DEFAULT_FOG_STYLE.spread));
  const [fogLabels, setFogLabels] = useUrlState<FogStyle['labels']>('rotulos', 'main', { allowed: LABEL_MODES });
  const fogStyle: FogStyle = useMemo(
    () => ({
      intensity: Math.min(2.5, Math.max(0.2, Number(fogIntensity) / 100 || 1)),
      spread: Math.min(40, Math.max(6, Number(fogSpread) || DEFAULT_FOG_STYLE.spread)),
      labels: fogLabels
    }),
    [fogIntensity, fogSpread, fogLabels]
  );
  const toggleFog = (on: boolean) => setFogParam(on ? '1' : '0');
  // Tema isolado guardado pelo nó da árvore: sobrevive a mudanças de granularidade enquanto o nó existir no corte
  const [focusNodeId, setFocusNodeId] = useState<number | null>(null);

  // Trajetória: trechos do vídeo selecionado em ordem de tempo
  const [trajectoryVideoId, setTrajectoryVideoId] = useState<string | null>(null);
  const [focusPoint, setFocusPoint] = useState<Point3DData | null>(null);

  // Ações: cada uma gera um trajeto de trechos (walk) ou abre a trajetória de um vídeo
  const [showActions, setShowActions] = useState(false);
  // Celular: os painéis viram uma gaveta embaixo e os controles descem para perto do polegar
  const isMobile = useIsMobile();
  const canHover = useMediaQuery('(hover: hover)');
  const [sheetHeights, setSheetHeights] = useState<Record<string, number>>({});
  const sheetH = Math.max(0, ...Object.values(sheetHeights));
  const sheetHeight = (id: string) => (px: number) => setSheetHeights((h) => (h[id] === px ? h : { ...h, [id]: px }));
  const rootRef = useRef<HTMLDivElement>(null);
  // O espaço ocupa a tela exata: a página não rola por trás (no celular arrastava tudo e sobrava uma faixa vazia)
  useEffect(() => {
    const html = document.documentElement;
    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    return () => {
      html.style.overflow = '';
      html.style.overscrollBehavior = '';
    };
  }, []);
  const [actionBusy, setActionBusy] = useState<ActionId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [walk, setWalk] = useState<ActionResult | null>(null);
  // Última ação rodada: o "de novo" repete com a próxima variação
  const [lastAction, setLastAction] = useState<{
    id: ActionId;
    label: string;
    description: string;
    kind: ActionDef['kind'];
    title: string;
    detail?: string;
    extra?: { from?: string; to?: string };
    fixed?: boolean;
    /** A ação abriu o card deste ponto (nível de vídeos) */
    selectId?: string;
  } | null>(null);
  const [tourSize, setTourSize] = useState(5);
  const [touring, setTouring] = useState(false);
  const [cameraTarget, setCameraTarget] = useState<Point3DData | null>(null);
  const [playlistIndex, setPlaylistIndex] = useState<number | null>(null);
  // Modo seleção: arrastar marca uma área; os pontos dentro dela acendem e o painel resume o que tem ali
  const [selectMode, setSelectMode] = useState(false);
  const [selection, setSelection] = useState<Point3DData[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    setEmptySpace(false);

    // Tenta algumas vezes: a API pode estar reiniciando
    const load = async () => {
      for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
        try {
          const channel = encodeURIComponent(channelHandle);
          const res = await fetch(
            byVideo ? `/api/rag/3d-videos?channel=${channel}` : `/api/rag/3d-space?channel=${channel}`
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!Array.isArray(data.points)) throw new Error('resposta inválida');
          if (!cancelled) {
            setPoints(data.points);
            setEmptySpace(data.points.length === 0);
          }
          return true;
        } catch {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      return false;
    };

    load().then((ok) => {
      if (cancelled) return;
      if (!ok) setLoadError(true);
      setLoadingPoints(false);
      setLoadingSpace(false);
    });
    return () => {
      cancelled = true;
    };
  }, [channelHandle, reloadKey, level]);

  useEffect(() => {
    setTopicTree(null);
    setTrajectoryVideoId(null);
    setFocusNodeId(null);
    setWalk(null);
    setLastAction(null);
    setSelection(null);
  }, [channelHandle]);

  // Layouts alternativos: coordenadas por trecho, buscadas uma vez por canal e tipo
  const [layoutCoords, setLayoutCoords] = useState<Record<string, Map<string, [number, number, number]>>>({});
  const [loadingLayout, setLoadingLayout] = useState<LayoutKind | null>(null);
  const layoutKey = `${channelHandle}:${level}:${layoutKindParam}`;
  useEffect(() => {
    if (layout === 'semantico' || layout === 'ajuste' || layoutCoords[layoutKey]) return;
    let cancelled = false;
    setLoadingLayout(layout);
    fetch(`/api/rag/3d-layout?${new URLSearchParams({ channel: channelHandle, kind: layoutKindParam, level })}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ids: string[]; coords: number[] } | null) => {
        if (cancelled || !data?.ids) return;
        const map = new Map<string, [number, number, number]>();
        data.ids.forEach((id, i) => map.set(id, [data.coords[i * 3], data.coords[i * 3 + 1], data.coords[i * 3 + 2]]));
        setLayoutCoords((prev) => ({ ...prev, [layoutKey]: map }));
      })
      .catch(() => {})
      .finally(() => !cancelled && setLoadingLayout(null));
    return () => {
      cancelled = true;
    };
  }, [layout, layoutKey, layoutKindParam, channelHandle, layoutCoords, level]);

  // Ajuste manual: acompanha a grade pré-calculada e baixa cada combinação assim que fica pronta
  const [layoutGrid, setLayoutGrid] = useState<LayoutGrid | null>(null);
  useEffect(() => {
    if (layout !== 'ajuste') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = () =>
      fetch(`/api/rag/3d-layout-grid?${new URLSearchParams({ channel: channelHandle, level })}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((grid: LayoutGrid | null) => {
          if (cancelled || !grid) return;
          setLayoutGrid(grid);
          if (grid.ready.length < grid.total) timer = setTimeout(poll, 3000);
        })
        .catch(() => !cancelled && (timer = setTimeout(poll, 5000)));
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [layout, channelHandle, level]);

  const gridLoading = useRef(new Set<string>());
  useEffect(() => {
    if (layout !== 'ajuste' || !layoutGrid) return;
    for (const kind of layoutGrid.ready) {
      const key = `${channelHandle}:${level}:${kind}`;
      if (layoutCoords[key] || gridLoading.current.has(key)) continue;
      gridLoading.current.add(key);
      fetch(`/api/rag/3d-layout?${new URLSearchParams({ channel: channelHandle, kind, level })}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { ids: string[]; coords: number[] } | null) => {
          if (!data?.ids) return;
          const map = new Map<string, [number, number, number]>();
          data.ids.forEach((id, i) => map.set(id, [data.coords[i * 3], data.coords[i * 3 + 1], data.coords[i * 3 + 2]]));
          setLayoutCoords((prev) => ({ ...prev, [key]: map }));
        })
        .catch(() => {})
        .finally(() => gridLoading.current.delete(key));
    }
  }, [layout, layoutGrid, channelHandle, level, layoutCoords]);

  /** Mistura as até 4 combinações vizinhas da posição do slider (bilinear), usando só as já carregadas */
  const blendedCoords = useMemo(() => {
    if (layout !== 'ajuste' || !layoutGrid) return null;
    const [n, d] = deferredTuning.split(':').map(Number);
    const mapAt = (i: number, j: number) =>
      layoutCoords[`${channelHandle}:${level}:${gridKind(layoutGrid.neighbors[i], layoutGrid.minDists[j])}`];
    const maxI = layoutGrid.neighbors.length - 1;
    const maxJ = layoutGrid.minDists.length - 1;
    const i0 = Math.min(maxI, Math.floor(n));
    const j0 = Math.min(maxJ, Math.floor(d));
    const ti = Math.min(1, n - i0);
    const tj = Math.min(1, d - j0);
    let corners = [
      { map: mapAt(i0, j0), w: (1 - ti) * (1 - tj) },
      { map: mapAt(Math.min(maxI, i0 + 1), j0), w: ti * (1 - tj) },
      { map: mapAt(i0, Math.min(maxJ, j0 + 1)), w: (1 - ti) * tj },
      { map: mapAt(Math.min(maxI, i0 + 1), Math.min(maxJ, j0 + 1)), w: ti * tj }
    ].filter((c) => c.map && c.w > 0.001);
    if (corners.length === 0) {
      // Vizinhas ainda não prontas: usa a combinação pronta mais perto da posição do slider
      let best: { map: Map<string, [number, number, number]>; dist: number } | null = null;
      for (let i = 0; i <= maxI; i++) {
        for (let j = 0; j <= maxJ; j++) {
          const map = mapAt(i, j);
          const dist = Math.hypot(i - n, j - d);
          if (map && (!best || dist < best.dist)) best = { map, dist };
        }
      }
      if (!best) return null;
      corners = [{ map: best.map, w: 1 }];
    }
    const out = new Map<string, [number, number, number]>();
    for (const [id, first] of corners[0].map!) {
      let x = 0;
      let y = 0;
      let z = 0;
      let wsum = 0;
      for (const c of corners) {
        const p = c === corners[0] ? first : c.map!.get(id);
        if (!p) continue;
        x += p[0] * c.w;
        y += p[1] * c.w;
        z += p[2] * c.w;
        wsum += c.w;
      }
      if (wsum > 0) out.set(id, [x / wsum, y / wsum, z / wsum]);
    }
    return out;
  }, [layout, layoutGrid, deferredTuning, layoutCoords, channelHandle, level]);

  // Enquanto o layout novo calcula, os pontos ficam onde estavam; quando chega, viajam até lá
  const lastCoordsRef = useRef<Map<string, [number, number, number]> | null>(null);
  const coordsMap =
    layout === 'semantico'
      ? null
      : layout === 'ajuste'
        ? blendedCoords ?? lastCoordsRef.current
        : layoutCoords[layoutKey] ?? lastCoordsRef.current;
  lastCoordsRef.current = coordsMap;
  const displayPoints = useMemo(() => {
    if (!coordsMap) return points;
    return points.map((p) => {
      const c = coordsMap.get(p.id);
      return c ? { ...p, x: c[0], y: c[1], z: c[2] } : p;
    });
  }, [points, coordsMap]);
  const pointById = useMemo(() => new Map(displayPoints.map((p) => [p.id, p])), [displayPoints]);

  useEffect(() => {
    if (!topicsNeeded || topicTree) return;
    let cancelled = false;
    setLoadingTopics(true);
    fetch(`/api/rag/3d-topics?channel=${encodeURIComponent(channelHandle)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((tree) => {
        if (!cancelled && tree?.nodes?.length) setTopicTree(tree);
      })
      .catch(() => {})
      .finally(() => !cancelled && setLoadingTopics(false));
    return () => {
      cancelled = true;
    };
  }, [topicsNeeded, topicTree, channelHandle]);

  // As ações de tema precisam da árvore mesmo com a névoa e as cores de tema desligadas
  const topicTreeRef = useRef<TopicTree | null>(null);
  topicTreeRef.current = topicTree;
  const ensureTopicTree = async () => {
    if (topicTreeRef.current) return topicTreeRef.current;
    const res = await fetch(`/api/rag/3d-topics?channel=${encodeURIComponent(channelHandle)}`);
    const tree = res.ok ? await res.json() : null;
    if (!tree?.nodes?.length) return null;
    setTopicTree(tree);
    return tree as TopicTree;
  };
  useEffect(() => {
    if (showActions) ensureTopicTree().catch(() => {});
  }, [showActions, channelHandle]);

  const maxTopics = Math.min(MAX_TOPICS, topicTree?.leaves ?? MAX_TOPICS);
  const topicCut = useMemo(
    () =>
      topicsNeeded && topicTree && displayPoints.length
        ? buildTopicCut(topicTree, Math.min(topicCount, maxTopics), displayPoints)
        : null,
    [topicsNeeded, topicTree, topicCount, maxTopics, displayPoints]
  );
  const focusTopic = useMemo(() => {
    if (!topicCut || focusNodeId === null) return null;
    const idx = topicCut.clusters.findIndex((c) => c.node.id === focusNodeId);
    return idx >= 0 ? idx : null;
  }, [topicCut, focusNodeId]);

  const topicIndexOf = useMemo(() => {
    const map = new Map<string, number>();
    if (topicCut) displayPoints.forEach((p, i) => map.set(p.id, topicCut.clusterOfPoint[i]));
    return map;
  }, [topicCut, displayPoints]);

  const trajectory = useMemo(() => {
    if (!trajectoryVideoId || byVideo) return null;
    const list = displayPoints
      .filter((p) => p.videoId === trajectoryVideoId)
      .sort((a, b) => a.startSeconds - b.startSeconds);
    return list.length ? list : null;
  }, [trajectoryVideoId, displayPoints, byVideo]);

  // Marca na lista onde o vídeo muda de assunto: salto grande no espaço ou troca de tema
  const trajectorySteps = useMemo(() => {
    if (!trajectory) return [];
    const gaps = trajectory.map((p, i) => {
      if (i === 0) return 0;
      const q = trajectory[i - 1];
      return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    });
    const inner = gaps.slice(1);
    const mean = inner.reduce((a, b) => a + b, 0) / Math.max(1, inner.length);
    const std = Math.sqrt(inner.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, inner.length));
    return trajectory.map((p, i) => {
      const topic = topicCut ? topicIndexOf.get(p.id) ?? -1 : -1;
      const prevTopic = i > 0 && topicCut ? topicIndexOf.get(trajectory[i - 1].id) ?? -1 : -1;
      return {
        point: p,
        jump: i > 0 && inner.length > 2 && gaps[i] > mean + JUMP_SIGMA * std,
        topic: topic >= 0 && (i === 0 || topic !== prevTopic) ? topicCut!.clusters[topic] : null
      };
    });
  }, [trajectory, topicCut, topicIndexOf]);

  const walkSteps = useMemo(() => {
    const steps = walk?.steps?.flatMap((s) => {
      const point = pointById.get(s.id);
      return point ? [{ ...s, point }] : [];
    });
    return steps && steps.length > 1 ? steps : null;
  }, [walk, pointById]);
  // Descoberta: grupos acesos no mapa (sem linha) e os itens de exemplo para ler
  const fact = walk?.highlight?.length ? walk : null;
  const highlightColors = useMemo(() => {
    // A seleção acende em vermelho, mas sai de cena enquanto uma trajetória aberta a partir dela é mostrada
    if (selection && !walk && !trajectoryVideoId) {
      return new Map<string, [number, number, number]>(selection.map((p) => [p.id, [1, 0.3, 0.31]]));
    }
    if (!fact?.highlight) return null;
    const map = new Map<string, [number, number, number]>();
    for (const g of fact.highlight) for (const hid of g.ids) map.set(hid, g.color);
    return map;
  }, [fact, selection, walk, trajectoryVideoId]);
  const factExamples = useMemo(
    () => fact?.examples?.flatMap((s) => (pointById.get(s.id) ? [{ ...s, point: pointById.get(s.id)! }] : [])) ?? [],
    [fact, pointById]
  );

  // O que está desenhado como linha: o trajeto de uma ação ou a trajetória de um vídeo
  const route = useMemo(() => walkSteps?.map((s) => s.point) ?? trajectory, [walkSteps, trajectory]);

  // Trecho aberto na lista da trajetória: rola até ele (ex.: quando foi clicado no 3D)
  const trajectoryListRef = useRef<HTMLOListElement | null>(null);
  useEffect(() => {
    trajectoryListRef.current?.scrollTo({ top: 0 });
  }, [walk, trajectoryVideoId]);
  useEffect(() => {
    if (!route || !selectedPoint) return;
    const list = trajectoryListRef.current;
    const row = list?.querySelector(`[data-step="${CSS.escape(selectedPoint.id)}"]`)?.closest('li');
    if (!list || !row) return;
    // Só rola se o trecho não couber inteiro na vista, e sempre alinhando pelo começo (timestamp à mostra)
    const box = list.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) row.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [selectedPoint?.id, route]);

  const abortRef = useRef<AbortController | null>(null);
  const lastSearchKeyRef = useRef('');

  const clearResults = () => {
    abortRef.current?.abort();
    lastSearchKeyRef.current = '';
    setSearching(false);
    setQuery3D(null);
    setCentroid3D(null);
    setMatches([]);
    setSpatialMatches([]);
    setSearchCloud(null);
    setSearchStats(null);
    setSelectedPoint(null);
  };

  const handleSearch = async (searchQuery: string) => {
    const q = searchQuery.trim();
    if (!q) return;

    const key = `${q}|${topK}|${level}`;
    if (key === lastSearchKeyRef.current) return;
    lastSearchKeyRef.current = key;

    // Só a busca mais recente importa: cancela a anterior ainda em voo
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setSearching(true);
    setAutoRotate(false);
    closeSheetsForResults();
    setSelectedPoint(null);
    setTrajectoryVideoId(null);
    exitRoute();
    setSelection(null);

    try {
      const res = await fetch(byVideo ? '/api/rag/3d-videos/search' : '/api/rag/3d-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: channelHandle, query: q, topK }),
        signal: controller.signal
      });
      const data = await res.json();
      if (data.query3D) {
        setQuery3D(data.query3D);
        setCentroid3D(data.centroid3D || null);
        setMatches(data.matches || []);
        setSpatialMatches(data.spatialMatches || []);
        setSearchCloud(Array.isArray(data.cloud) ? { query: q, weights: new Map(data.cloud) } : null);
        setSearchStats({
          embedMs: data.embedLatencyMs || 0,
          searchMs: data.searchLatencyMs || 0
        });
      }
    } catch (err: any) {
      if (err.name !== 'AbortError') lastSearchKeyRef.current = '';
    } finally {
      if (abortRef.current === controller) setSearching(false);
    }
  };

  // Busca enquanto digita (debounce); limpar o campo volta ao espaço neutro
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      clearResults();
      return;
    }
    if (q.length < 3) return;
    const timer = setTimeout(() => handleSearch(q), 300);
    return () => clearTimeout(timer);
  }, [query, topK, level]);

  const closeSheetsForResults = () => {
    if (!isMobile) return;
    setShowSettings(false);
    setShowActions(false);
  };

  const handlePointClick = (p: Point3DData) => {
    // Com uma trajetória aberta, só os trechos dela respondem ao clique (evita trocar sem querer ao girar)
    if (route && !route.some((r) => r.id === p.id)) return;
    if (highlightColors && !highlightColors.has(p.id)) return;
    const match = matches.find((m) => m.id === p.id);
    closeSheetsForResults();
    setSelectedPoint({
      ...p,
      score: match?.score,
      distance3D: match?.distance3D
    });
  };

  function exitRoute() {
    setWalk(null);
    setLastAction(null);
    setTouring(false);
    setTourActive(false);
    setPlaylistIndex(null);
    setCameraTarget(null);
  }

  const runAction = async (id: ActionId, extra?: { from?: string; to?: string }) => {
    setActionBusy(id);
    setActionError(null);
    try {
      const needsTopics = SPACE_ACTIONS.find((a) => a.id === id)?.needsTopics;
      const tree = needsTopics ? await ensureTopicTree() : topicTreeRef.current;
      const result = await runSpaceAction(id, {
        channel: channelHandle,
        level,
        points: displayPoints,
        pointById,
        tree,
        topicCount,
        focusNodeId,
        tourSize,
        ...extra
      });
      // Trechos que ainda não entraram no mapa 3D não têm onde ser desenhados
      const steps = result.steps?.filter((s) => pointById.has(s.id));
      const selected = result.selectId ? pointById.get(result.selectId) : undefined;
      const highlight = result.highlight
        ?.map((g) => ({ ...g, ids: g.ids.filter((hid) => pointById.has(hid)) }))
        .filter((g) => g.ids.length > 0);
      const lit = highlight?.flatMap((g) => g.ids.map((hid) => pointById.get(hid)!)) ?? [];
      if (!result.videoId && !selected && !lit.length && (!steps || steps.length < 2)) {
        throw new Error(`Os ${byVideo ? 'vídeos' : 'trechos'} dessa ação ainda não estão no mapa 3D.`);
      }
      setTouring(false);
      setPlaylistIndex(null);
      setSelectedPoint(null);
      setFocusPoint(null);
      setAutoRotate(false);
      setSelection(null);
      setSelectMode(false);
      setTrajectoryVideoId(result.videoId ?? null);
      setWalk(
        result.videoId || selected
          ? null
          : { ...result, steps, highlight, examples: result.examples?.filter((s) => pointById.has(s.id)) }
      );
      const def = actionsFor(level).find((a) => a.id === id)!;
      setLastAction({
        id,
        label: def.label,
        description: def.description,
        kind: def.kind,
        title: result.title,
        detail: result.detail,
        extra,
        fixed: result.fixed,
        selectId: selected?.id
      });
      if (selected) {
        setSelectedPoint(selected);
        setCameraTarget(selected);
      }
      if (lit.length) {
        // A câmera vira para o centro do que acendeu; um item só já fica selecionado
        const c = lit.reduce((acc, p) => [acc[0] + p.x, acc[1] + p.y, acc[2] + p.z], [0, 0, 0]);
        setCameraTarget({ ...lit[0], x: c[0] / lit.length, y: c[1] / lit.length, z: c[2] / lit.length });
        if (lit.length === 1) setSelectedPoint(lit[0]);
      }
      setShowActions(false);
    } catch (err) {
      setActionError((err as Error).message);
      setShowActions(true);
      setShowSettings(false);
    } finally {
      setActionBusy(null);
    }
  };

  // Me surpreenda: qualquer ação do nível atual, menos a que pede texto e a que acabou de rodar
  const surprise = () => {
    const pool = actionsFor(level).filter((a) => a.id !== 'busca' && a.id !== lastAction?.id);
    runAction(pool[Math.floor(Math.random() * pool.length)].id);
  };

  // Player da trajetória: a câmera voa pela curva (no canvas); aqui ficam posição, play/pausa e velocidade
  const [tourActive, setTourActive] = useState(false);
  const [tourIndex, setTourIndex] = useState(0);
  const [tourSeek, setTourSeek] = useState({ index: 0, nonce: 0 });
  const [tourSpeed, setTourSpeed] = useUrlState('velocidade', '10', { allowed: TOUR_SPEEDS });
  // Cada trecho leva o que dura no vídeo, dividido pela velocidade (1× = tempo real)
  const stepDurations = useMemo(
    () =>
      !byVideo && route ? route.map((p) => (Math.max(1, p.endSeconds - p.startSeconds) * 1000) / Number(tourSpeed)) : null,
    [byVideo, route, tourSpeed]
  );
  // Posição contínua do passeio (vinda do canvas) e as falas de cada vídeo, para a legenda
  const [tourT, setTourT] = useState(0);
  const [segments, setSegments] = useState<Record<string, Array<[number, number, string]>>>({});
  const routeKey = route ? `${route[0]?.id}:${route.length}` : '';
  useEffect(() => {
    setTourActive(false);
    setTouring(false);
    setTourIndex(0);
    setTourT(0);
  }, [routeKey]);

  // Busca as falas do vídeo do trecho atual e do seguinte (uma vez por vídeo)
  const tourPoint = route?.[Math.min(Math.floor(tourT), (route?.length ?? 1) - 1)] ?? null;
  const nextPoint = route?.[Math.min(Math.floor(tourT) + 1, (route?.length ?? 1) - 1)] ?? null;
  useEffect(() => {
    if (!tourActive || byVideo) return;
    for (const videoId of new Set([tourPoint?.videoId, nextPoint?.videoId])) {
      if (!videoId || segments[videoId]) continue;
      setSegments((prev) => ({ ...prev, [videoId]: [] }));
      fetch(`/api/rag/segments?${new URLSearchParams({ channel: channelHandle, videoId })}`)
        .then((res) => (res.ok ? res.json() : { segments: [] }))
        .then((data) => setSegments((prev) => ({ ...prev, [videoId]: data.segments ?? [] })))
        .catch(() => {});
    }
  }, [tourActive, byVideo, tourPoint?.videoId, nextPoint?.videoId, channelHandle]);
  useEffect(() => setSegments({}), [channelHandle]);

  // Palavras que resumem cada trecho e cada vídeo (TF-IDF, como as dos temas): dão ideia do que é um ponto
  // mesmo longe de qualquer tema. Uma tabela por canal, carregada uma vez.
  const [keywords, setKeywords] = useState<Record<string, string[]> | null>(null);
  useEffect(() => {
    setKeywords(null);
    if (!channelHandle) return;
    let cancelled = false;
    fetch(`/api/rag/keywords?${new URLSearchParams({ channel: channelHandle })}`)
      .then((res) => (res.ok ? res.json() : { keywords: {} }))
      .then((data) => !cancelled && setKeywords(data.keywords ?? {}))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [channelHandle]);
  const keywordsOf = (p: Point3DData | null | undefined): string | null => {
    const words = p && keywords?.[byVideo ? p.videoId : p.id];
    return words?.length ? words.join(' · ') : null;
  };
  const tourWords = tourActive ? keywordsOf(tourPoint) : null;

  // Onde o passeio está dentro do vídeo: o trecho atual avança do início ao fim enquanto a câmera vai ao seguinte
  const tourVideoTime =
    tourPoint && !byVideo
      ? tourPoint.startSeconds + Math.min(1, Math.max(0, tourT - Math.floor(tourT))) * (tourPoint.endSeconds - tourPoint.startSeconds)
      : null;
  const caption = useMemo(() => {
    if (!tourActive || tourVideoTime === null || !tourPoint) return null;
    const list = segments[tourPoint.videoId];
    if (!list?.length) return null;
    let found: [number, number, string] | null = null;
    for (const seg of list) {
      if (seg[0] > tourVideoTime) break;
      found = seg;
    }
    return found && found[0] + found[1] + 2 >= tourVideoTime ? found[2] : null;
  }, [tourActive, tourVideoTime, tourPoint, segments]);
  const seekTour = (index: number) => {
    if (!route) return;
    const i = Math.max(0, Math.min(route.length - 1, index));
    setPlaylistIndex(null);
    setTourIndex(i);
    setTourT(i);
    setTourSeek((s) => ({ index: i, nonce: s.nonce + 1 }));
    setTourActive(true);
    handlePointClick(route[i]);
  };
  // Trecho aberto na lista (ou no mapa) com o player parado: vira a posição do player
  useEffect(() => {
    if (touring || !route || !selectedPoint) return;
    const i = route.findIndex((p) => p.id === selectedPoint.id);
    if (i < 0 || i === tourIndex) return;
    setTourIndex(i);
    if (tourActive) setTourSeek((s) => ({ index: i, nonce: s.nonce + 1 }));
  }, [selectedPoint?.id]);

  const playTour = () => {
    if (!route) return;
    // Do começo na primeira vez; no fim, recomeça
    if (!tourActive || tourIndex >= route.length - 1) seekTour(tourIndex >= route.length - 1 ? 0 : tourIndex);
    setPlaylistIndex(null);
    setTouring(true);
  };

  // Assistir em sequência: cada parada toca só o seu trecho (ou o começo do vídeo) e passa para a próxima
  const clipEnd = (p: Point3DData) => (byVideo ? p.startSeconds + VIDEO_CLIP_SECONDS : p.endSeconds);
  const playlistItem = playlistIndex !== null && route ? route[playlistIndex] ?? null : null;
  useEffect(() => {
    if (!playlistItem || !route) return;
    handlePointClick(playlistItem);
    setCameraTarget(playlistItem);
    const seconds = Math.min(120, Math.max(8, clipEnd(playlistItem) - playlistItem.startSeconds + 2));
    const timer = setTimeout(() => setPlaylistIndex((i) => (i !== null && i + 1 < route.length ? i + 1 : null)), seconds * 1000);
    return () => clearTimeout(timer);
  }, [playlistItem?.id]);

  const watchRoute = () => {
    if (!route) return;
    setTouring(false);
    setTourActive(false);
    setPlaylistIndex(Math.max(0, route.findIndex((p) => p.id === selectedPoint?.id)));
  };

  // Resultados vêm nas coordenadas do mapa padrão: são levados para o layout ativo
  const activeMatches = useMemo(() => {
    const list = targetMode === 'spatial' && !coordsMap ? spatialMatches : matches;
    if (!coordsMap) return list;
    return list.map((m) => {
      const p = pointById.get(m.id);
      return p ? { ...m, x: p.x, y: p.y, z: p.z } : m;
    });
  }, [targetMode, spatialMatches, matches, coordsMap, pointById]);

  // Fora do mapa padrão a pergunta não tem posição própria: a referência é o centro dos resultados
  const activeQuery3D: [number, number, number] | null = coordsMap
    ? activeMatches.length
      ? ([0, 1, 2].map((k) => activeMatches.reduce((sum, m) => sum + [m.x, m.y, m.z][k], 0) / activeMatches.length) as [
          number,
          number,
          number
        ])
      : null
    : targetMode === 'centroid' && centroid3D
      ? centroid3D
      : query3D;
  const selectedInLayout = selectedPoint ? { ...selectedPoint, ...(pointById.get(selectedPoint.id) ?? {}) } : null;

  const hasResults = activeMatches.length > 0;

  // Uma linha de item (trecho ou vídeo) nas listas de trajeto e de descoberta
  const renderStep = (step: WalkStep & { point: Point3DData }, idx: number) => (
    <li key={step.id}>
      {step.label && (
        <div
          className="mx-3 mt-2 mb-1 flex items-center gap-2 text-[10px] text-fg-4"
          style={step.color ? { color: rgb(step.color) } : undefined}
        >
          <span className="h-px flex-1 bg-line" />
          {step.label}
          <span className="h-px flex-1 bg-line" />
        </div>
      )}
      <div
        onMouseEnter={() => setFocusPoint(step.point)}
        onMouseLeave={() => setFocusPoint(null)}
        className={cx(
          'group flex gap-2.5 rounded-lg p-2.5 transition-colors hover:bg-white/[0.04]',
          selectedPoint?.id === step.id && 'bg-white/[0.05]'
        )}
      >
        <span className={cx('w-4 shrink-0 font-mono text-[11px] leading-5 tabular-nums', idx === 0 ? 'text-accent' : 'text-fg-4')}>
          {idx + 1}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[11px] text-fg-3">{step.point.videoTitle}</span>
            {step.note && <span className="font-mono text-[10px] text-fg-4 tabular-nums">{step.note}</span>}
            <button
              type="button"
              onClick={() =>
                setActiveVideo({ videoId: step.point.videoId, startSeconds: step.point.startSeconds, title: step.point.videoTitle })
              }
              title={byVideo ? 'Assistir' : 'Assistir deste momento'}
              className="flex h-5 shrink-0 cursor-pointer items-center rounded bg-accent/10 px-1.5 font-mono text-[11px] text-accent tabular-nums transition-colors hover:bg-accent/20"
            >
              {byVideo ? <Play size={10} fill="currentColor" /> : time(step.point.startSeconds)}
            </button>
          </div>
          {keywordsOf(step.point) && (
            <p className="mt-1 truncate text-[12px] font-medium text-fg-2">{keywordsOf(step.point)}</p>
          )}
          <button
            type="button"
            data-step={step.id}
            aria-expanded={selectedPoint?.id === step.id}
            onClick={() => (selectedPoint?.id === step.id ? setSelectedPoint(null) : handlePointClick(step.point))}
            className={cx(
              'mt-1 w-full cursor-pointer text-left text-xs leading-relaxed transition-colors',
              selectedPoint?.id === step.id ? 'text-fg-2' : 'line-clamp-2 text-fg-3 group-hover:text-fg-2'
            )}
          >
            {step.point.text}
          </button>
        </div>
      </div>
    </li>
  );

  // Cabeçalho dos resultados de ação: o nome da ação em destaque, a resposta e o que ela significa
  const actionHeader = (title: string | undefined, detail: string | undefined, onClose: () => void, controls?: React.ReactNode) => (
    <div className="border-b border-line p-3 pb-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold tracking-wider text-accent uppercase">{lastAction?.label}</span>
            <span className="rounded bg-white/[0.06] px-1.5 py-px text-[10px] text-fg-3">
              {lastAction?.kind === 'descoberta' ? 'Descoberta' : 'Explorar'}
            </span>
          </div>
          {title && <p className="mt-1.5 text-sm leading-snug font-medium text-fg">{title}</p>}
          <p className="mt-1 text-[11px] leading-relaxed text-fg-3">{lastAction?.description}</p>
          {detail && <p className="mt-0.5 text-[11px] leading-relaxed text-fg-4">{detail}</p>}
        </div>
        <div className="-mt-1 -mr-1 flex shrink-0 items-center">
          {controls}
          <IconButton onClick={onClose} title="Fechar">
            <X size={15} />
          </IconButton>
        </div>
      </div>
    </div>
  );

  // Botões do cabeçalho do trajeto: sortear de novo, passear com a câmera, assistir em sequência
  const routeControls = (
    <>
      {lastAction && !lastAction.fixed && (
        <IconButton
          onClick={() => runAction(lastAction.id, lastAction.extra)}
          disabled={actionBusy !== null}
          title="De novo"
        >
          {actionBusy ? <Spinner className="size-3" /> : <Shuffle size={14} />}
        </IconButton>
      )}
      {route && (
        <IconButton onClick={watchRoute} title="Assistir em sequência">
          <Tv size={14} />
        </IconButton>
      )}
    </>
  );
  const time = (sec: number) => formatTimestamp(sec);
  const hasResultsPanel = Boolean(hasResults || selectedPoint || route || fact || selection);
  const controls = (
    <>
      <div className="pointer-events-auto flex h-10 items-center rounded-xl bg-surface/85 px-1 ring-1 ring-line-strong backdrop-blur-md">
        <Segmented
          value={level}
          onChange={(next) => {
            if (next === level) return;
            clearResults();
            exitRoute();
            setSelection(null);
            setLoadingPoints(true);
            setLevel(next);
          }}
          options={[
            { value: 'trechos', label: 'Trechos', hint: 'Um ponto por trecho de fala' },
            { value: 'videos', label: 'Vídeos', hint: 'Um ponto por vídeo: vídeos parecidos ficam próximos' }
          ]}
        />
      </div>

      <div className="pointer-events-auto flex h-10 items-center gap-0.5 rounded-xl bg-surface/85 px-1 ring-1 ring-line-strong backdrop-blur-md">
        <IconButton active={autoRotate} onClick={() => setAutoRotate(!autoRotate)} title={autoRotate ? 'Parar órbita' : 'Orbitar'}>
          <Rotate3d size={15} />
        </IconButton>
        <IconButton active={fogOn} onClick={() => toggleFog(!fogOn)} title={fogOn ? 'Desligar névoa de temas' : 'Ligar névoa de temas'}>
          <Cloudy size={15} />
        </IconButton>
        <IconButton
          active={selectMode}
          onClick={() => {
            setSelectMode(!selectMode);
            setAutoRotate(false);
          }}
          title={selectMode ? 'Sair do modo seleção' : 'Selecionar uma área (arraste no mapa)'}
        >
          <SquareDashedMousePointer size={15} />
        </IconButton>
        <IconButton
          active={showActions}
          onClick={() => {
            setShowActions(!showActions);
            setShowSettings(false);
          }}
          title="Ações"
        >
          <Route size={15} />
        </IconButton>
        <IconButton
          active={showSettings}
          onClick={() => {
            setShowSettings(!showSettings);
            setShowActions(false);
          }}
          title="Visualização"
        >
          <SlidersHorizontal size={15} />
        </IconButton>
      </div>
    </>
  );

  return (
    <div ref={rootRef} className="relative h-[calc(100dvh-7rem-2px-env(safe-area-inset-bottom))] w-full overflow-hidden sm:h-[calc(100dvh-3.5rem-1px)]">
      {/* Canvas ocupa tudo; a interface flutua por cima */}
      <div className="absolute inset-0">
        {loadingPoints ? (
          <div className="flex size-full items-center justify-center gap-2.5 text-sm text-fg-3">
            <Spinner /> Carregando espaço vetorial…
          </div>
        ) : emptySpace ? (
          <div className="flex size-full flex-col items-center justify-center gap-1 px-6 text-center text-sm text-fg-3">
            <p>Este canal ainda não tem trechos suficientes para o espaço 3D.</p>
            <p className="text-xs text-fg-4">Indexe alguns vídeos no Acervo e volte aqui.</p>
          </div>
        ) : loadError && points.length === 0 ? (
          <div className="flex size-full flex-col items-center justify-center gap-3 text-sm text-fg-3">
            <p>Não foi possível carregar o espaço vetorial.</p>
            <Button
              size="sm"
              onClick={() => {
                setLoadingPoints(true);
                setReloadKey((k) => k + 1);
              }}
            >
              Tentar de novo
            </Button>
          </div>
        ) : webglError ? (
          <div className="flex size-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-fg-3">
            <p>O navegador não conseguiu iniciar o WebGL para desenhar o espaço 3D.</p>
            <p className="max-w-sm text-xs text-fg-4">
              Se persistir, feche outras abas com 3D ou reinicie o navegador (ele pode ter bloqueado a GPU após uma falha).
            </p>
            <Button
              size="sm"
              onClick={() => {
                setWebglError(false);
                setCanvasKey((k) => k + 1);
              }}
            >
              Tentar de novo
            </Button>
          </div>
        ) : (
          <Rag3DCanvas
            key={`${level}-${canvasKey}`}
            pointSize={byVideo ? 6 : 2.4}
            onWebGLError={() => setWebglError(true)}
            points={displayPoints}
            // Na trajetória a busca sai de cena: o destaque é a linha
            query3D={route || fact ? null : activeQuery3D}
            matches={route || fact ? [] : activeMatches}
            selectedPoint={selectedInLayout}
            autoRotate={autoRotate && !(isMobile && sheetH > 0)}
            colorMode={colorMode}
            onHoverPoint={(p, pos) => {
              setHoveredPoint(p);
              setMousePos(pos);
            }}
            onClickPoint={handlePointClick}
            topics={topicCut}
            searchCloud={route || fact ? null : searchCloud}
            highlight={highlightColors}
            selectMode={selectMode}
            onSelectArea={(pts) => {
              if (!pts.length) return;
              exitRoute();
              setTrajectoryVideoId(null);
              setSelectedPoint(null);
              setQuery('');
              setSelection(pts);
              ensureTopicTree().catch(() => {});
            }}
            timeAxis={layout === 'tempo'}

            showFog={fogOn}
            minRecency={PERIOD_MIN_RECENCY[period]}
            pointScale={pointScale}
            showGrid={gridParam === '1'}
            rotateSpeed={rotateSpeed}
            fogStyle={fogStyle}
            focusTopic={focusTopic}
            trajectory={route}
            tour={{
              active: tourActive,
              playing: touring,
              stepMs: VIDEO_STEP_MS / Number(tourSpeed),
              stepDurations,
              seek: tourSeek
            }}
            onTourProgress={setTourT}
            onTourStep={(i) => {
              setTourIndex(i);
              if (route?.[i]) handlePointClick(route[i]);
            }}
            onTourEnd={() => setTouring(false)}
            onTourInterrupt={() => {
              setTouring(false);
              setTourActive(false);
            }}
            focusPoint={focusPoint}
            cameraTarget={cameraTarget}
            insets={
              isMobile
                ? { left: 0, right: 0, top: 64, bottom: sheetH || 64 }
                : {
                    left: hasResultsPanel ? 336 : 0,
                    right: showSettings || showActions ? 336 : 0
                  }
            }
          />
        )}
      </div>

      {/* Busca + controles: coluna da direita (o painel de resultados fica na esquerda) */}
      <div
        className={cx(
          'pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-2 p-4',
          // Com o painel de resultados aberto, a barra se espreme à direita dele em vez de passar por cima
          hasResultsPanel && 'sm:pl-[22rem]'
        )}
      >
        <button
          type="button"
          onClick={surprise}
          disabled={actionBusy !== null || loadingPoints}
          title="Roda uma ação aleatória"
          className="pointer-events-auto mr-auto flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-xl bg-surface/85 px-3.5 text-sm text-fg-2 ring-1 ring-line-strong backdrop-blur-md transition-colors hover:text-fg disabled:cursor-wait disabled:opacity-70"
        >
          {actionBusy ? <Spinner className="size-3.5" /> : <Dices size={15} />}
          <span className="max-sm:hidden">Me surpreenda</span>
        </button>

        <form
          className="pointer-events-auto flex h-10 min-w-0 flex-1 max-w-md items-center gap-2.5 rounded-xl bg-surface/85 px-3.5 ring-1 ring-line-strong backdrop-blur-md focus-within:ring-fg/25"
          onSubmit={(e) => {
            e.preventDefault();
            handleSearch(query);
          }}
        >
          <Search size={15} className="shrink-0 text-fg-4" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Projetar uma busca no espaço…"
            className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-fg-4"
          />
          {searching && <Spinner className="text-fg-3" />}
        </form>

        {!isMobile && controls}
      </div>

      {isMobile && !(sheetH > 0 && sheetH > (rootRef.current?.clientHeight ?? 0) * 0.65) && (
        <motion.div
          initial={false}
          animate={{ y: -(sheetH ? sheetH + 8 : 12) }}
          transition={{ type: 'spring', stiffness: 420, damping: 40 }}
          className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center gap-2 px-4"
        >
          {controls}
        </motion.div>
      )}

      {/* Sugestões só com o espaço vazio de buscas */}
      {!query3D && !searching && !loadingPoints && !query && !showSettings && !showActions && !selectedPoint && !route && !fact && !selection && !selectMode && quickTopics.length > 0 && (
        <div
          className={cx(
            'absolute inset-x-0 top-16 flex gap-1.5 px-4',
            isMobile ? 'overflow-x-auto [scrollbar-width:none]' : 'pointer-events-none flex-wrap justify-end'
          )}
        >
          {quickTopics.map((label) => (
            <button
              key={label}
              type="button"
              onClick={() => setQuery(label)}
              className="pointer-events-auto shrink-0 cursor-pointer rounded-full bg-surface/70 px-3 py-1 text-xs text-fg-3 ring-1 ring-line backdrop-blur-md transition-colors hover:text-fg"
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Painel de visualização: encostado à direita, abaixo da busca, para não cobrir o centro do espaço */}
      <AnimatePresence>
        {showSettings && (
          <FloatingPanel
            key="visualizacao"
            mobile={isMobile}
            onSheetHeight={sheetHeight('visualizacao')}
            onClose={() => setShowSettings(false)}
            className="absolute top-16 right-4 bottom-4 z-10 flex w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl bg-surface/95 shadow-2xl ring-1 ring-line-strong backdrop-blur-md"
          >
            <SpaceSettingsPanel
              tab={settingsTab}
              onTab={setSettingsTab}
              byVideo={byVideo}
              level={level}
              onLevel={(next) => {
                if (next === level) return;
                clearResults();
                exitRoute();
                setSelection(null);
                setLoadingPoints(true);
                setLevel(next);
              }}
              layout={layout}
              onLayout={setLayout}
              loadingLayout={loadingLayout}
              tuning={tuning}
              onTuning={(t) => {
                setViz(t.n.toFixed(2));
                setComp(t.d.toFixed(2));
              }}
              layoutGrid={layoutGrid}

              colorMode={colorMode}
              onColorMode={setColorMode}
              period={period}
              onPeriod={setPeriod}
              fogOn={fogOn}
              onFog={toggleFog}
              topicCount={topicCount}
              maxTopics={maxTopics}
              onTopicCount={(v) => setTopicsParam(String(v))}
              loadingTopics={loadingTopics}
              fogStyle={fogStyle}
              onFogIntensity={(v) => setFogIntensity(String(v))}
              onFogSpread={(v) => setFogSpread(String(v))}
              onFogLabels={setFogLabels}
              topicCut={topicCut}
              focusTopic={focusTopic}
              onFocusNode={setFocusNodeId}
              topK={topK}
              onTopK={setTopK}
              hasQuery={Boolean(query3D)}
              targetMode={targetMode}
              onTargetMode={setTargetMode}
              pointScale={pointScale}
              onPointScale={(v) => setPointScale(String(Math.round(v * 100)))}
              showGrid={gridParam === '1'}
              onShowGrid={(on) => setGrid(on ? '1' : '0')}
              autoRotate={autoRotate}
              onAutoRotate={setAutoRotate}
              rotateSpeed={rotateSpeed}
              onRotateSpeed={(v) => setRotateSpeed(String(Math.round(v * 10)))}
            />
          </FloatingPanel>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showActions && (
          <FloatingPanel
            key="acoes"
            mobile={isMobile}
            onSheetHeight={sheetHeight('acoes')}
            onClose={() => setShowActions(false)}
            className="absolute top-16 right-4 z-10 flex max-h-[calc(100%-5rem)] w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl bg-surface/95 shadow-2xl ring-1 ring-line-strong backdrop-blur-md"
          >
            <div className="flex items-center justify-between border-b border-line py-2 pr-2 pl-4">
              <span className="text-xs font-medium text-fg-2">Ações</span>
              <IconButton onClick={() => setShowActions(false)} title="Fechar">
                <X size={15} />
              </IconButton>
            </div>
            <SpaceActionsMenu
              level={level}
              busy={actionBusy}
              error={actionError}
              onRun={(id, extra) => runAction(id, extra)}
              tourSize={tourSize}
              onTourSize={setTourSize}
            />
          </FloatingPanel>
        )}
      </AnimatePresence>

      {route && route.length > 1 && !loadingPoints && (
        <div
          className={cx(
            'pointer-events-none absolute inset-x-0 bottom-10 flex justify-center px-4 max-sm:bottom-auto max-sm:top-16',
            !isMobile && 'pl-[22rem]'
          )}
        >
          <TrajectoryPlayer
            count={route.length}
            index={tourIndex}
            playing={touring}
            speed={tourSpeed}
            label={byVideo ? undefined : time(tourVideoTime ?? route[Math.min(tourIndex, route.length - 1)].startSeconds)}
            onPlay={playTour}
            onPause={() => setTouring(false)}
            onSeek={seekTour}
            onSpeed={setTourSpeed}
          />
        </div>
      )}

      {/* Legenda do passeio: as palavras do ponto em que a câmera está e a frase dita naquele momento do vídeo */}
      <AnimatePresence>
        {(caption || tourWords) && (
          <motion.div
            key="legenda"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className={cx(
              'pointer-events-none absolute inset-x-0 bottom-28 flex flex-col items-center gap-2 px-4',
              !isMobile && 'pl-[22rem]'
            )}
            style={isMobile ? { bottom: (sheetH || 12) + 64 } : undefined}
          >
            {tourWords && (
              <p className="max-w-2xl rounded-full bg-black/75 px-4 py-1.5 text-center text-base font-semibold text-accent shadow-lg">
                {tourWords}
              </p>
            )}
            {caption && (
              <p className="max-w-2xl rounded-lg bg-black/75 px-4 py-2 text-center text-[15px] leading-snug text-white shadow-lg">
                {caption}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {selectMode && !selection && (
        <div className="pointer-events-none absolute inset-x-0 top-16 flex justify-center px-4">
          <span className="rounded-full bg-surface/85 px-3 py-1 text-xs text-fg-3 ring-1 ring-line backdrop-blur-md">
            {isMobile ? 'Arraste para selecionar uma área · pinça aproxima' : 'Arraste no mapa para selecionar uma área · a roda do mouse aproxima'}
          </span>
        </div>
      )}

      {/* Rodapé discreto, centralizado entre os painéis laterais */}
      <div className="pointer-events-none absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-4 font-mono text-[11px] whitespace-nowrap text-fg-4 tabular-nums max-sm:hidden">
        <span>
          {points.length.toLocaleString('pt-BR')} {byVideo ? 'vídeos' : 'vetores'}
          {searchStats && ` · embed ${searchStats.embedMs}ms · busca ${searchStats.searchMs}ms`}
        </span>
        {colorMode === 'recent' && (
          <span className="flex items-center gap-2 font-sans">
            antigos
            <span
              className="h-1.5 w-20 rounded-full"
              style={{
                background: fogOn
                  ? 'linear-gradient(to right, rgb(40 40 44), rgb(150 110 200), rgb(220 180 255))'
                  : 'linear-gradient(to right, rgb(40 40 44), rgb(140 140 145), rgb(255 255 255))'
              }}
            />
            recentes
          </span>
        )}
      </div>

      {/* Hover */}
      {canHover && hoveredPoint && mousePos && !selectedPoint && (
        <div
          className="pointer-events-none fixed z-20 w-72 rounded-lg bg-surface/95 p-3 shadow-xl ring-1 ring-line-strong backdrop-blur-md"
          style={{
            left: Math.min(mousePos.x + 14, window.innerWidth - 300),
            top: Math.min(mousePos.y + 14, window.innerHeight - 140)
          }}
        >
          <p className="flex gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-fg-2">{hoveredPoint.videoTitle}</span>
            <span className="font-mono text-accent tabular-nums">
              {byVideo ? `${hoveredPoint.chunks ?? '?'} trechos` : time(hoveredPoint.startSeconds)}
            </span>
          </p>
          {keywordsOf(hoveredPoint) && <p className="mt-1.5 text-[12px] font-medium text-accent">{keywordsOf(hoveredPoint)}</p>}
          <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-fg-3">{hoveredPoint.text}</p>
          {hoveredPoint.timeAgo && (
            <p className="mt-1.5 text-[11px] text-fg-4">Publicado {formatTimeAgo(hoveredPoint.timeAgo)}</p>
          )}
        </div>
      )}

      {/* Painel de resultados/trajetória (esquerda): só existe após uma busca ou seleção */}
      <AnimatePresence>
        {hasResultsPanel && !(isMobile && (showSettings || showActions)) && (
          <FloatingPanel
            key="resultados"
            side="left"
            mobile={isMobile}
            onSheetHeight={sheetHeight('resultados')}
            onClose={() => {
              exitRoute();
              setSelection(null);
              setTrajectoryVideoId(null);
              setFocusPoint(null);
              setQuery('');
              clearResults();
            }}
            className="absolute top-4 left-4 flex max-h-[calc(100%-2rem)] w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl bg-surface/90 shadow-2xl ring-1 ring-line-strong backdrop-blur-md"
          >
            {fact ? (
              <div className="flex min-h-0 flex-1 flex-col">
                {actionHeader(fact.title, fact.detail, () => {
                  exitRoute();
                  setSelectedPoint(null);
                  setFocusPoint(null);
                })}
                <div className={cx('min-h-0 flex-1 overflow-y-auto', isMobile && '[container-type:size]')}>
                  {fact.subject && (
                    <div className="p-3 pb-1">
                      <button
                        type="button"
                        onClick={() =>
                          setActiveVideo({
                            videoId: fact.subject!.videoId,
                            startSeconds: 0,
                            title: displayPoints.find((p) => p.videoId === fact.subject!.videoId)?.videoTitle ?? ''
                          })
                        }
                        className="group relative block aspect-video w-[min(100%,calc(55cqh*16/9))] cursor-pointer overflow-hidden rounded-lg bg-raised"
                      >
                        <MorphImage src={`https://i.ytimg.com/vi/${fact.subject.videoId}/mqdefault.jpg`} className="size-full" />
                        <span className="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors group-hover:bg-black/45">
                          <span className="flex size-10 items-center justify-center rounded-full bg-white/90 text-black">
                            <Play size={16} fill="currentColor" className="ml-0.5" />
                          </span>
                        </span>
                      </button>
                      <div className="mt-3">
                        <VideoMetaDetails
                          channelHandle={channelHandle}
                          videoId={fact.subject.videoId}
                          fallbackTitle={displayPoints.find((p) => p.videoId === fact.subject!.videoId)?.videoTitle ?? ''}
                        />
                      </div>
                    </div>
                  )}
                  {/* Legenda: o que está aceso no mapa; clicar leva a câmera até o grupo */}
                  {fact.highlight!.length > 1 || fact.subject ? (
                    <ul className="p-1.5">
                      {fact.highlight!.map((g) => (
                        <li key={g.label + g.ids[0]}>
                          <button
                            type="button"
                            onClick={() => {
                              const pts = g.ids.map((hid) => pointById.get(hid)).filter((p): p is Point3DData => Boolean(p));
                              if (!pts.length) return;
                              const c = pts.reduce((acc, p) => [acc[0] + p.x, acc[1] + p.y, acc[2] + p.z], [0, 0, 0]);
                              setCameraTarget({ ...pts[0], x: c[0] / pts.length, y: c[1] / pts.length, z: c[2] / pts.length });
                            }}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-white/[0.04]"
                          >
                            <span className="size-2.5 shrink-0 rounded-full" style={{ background: rgb(g.color) }} />
                            <span className="min-w-0 flex-1 truncate text-xs text-fg-2">{g.label}</span>
                            {g.note && <span className="shrink-0 font-mono text-[10px] text-fg-4 tabular-nums">{g.note}</span>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {factExamples.length > 0 && <ol className="p-1">{factExamples.map(renderStep)}</ol>}
                </div>
              </div>
            ) : walkSteps ? (
              <div className="flex min-h-0 flex-1 flex-col">
                {actionHeader(
                  walk?.title,
                  walk?.detail,
                  () => {
                    exitRoute();
                    setSelectedPoint(null);
                    setFocusPoint(null);
                  },
                  routeControls
                )}
                <ol ref={trajectoryListRef} className="min-h-0 flex-1 overflow-y-auto p-1">
                  {walkSteps.map(renderStep)}
                </ol>
              </div>
            ) : trajectory ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="border-b border-line p-2">
                  <div className="flex items-center gap-1">
                    <IconButton
                      onClick={() => {
                        setTrajectoryVideoId(null);
                        setFocusPoint(null);
                        exitRoute();
                      }}
                      title="Sair da trajetória"
                    >
                      <ArrowLeft size={15} />
                    </IconButton>
                    <span className="min-w-0 flex-1 truncate text-xs text-fg-2">{trajectory[0].videoTitle}</span>
                    <span className="pr-1 font-mono text-[11px] text-fg-4 tabular-nums">{trajectory.length}</span>
                    {routeControls}
                  </div>
                </div>
                <ol ref={trajectoryListRef} className="min-h-0 flex-1 overflow-y-auto p-1">
                  {trajectorySteps.map(({ point, jump, topic }, idx) => (
                    <li key={point.id}>
                      {(jump || topic) && idx > 0 && (
                        <div className="mx-3 mt-2 mb-1 flex items-center gap-2 text-[10px] text-fg-4">
                          <span className="h-px flex-1 bg-line" />
                          {topic ? (
                            <span style={{ color: `rgb(${topic.color.map((v) => Math.round(v * 255)).join(' ')})` }}>
                              {topic.node.keywords.slice(0, 3).join(' · ')}
                            </span>
                          ) : (
                            'mudança de assunto'
                          )}
                          <span className="h-px flex-1 bg-line" />
                        </div>
                      )}
                      {idx === 0 && topic && (
                        <div
                          className="mx-3 mt-1 mb-1 text-[10px]"
                          style={{ color: `rgb(${topic.color.map((v) => Math.round(v * 255)).join(' ')})` }}
                        >
                          {topic.node.keywords.slice(0, 3).join(' · ')}
                        </div>
                      )}
                      <div
                        onMouseEnter={() => setFocusPoint(point)}
                        onMouseLeave={() => setFocusPoint(null)}
                        className={cx(
                          'group flex gap-3 rounded-lg p-2.5 transition-colors hover:bg-white/[0.04]',
                          selectedPoint?.id === point.id && 'bg-white/[0.05]'
                        )}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveVideo({ videoId: point.videoId, startSeconds: point.startSeconds, title: point.videoTitle })
                          }
                          title="Assistir deste momento"
                          className="flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded bg-accent/10 px-1.5 font-mono text-[11px] text-accent tabular-nums transition-colors hover:bg-accent/20"
                        >
                          {time(point.startSeconds)}
                        </button>
                        {/* Clicar abre o texto inteiro (e marca o ponto no 3D); clicar de novo recolhe */}
                        <button
                          type="button"
                          data-step={point.id}
                          aria-expanded={selectedPoint?.id === point.id}
                          onClick={() => (selectedPoint?.id === point.id ? setSelectedPoint(null) : handlePointClick(point))}
                          className={cx(
                            'min-w-0 flex-1 cursor-pointer text-left text-xs leading-relaxed transition-colors',
                            selectedPoint?.id === point.id ? 'text-fg-2' : 'line-clamp-2 text-fg-3 group-hover:text-fg-2'
                          )}
                        >
                          {point.text}
                        </button>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            ) : selectedPoint ? (
              <div className="flex min-h-0 flex-1 flex-col">
                {lastAction?.selectId === selectedPoint.id ? (
                  actionHeader(
                    undefined,
                    lastAction.detail,
                    () => {
                      setSelectedPoint(null);
                      setLastAction(null);
                    },
                    !lastAction.fixed && (
                      <IconButton onClick={() => runAction(lastAction.id, lastAction.extra)} disabled={actionBusy !== null} title="De novo">
                        {actionBusy ? <Spinner className="size-3" /> : <Shuffle size={14} />}
                      </IconButton>
                    )
                  )
                ) : (
                  <div className="flex items-center gap-1 border-b border-line p-2">
                    <IconButton onClick={() => setSelectedPoint(null)} title="Voltar">
                      {hasResults ? <ArrowLeft size={15} /> : <X size={15} />}
                    </IconButton>
                    <span className="text-xs text-fg-3">
                      {selectedPoint.score !== undefined
                        ? `${(selectedPoint.score * 100).toFixed(1)}% similar`
                        : byVideo
                          ? 'Vídeo'
                          : 'Trecho'}
                    </span>
                  </div>
                )}
                {/* Um card só: ao trocar de trecho ou vídeo, cada parte se transforma no lugar e a altura acompanha */}
                <div className={cx('min-h-0 flex-1 overflow-y-auto', isMobile && '[container-type:size]')}>
                    <AutoHeight className="p-4">
                  <button
                    type="button"
                    onClick={() =>
                      setActiveVideo({
                        videoId: selectedPoint.videoId,
                        startSeconds: selectedPoint.startSeconds,
                        title: selectedPoint.videoTitle
                      })
                    }
                    className="group relative block aspect-video w-[min(100%,calc(55cqh*16/9))] cursor-pointer overflow-hidden rounded-lg bg-raised"
                  >
                    <MorphImage src={`https://i.ytimg.com/vi/${selectedPoint.videoId}/mqdefault.jpg`} className="size-full" />
                    <span className="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors group-hover:bg-black/45">
                      <span className="flex size-10 items-center justify-center rounded-full bg-white/90 text-black">
                        <Play size={16} fill="currentColor" className="ml-0.5" />
                      </span>
                    </span>
                    {!byVideo && (
                      <span className="absolute bottom-1.5 left-1.5 rounded bg-black/80 px-1 font-mono text-[10px] leading-4 text-white tabular-nums">
                        <Morph id={selectedPoint.startSeconds} as="span" className="inline-block">
                          {time(selectedPoint.startSeconds)}
                        </Morph>
                      </span>
                    )}
                  </button>
                  <div className="mt-3">
                    <VideoMetaDetails
                      channelHandle={channelHandle}
                      videoId={selectedPoint.videoId}
                      fallbackTitle={selectedPoint.videoTitle}
                      startSeconds={byVideo ? undefined : selectedPoint.startSeconds}
                      endSeconds={byVideo ? undefined : selectedPoint.endSeconds}
                    />
                  </div>
                  {!byVideo && (
                    <Button size="sm" className="mt-3 w-full" onClick={() => setTrajectoryVideoId(selectedPoint.videoId)}>
                      <Waypoints size={13} /> Ver trajetória do vídeo
                    </Button>
                  )}
                  {keywordsOf(selectedPoint) && (
                    <p className="mt-3 text-[13px] font-medium text-accent">{keywordsOf(selectedPoint)}</p>
                  )}
                  {selectedPoint.text && (
                    <div className="relative mt-3 border-l-2 border-line-strong pl-3">
                      <Morph id={selectedPoint.id} as="p" className="text-[13px] leading-relaxed text-fg-2">
                        <Highlight text={selectedPoint.text} query={searchCloud?.query} />
                      </Morph>
                    </div>
                  )}
                  <p className="mt-3 font-mono text-[11px] text-fg-4 tabular-nums">
                    [{selectedPoint.x}, {selectedPoint.y}, {selectedPoint.z}]
                    {selectedPoint.distance3D !== undefined && ` · d ${selectedPoint.distance3D}`}
                  </p>
                    </AutoHeight>
                </div>
              </div>
            ) : selection ? (
              <SpaceSelectionPanel
                selection={selection}
                allPoints={displayPoints}
                byVideo={byVideo}
                topicTree={topicTree}
                topicCount={topicCount}
                onClose={() => setSelection(null)}
                onPickPoint={handlePointClick}
                onOpenVideo={(videoId) => setTrajectoryVideoId(videoId)}
              />
            ) : (
              <>
                <div className="flex items-center justify-between border-b border-line px-4 py-3">
                  <span className="text-xs font-medium text-fg-2">
                    {targetMode === 'spatial' ? 'Vizinhos mais próximos' : byVideo ? 'Vídeos mais parecidos' : 'Trechos mais relevantes'}
                  </span>
                  <span className="font-mono text-xs text-fg-4 tabular-nums">{activeMatches.length}</span>
                </div>
                <ol className="min-h-0 flex-1 overflow-y-auto p-1">
                  {activeMatches.map((m, idx) => (
                    <li key={m.id}>
                      <button
                        type="button"
                        onMouseEnter={() => prefetchVideoInfo(channelHandle, m.videoId)}
                        onClick={() => handlePointClick(m)}
                        className="flex w-full cursor-pointer gap-3 rounded-lg p-3 text-left transition-colors hover:bg-white/[0.04]"
                      >
                        <span className={cx('w-4 shrink-0 font-mono text-xs tabular-nums', idx === 0 ? 'text-accent' : 'text-fg-4')}>
                          {idx + 1}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex gap-2 text-xs">
                            <span className="min-w-0 flex-1 truncate text-fg-2">{m.videoTitle}</span>
                            <span className="font-mono text-fg-4 tabular-nums">
                              {targetMode === 'spatial' ? `d ${m.distance3D}` : `${(m.score * 100).toFixed(0)}%`}
                            </span>
                          </span>
                          <span className="mt-1 line-clamp-2 text-xs leading-relaxed text-fg-3">
                            <Highlight text={m.text} query={searchCloud?.query} />
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </FloatingPanel>
        )}
      </AnimatePresence>

      {playlistItem && route && (
        <Modal onClose={() => setPlaylistIndex(null)} className="max-w-4xl overflow-hidden">
          <div className="flex items-center gap-2 px-4 py-2.5">
            <span className="font-mono text-[11px] text-fg-4 tabular-nums">
              {playlistIndex! + 1}/{route.length}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm text-fg-2">{playlistItem.videoTitle}</span>
            <IconButton onClick={() => setPlaylistIndex((i) => Math.max(0, (i ?? 0) - 1))} disabled={playlistIndex === 0} title="Anterior">
              <SkipBack size={14} />
            </IconButton>
            <IconButton
              onClick={() => setPlaylistIndex((i) => ((i ?? 0) + 1 < route.length ? (i ?? 0) + 1 : null))}
              title="Próximo"
            >
              <SkipForward size={14} />
            </IconButton>
            <IconButton onClick={() => setPlaylistIndex(null)} title="Fechar (Esc)">
              <X size={15} />
            </IconButton>
          </div>
          <div className="aspect-video bg-black">
            <iframe
              key={playlistItem.id}
              className="size-full"
              src={`https://www.youtube.com/embed/${playlistItem.videoId}?autoplay=1&start=${playlistItem.startSeconds}&end=${clipEnd(playlistItem)}`}
              title={playlistItem.videoTitle}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
          <p className="line-clamp-3 px-4 py-3 text-xs leading-relaxed text-fg-3">{playlistItem.text}</p>
        </Modal>
      )}

      {activeVideo && (
        <Modal onClose={() => setActiveVideo(null)} className="max-w-4xl overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1 truncate text-sm text-fg-2">{activeVideo.title}</span>
            <a
              href={`https://youtu.be/${activeVideo.videoId}?t=${activeVideo.startSeconds}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Abrir no YouTube"
              className="inline-flex size-8 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
            >
              <ExternalLink size={14} />
            </a>
            <IconButton onClick={() => setActiveVideo(null)} title="Fechar (Esc)">
              <X size={15} />
            </IconButton>
          </div>
          <div className="aspect-video bg-black">
            <iframe
              className="size-full"
              src={`https://www.youtube.com/embed/${activeVideo.videoId}?autoplay=1&start=${activeVideo.startSeconds}`}
              title={activeVideo.title}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
        </Modal>
      )}
    </div>
  );
};

interface FloatingPanelProps {
  mobile: boolean;
  side?: 'left' | 'right';
  className: string;
  initial?: SheetSnap;
  onSheetHeight: (px: number) => void;
  onClose?: () => void;
  children: React.ReactNode;
}

const FloatingPanel: React.FC<FloatingPanelProps> = ({ mobile, side = 'right', className, initial, onSheetHeight, onClose, children }) =>
  mobile ? (
    <MobileSheet initial={initial} onHeight={onSheetHeight} onClose={onClose}>
      {children}
    </MobileSheet>
  ) : side === 'left' ? (
    <motion.aside
      initial={{ opacity: 0, x: -12 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -12 }}
      transition={{ duration: 0.2 }}
      className={className}
    >
      {children}
    </motion.aside>
  ) : (
    <motion.div
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.15 }}
      className={className}
    >
      {children}
    </motion.div>
  );
